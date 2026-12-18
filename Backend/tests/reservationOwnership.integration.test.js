const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const BuyerReceipt = require('../models/BuyerReceipt');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const PointClaim = require('../models/PointClaim');
const Sale = require('../models/Sale');

test('product transfers preserve reservation ownership', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'isolated-reservation-ownership-test-secret';
  const database = `reservation_ownership_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: database });
  await Promise.all([User, Product, Reservation, BuyerReceipt, LoyaltyWallet, PointClaim, Sale].map(model => model.init()));
  const [seller, other, buyer, admin] = await Promise.all(['seller', 'seller', 'buyer', 'admin'].map((role, i) => User.create({
    role, username: `Reservation owner ${i}`, email: `ownership-${i}@test.invalid`, password: 'fixture-hash',
    isVerified: true, storeName: role === 'seller' ? 'Same store name' : ''
  })));
  const originalId = String(seller._id);
  const nextId = String(other._id);
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function api(user, method, path, body) {
    const token = jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(base + path, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }
  const kit = () => Product.create({
    id: randomUUID(), name: 'Transfer kit', grade: 'HG', skill: 'Beginner', stock: 2, price: 100,
    status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: originalId
  });
  const reserve = item => api(buyer, 'POST', '/buyer/reservations', { productId: item.id, quantity: 1, requestId: randomUUID() });
  const transfer = (item, extra = {}) => api(admin, 'PUT', `/products/${item.id}`, { storeId: nextId, ...extra });
  const change = (user, id, status) => api(user, 'PATCH', `/buyer/reservations/${id}`, { status });

  await t.test('seller and admin stock edits leave room for every reserved unit to return', async () => {
    const item = await kit();
    const update = (user, stock) => api(user, 'PUT', '/products/' + item.id, { stock });
    assert.equal((await update(seller, 4)).status, 200);
    const first = await api(buyer, 'POST', '/buyer/reservations', {
      productId: item.id, quantity: 3, requestId: randomUUID()
    });
    const last = await reserve(item);
    assert.equal(first.status, 201);
    assert.equal(last.status, 201);
    const before = await Product.findById(item._id).lean();
    for (const user of [seller, admin]) {
      const blocked = await update(user, 999997);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.data.field, 'stock');
      assert.equal(blocked.data.reserved, 4);
      assert.equal(blocked.data.maxAvailable, 999996);
    }
    assert.deepEqual(await Product.findById(item._id).lean(), before);
    assert.equal((await update(admin, 999996)).status, 200);
    assert.equal((await change(buyer, first.data.id, 'Cancelled')).status, 200);
    assert.equal((await update(seller, 1000000)).status, 409);
    assert.equal((await change(buyer, last.data.id, 'Cancelled')).status, 200);
    assert.equal((await Product.findById(item._id)).stock, 1000000);
    assert.equal((await update(seller, 1000000)).status, 200);
  });

  await t.test('only the final cancellation permits transfer, and retries restore stock once', async () => {
    const item = await kit();
    const first = await reserve(item);
    const last = await reserve(item);
    assert.equal(first.status, 201);
    assert.equal(last.status, 201);
    const before = await Product.findById(item._id).lean();
    assert.equal(before.stock, 0);
    assert.equal((await transfer(item, { price: 125, expectedVersion: before.__v })).status, 409);
    assert.deepEqual(await Product.findById(item._id).lean(), before);
    assert.equal(await Reservation.countDocuments({ productObjectId: item._id, status: 'Reserved', storeId: originalId }), 2);

    assert.equal((await change(buyer, first.data.id, 'Cancelled')).status, 200);
    assert.equal((await transfer(item)).status, 409);
    assert.equal((await Product.findById(item._id)).stock, 1);
    assert.equal((await change(seller, last.data.id, 'Cancelled')).status, 200);
    assert.equal((await transfer(item)).status, 200);
    const transferred = await Product.findById(item._id).lean();
    assert.equal(transferred.stock, 2);
    assert.equal(transferred.storeId, nextId);
    assert.equal((await change(buyer, first.data.id, 'Cancelled')).status, 200);
    assert.equal((await change(seller, last.data.id, 'Cancelled')).status, 200);
    assert.deepEqual(await Product.findById(item._id).lean(), transferred);
  });

  await t.test('transferring a completed pickup preserves the original store receipt and wallet', async () => {
    const item = await kit();
    const hold = await reserve(item);
    assert.equal(hold.status, 201);
    assert.equal((await change(seller, hold.data.id, 'Completed')).status, 200);
    const result = await transfer(item);
    assert.equal(result.status, 200);
    assert.equal(result.data.storeId, nextId);
    assert.equal(result.data.stock, 1);
    assert.equal((await BuyerReceipt.findOne({ reservationId: hold.data.id })).storeId, originalId);
    const wallets = await LoyaltyWallet.find({ buyerId: String(buyer._id) }).lean();
    assert.deepEqual(wallets.map(row => [row.storeId, row.balance]), [[originalId, 10]]);
  });

  await t.test('a previously transferred product cannot receive stock from a different store’s reservation', async () => {
    const item = await kit();
    const hold = await reserve(item);
    assert.equal(hold.status, 201);
    // Reproduce an inconsistent record created before the transfer guard.
    await Product.updateOne({ _id: item._id }, { $set: { storeId: nextId } });
    const before = await Product.findById(item._id).lean();
    for (const user of [buyer, seller, admin]) {
      assert.equal((await change(user, hold.data.id, 'Cancelled')).status, 409);
    }
    assert.equal((await change(other, hold.data.id, 'Cancelled')).status, 404);
    assert.deepEqual(await Product.findById(item._id).lean(), before);
    const pending = await Reservation.findOne({ id: hold.data.id });
    assert.equal(pending.storeId, originalId);
    assert.equal(pending.status, 'Reserved');
    assert.equal(pending.cancelledAt, undefined);
  });

  await t.test('a hold between the ownership check and save stops even an unversioned product transfer', async t => {
    const item = await kit();
    await Product.collection.updateOne({ _id: item._id }, { $unset: { __v: 1 } });
    // Force the race at the save boundary, after the pending query returned empty.
    const save = Product.prototype.save;
    let hold;
    t.mock.method(Product.prototype, 'save', async function (...args) {
      if (this._id.equals(item._id) && this.isModified('storeId')) hold = await reserve(item);
      return save.apply(this, args);
    });
    const move = await transfer(item);
    assert.equal(hold.status, 201);
    assert.equal(move.status, 409);
    const saved = await Product.findById(item._id);
    assert.equal(saved.storeId, originalId);
    assert.equal(saved.stock, 1);
  });

  await t.test('a concurrent reservation and transfer never leave a hold under the wrong owner', async () => {
    const item = await kit();
    const [hold, move] = await Promise.all([reserve(item), transfer(item)]);
    assert.ok([201, 409].includes(hold.status), JSON.stringify(hold));
    assert.ok([200, 409].includes(move.status), JSON.stringify(move));
    assert.ok(hold.status === 201 || move.status === 200);
    const saved = await Product.findById(item._id);
    assert.equal(saved.storeId, move.status === 200 ? nextId : originalId);
    assert.equal(saved.stock, hold.status === 201 ? 1 : 2);
    const rows = await Reservation.find({ productObjectId: item._id }).lean();
    assert.equal(rows.length, hold.status === 201 ? 1 : 0);
    if (hold.status === 201) {
      assert.equal(rows[0].storeId, saved.storeId);
      assert.equal(hold.data.storeId, saved.storeId);
    }
  });

  await t.test('only verified sellers can own storefront products while admins can manage all inventory', async () => {
    const item = await kit();
    const adminId = String(admin._id);
    assert.equal((await transfer(item, { storeId: adminId })).status, 400);
    await Product.updateOne({ _id: item._id }, { storeId: adminId });
    assert.ok(!(await api(buyer, 'GET', '/products')).data.some(p => p.id === item.id));
    const publicStock = async () => (await (await fetch(base + '/products/stock')).json()).products.some(p => p.id === item.id);
    assert.equal(await publicStock(), false);
    assert.equal((await reserve(item)).status, 409);
    const dashboard = (await api(admin, 'GET', '/admin/dashboard')).data;
    assert.ok(dashboard.products.some(p => p.id === item.id));
    assert.ok(!dashboard.stores.some(s => s.id === adminId));
    await User.updateOne({ _id: other._id }, { isVerified: false });
    assert.equal((await transfer(item)).status, 400);
    await User.updateOne({ _id: other._id }, { isVerified: true });
    assert.equal((await transfer(item)).status, 200);
    const hold = await reserve(item);
    assert.equal(hold.status, 201);
    await User.updateOne({ _id: other._id }, { isVerified: false });
    assert.equal(await publicStock(), false);
    assert.equal((await change(admin, hold.data.id, 'Completed')).status, 409);
    assert.equal((await change(admin, hold.data.id, 'Cancelled')).status, 200);
    await User.updateOne({ _id: other._id }, { isVerified: true });
    assert.equal(await publicStock(), true);
    const next = await reserve(item);
    assert.equal((await change(admin, next.data.id, 'Completed')).status, 200);
    assert.equal((await LoyaltyWallet.findOne({ buyerId: String(buyer._id), storeId: nextId })).balance, 10);
  });
});

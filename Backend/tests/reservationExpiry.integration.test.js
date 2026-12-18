const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const Sale = require('../models/Sale');
const BuyerReceipt = require('../models/BuyerReceipt');
const PointClaim = require('../models/PointClaim');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const { backfillDeadlines, sweepExpired } = require('../utils/reservationExpiry');

const windowMs = 48 * 60 * 60 * 1000;

test('reservation pickup deadlines and stock restoration', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'reservation-expiry-test-secret';
  const dbName = `reservation_expiry_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  const models = [User, Product, Reservation, Sale, BuyerReceipt, PointClaim, LoyaltyWallet];
  await Promise.all(models.map(model => model.init()));
  const [buyer, seller, other] = await Promise.all(['buyer', 'seller', 'seller'].map((role, i) => User.create({
    role, username: 'Account ' + i, email: 'expiry-' + i + '@test.invalid', password: 'fixture-hash',
    isVerified: true, storeName: role === 'seller' ? 'Shared name' : ''
  })));
  const storeId = String(seller._id);
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/buyer`;
  const now = async () => +(await mongoose.connection.db.command({ hello: 1 })).localTime;
  async function api(user, path, method = 'GET', body) {
    const token = jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(base + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }
  async function hold() {
    const item = await Product.create({
      id: randomUUID(), storeId, name: 'Pickup kit', grade: 'HG', skill: 'Beginner',
      price: 100, stock: 3, status: 'Low Stock', image: 'images/product-placeholder.svg'
    });
    const body = { productId: item.id, quantity: 3, requestId: randomUUID() };
    const submit = () => api(buyer, '/reservations', 'POST', body);
    const start = await now();
    const response = await submit();
    assert.equal(response.status, 201, response.data.message);
    const { id, expiresAt } = response.data;
    assert.ok(Date.parse(expiresAt) >= start + windowMs && Date.parse(expiresAt) <= (await now()) + windowMs);
    const record = () => Reservation.findOne({ id }).lean();
    const product = () => Product.findById(item._id).lean();
    const markDue = () => Reservation.collection.updateOne({ id }, { $set: { expiresAt: new Date(0) } });
    const change = (user, status) => api(user, '/reservations/' + id, 'PATCH', { status });
    assert.equal((await product()).stock, 0);
    assert.equal((await record()).expiresAt.toISOString(), expiresAt);
    return { id, expiresAt, submit, record, product, markDue, change };
  }

  await t.test('a new TTL index pauses new holds but preserves retries and expiry', async () => {
    const { submit, id, product } = await hold();
    const name = await Reservation.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 3600 });
    try {
      assert.equal((await submit()).data.id, id);
      const kit = await Product.findByIdAndUpdate((await product())._id, { stock: 2, status: 'Low Stock' }, { returnDocument: 'after' });
      const result = await api(buyer, '/reservations', 'POST', { productId: kit.id, quantity: 1, requestId: randomUUID() });
      assert.equal(result.status, 503);
      assert.equal((await product()).stock, 2);
      await Reservation.collection.updateOne({ id }, { $set: { expiresAt: new Date(Date.now() - 10000) } });
      assert.equal(await sweepExpired({ id }), 1);
      assert.equal((await product()).stock, 5);
    } finally { await Reservation.collection.dropIndex(name); }
  });

  await t.test('retry does not extend a hold and workers return exactly the held quantity once', async () => {
    const { id, expiresAt, submit, record, product, markDue } = await hold();
    assert.equal((await submit()).data.expiresAt, expiresAt);
    assert.ok((await api(buyer, '/reservations/pending')).data.ids.includes(id));
    await sweepExpired();
    assert.equal((await product()).stock, 0);
    await markDue();
    await Promise.all(Array.from({ length: 6 }, () => sweepExpired()));
    const row = await record();
    assert.equal(row.status, 'Expired');
    assert.ok(row.expiredAt instanceof Date);
    const restored = await product();
    assert.equal(restored.stock, 3);
    assert.equal(restored.status, 'Low Stock');
    assert.equal((await submit()).data.status, 'Expired');
    await sweepExpired();
    assert.deepEqual(await product(), restored);
    assert.ok(!(await api(buyer, '/reservations/pending')).data.ids.includes(id));
    const summary = await api(buyer, '/summary');
    assert.equal(summary.data.reservations.find(item => item.id === id).expiredAt, row.expiredAt.toISOString());
    const sellerList = await api(seller, '/store/reservations');
    assert.equal(sellerList.data.reservations.find(item => item.id === id).status, 'Expired');
  });

  await t.test('late completion and cancellation cannot outrun the deadline before a scheduled sweep', async () => {
    const { change, markDue, record, product } = await hold();
    await markDue();
    const responses = await Promise.all([change(seller, 'Completed'), change(buyer, 'Cancelled')]);
    assert.deepEqual(responses.map(response => response.status), [409, 409]);
    await sweepExpired();
    assert.equal((await record()).status, 'Expired');
    assert.equal((await product()).stock, 3);
    for (const model of [Sale, BuyerReceipt, PointClaim, LoyaltyWallet]) {
      assert.equal(await model.countDocuments({}), 0, model.modelName);
    }
  });

  await t.test('legacy holds receive a single grace window and cancelled holds stay closed', async () => {
    const { id, record, product, change, markDue } = await hold();
    await Reservation.collection.updateOne({ id }, { $unset: { expiresAt: 1 }, $set: { createdAt: new Date(0) } });
    const start = await now();
    await backfillDeadlines();
    const deadline = +(await record()).expiresAt;
    assert.ok(deadline >= start + windowMs && deadline <= (await now()) + windowMs);
    await backfillDeadlines();
    assert.equal(+(await record()).expiresAt, deadline);
    assert.equal((await change(buyer, 'Cancelled')).status, 200);
    await markDue();
    await sweepExpired();
    assert.equal((await record()).status, 'Cancelled');
    assert.equal((await product()).stock, 3);
  });

  await t.test('a due hold leaves pending results even before the next worker interval', async () => {
    const { id, markDue } = await hold();
    await markDue();
    const pending = await api(buyer, '/reservations/pending');
    assert.equal(pending.status, 200);
    assert.ok(!pending.data.ids.includes(id));
    await sweepExpired();
  });

  await t.test('a completed pickup never returns stock or creates a second point claim', async () => {
    const { change, markDue, record, product } = await hold();
    assert.equal((await change(seller, 'Completed')).status, 200);
    await markDue();
    await sweepExpired();
    assert.equal((await record()).status, 'Completed');
    assert.equal((await product()).stock, 0);
    assert.equal(await PointClaim.countDocuments(), 1);
    assert.equal((await LoyaltyWallet.findOne({ buyerId: String(buyer._id), storeId })).balance, 30);
  });

  await t.test('an inconsistent legacy owner never receives stock, then repair permits safe retry', async () => {
    const { markDue, record, product } = await hold();
    const { _id } = await product();
    await Product.updateOne({ _id }, { storeId: String(other._id) });
    await markDue();
    await sweepExpired();
    assert.equal((await product()).stock, 0);
    assert.equal((await record()).storeId, storeId);
    assert.equal((await record()).status, 'Reserved');
    const Case = require('../models/ReconciliationCase');
    const issue = await Case.findById('reservation:' + (await record()).id);
    assert.ok(issue && !issue.resolvedAt);
    await Product.updateOne({ _id }, { storeId });
    await sweepExpired();
    assert.equal((await record()).status, 'Expired');
    assert.equal((await product()).stock, 3);
    assert.ok((await Case.findById(issue._id)).resolvedAt);
  });
});

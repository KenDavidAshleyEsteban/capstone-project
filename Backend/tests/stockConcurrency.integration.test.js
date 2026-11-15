const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');
const User = require('../models/User');
const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const Sale = require('../models/Sale');
const BuyerReceipt = require('../models/BuyerReceipt');
const { today } = require('../utils/saleValidation');

test('atomic inventory commits only one purchase of the last item', { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.JWT_SECRET = 'isolated-stock-concurrency-test-secret';
  const database = `gunpla_stock_concurrency_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: database });
  await Promise.all([User.init(), Product.init(), Reservation.init(), Sale.init(), BuyerReceipt.init()]);
  const [seller, buyerA, buyerB] = await Promise.all(['seller', 'buyer', 'buyer'].map((role, index) => User.create({
    username: `Stock Concurrency ${index}`, email: `stock-concurrency-${index}@test.invalid`,
    password: 'fixture-hash', role, storeName: index === 0 ? 'Concurrency Store' : '', isVerified: true
  })));
  const emailModule = require.resolve('../utils/sendEmail');
  require.cache[emailModule] = { id: emailModule, filename: emailModule, loaded: true, exports: async () => {} };
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const api = async (path, user, method = 'GET', body) => {
    const token = jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  const product = (extra = {}) => Product.create({
    id: `LAST-${randomUUID().slice(0, 8)}`, name: 'Last available kit', grade: 'HG', skill: 'Beginner',
    price: 99.99, stock: 1, status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: String(seller._id), ...extra
  });
  const reservationRequest = (item, extra = {}) => ({ requestId: randomUUID(), productId: item.id, quantity: 1, ...extra });
  const saleRequest = (item, extra = {}) => ({
    requestId: randomUUID(), type: 'product', productId: String(item._id), quantity: 1,
    unitPrice: 99.99, date: today(), deductStock: true, ...extra
  });
  const stock = async (item, quantity, version = 1) => {
    const saved = await Product.findById(item._id);
    assert.equal(saved.stock, quantity);
    assert.equal(saved.__v, version, 'Each committed inventory movement advances the editor version exactly once');
    return saved;
  };
  const assertOneWinner = (responses) => assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);

  await t.test('two buyers requesting the one remaining unit create one reservation and one stock deduction', async () => {
    const item = await product();
    const attempts = [buyerA, buyerB].map((user) => ({ user, body: reservationRequest(item) }));
    const responses = await Promise.all(attempts.map(({ user, body }) => api('/buyer/reservations', user, 'POST', body)));
    assertOneWinner(responses);
    const index = responses.findIndex((response) => response.status === 201);
    const winner = responses[index].data;
    assert.equal((await stock(item, 0)).status, 'Out of Stock');
    assert.equal(await Reservation.countDocuments({ productObjectId: item._id }), 1);
    assert.equal(await Sale.countDocuments({ 'lineItems.productId': item.id }), 0);
    assert.equal(await BuyerReceipt.countDocuments({ reservationId: winner.id }), 0);

    const replay = await api('/buyer/reservations', attempts[index].user, 'POST', attempts[index].body);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.id, winner.id);
    await stock(item, 0);

    const staleEdit = await api(`/products/${item.id}`, seller, 'PUT', { stock: 1, expectedVersion: item.__v });
    assert.equal(staleEdit.status, 409);
    await stock(item, 0);

    const completions = await Promise.all([1, 2].map(() => api(`/buyer/reservations/${winner.id}`, seller, 'PATCH', { status: 'Completed' })));
    assert.ok(completions.every((response) => response.status === 200));
    assert.equal(await Sale.countDocuments({ 'lineItems.productId': item.id }), 1);
    assert.equal(await BuyerReceipt.countDocuments({ reservationId: winner.id }), 1);
    await stock(item, 0);
  });

  await t.test('simultaneous retries from the same buyer return the same last-item reservation', async () => {
    const item = await product();
    const body = reservationRequest(item);
    const responses = await Promise.all([1, 2].map(() => api('/buyer/reservations', buyerA, 'POST', body)));
    assert.ok(responses.every((response) => [200, 201].includes(response.status)));
    assert.equal(responses[0].data.id, responses[1].data.id);
    assert.equal(await Reservation.countDocuments({ productObjectId: item._id }), 1);
    await stock(item, 0);
  });

  await t.test('a buyer reservation and a store sale compete for the same remaining unit', async () => {
    const item = await product();
    const responses = await Promise.all([
      api('/buyer/reservations', buyerA, 'POST', reservationRequest(item)),
      api('/sales', seller, 'POST', saleRequest(item))
    ]);
    assertOneWinner(responses);
    const reservations = await Reservation.countDocuments({ productObjectId: item._id });
    const sales = await Sale.countDocuments({ 'lineItems.productId': item.id });
    assert.equal(reservations + sales, 1, 'The final unit supports one inventory commitment across both endpoints');
    assert.equal((await stock(item, 0)).status, 'Out of Stock');
  });

  await t.test('simultaneous seller retries of the last-item sale save one receipt and deduct once', async () => {
    const item = await product();
    const body = saleRequest(item);
    const responses = await Promise.all([1, 2].map(() => api('/sales', seller, 'POST', body)));
    assert.ok(responses.every((response) => [200, 201].includes(response.status)), JSON.stringify(responses));
    assert.equal(responses[0].data.id, responses[1].data.id);
    assert.equal(await Sale.countDocuments({ storeId: String(seller._id), requestId: body.requestId }), 1);
    assert.equal(await Reservation.countDocuments({ productObjectId: item._id }), 0);
    await stock(item, 0);
  });

  await t.test('stock remains available when saving the reservation fails after its inventory update', async () => {
    const item = await product({ id: 'LAST-ROLLBACK', name: 'Rollback fixture kit' });
    // Force a real persistence error after stock is decremented, scoped to this test product only.
    const indexName = await Reservation.collection.createIndex({ productObjectId: 1 }, {
      name: 'rollback_fixture_product_unique', unique: true, partialFilterExpression: { productId: item.id }
    });
    try {
      await Reservation.create({
        id: `RSV-${randomUUID()}`, buyerId: String(buyerB._id), customer: buyerB.username,
        storeId: String(seller._id), store: seller.storeName, productObjectId: item._id, productId: item.id,
        name: item.name, quantity: 1, unitPrice: item.price, amount: item.price, requestId: randomUUID(), fingerprint: 'rollback-fixture'
      });
      const response = await api('/buyer/reservations', buyerA, 'POST', reservationRequest(item));
      assert.equal(response.status, 409);
      await stock(item, 1, 0);
      assert.equal(await Reservation.countDocuments({ productObjectId: item._id }), 1);
      assert.equal(await Reservation.countDocuments({ productObjectId: item._id, buyerId: String(buyerA._id) }), 0);
      assert.equal(await Sale.countDocuments({ 'lineItems.productId': item.id }), 0);
    } finally { await Reservation.collection.dropIndex(indexName); }
  });

  await t.test('quantity guards preserve status and do not hold stock for unavailable pickup listings', async () => {
    const item = await product({ stock: 7, status: 'Available' });
    const reserved = await api('/buyer/reservations', buyerA, 'POST', reservationRequest(item, { quantity: 2 }));
    assert.equal(reserved.status, 201);
    assert.equal((await stock(item, 5)).status, 'Low Stock');
    const rejected = await api('/buyer/reservations', buyerB, 'POST', reservationRequest(item, { quantity: 6 }));
    assert.equal(rejected.status, 409);
    await stock(item, 5);
    for (const status of ['Pre-order', 'Restock Soon']) {
      const unavailable = await product({ status });
      assert.equal((await api('/buyer/reservations', buyerA, 'POST', reservationRequest(unavailable))).status, 409);
      assert.equal((await stock(unavailable, 1, 0)).status, status);
      assert.equal((await api('/sales', seller, 'POST', saleRequest(unavailable))).status, 201);
      assert.equal((await stock(unavailable, 0)).status, status, 'Manual store sale preserves its explicit availability label');
    }
  });
});

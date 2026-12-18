const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Wallet = require('../models/LoyaltyWallet');
const BuyerReceipt = require('../models/BuyerReceipt');
const PointClaim = require('../models/PointClaim');
const StoreReward = require('../models/StoreReward');
const { audit } = require('../utils/sellerIds');

test('wallet migration credits each purchase once even when two snapshots have identical totals', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  process.env.JWT_SECRET = 'isolated-duplicate-credit-test-secret';
  const dbName = 'gunpla_credit_test_' + randomUUID();
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  const app = require('../app');
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  const db = mongoose.connection.db;
  const storeId = 'abcdef0123456789abcdef01';
  const store = 'Test store';
  await User.create({ _id: storeId, role: 'seller', username: 'Owner', storeName: store,
    email: 'owner@test.invalid', password: 'fixture-hash', isVerified: true });
  const reward = await StoreReward.create({ storeId, id: 'decal', title: 'Decal', description: 'One decal',
    enabled: true, cost: 150, stock: 2 });

  async function buyerWithPurchases(count) {
    const buyer = await User.create({ role: 'buyer', username: 'Buyer ' + count,
      email: 'buyer' + count + '@test.invalid', password: 'fixture-hash', isVerified: true });
    const buyerId = String(buyer._id);
    for (let i = 0; i < count; i++) {
      const credit = { buyerId, storeId, store, points: 100, date: '2026-01-01' };
      const receipt = await BuyerReceipt.create({ ...credit, id: randomUUID(), reservationId: randomUUID(),
        saleId: randomUUID(), amount: 1000, items: 'Kit', qrNonce: randomUUID(), claimedAt: new Date() });
      await PointClaim.create({ ...credit, id: randomUUID(), receiptId: receipt.id });
    }
    // Both buyers have the same historical wallet rows. Only the second earned two credits.
    const snapshot = { buyerId, store, balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 };
    await Wallet.collection.insertMany([{ ...snapshot, storeId }, { ...snapshot, storeId: storeId.toUpperCase() }]);
    return jwt.sign({ id: buyerId, role: 'buyer' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  }
  const onePurchase = await buyerWithPurchases(1);
  const twoPurchases = await buyerWithPurchases(2);
  await require('../utils/walletAccounting').audit(db, true);
  const preview = await audit(db);
  assert.equal(preview.duplicateGroups, 2);
  assert.deepEqual(preview.adjustments, [{
    buyerId: jwt.decode(onePurchase).id, storeId, recordedBalance: 200, verifiedBalance: 100
  }]);
  for (let pass = 0; pass < 2; pass++) assert.equal((await audit(db, true)).enforced, true);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/buyer';
  async function api(token, path, expectedStatus, body) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, data.message);
    return data;
  }
  const redeem = (token, status) => api(token, '/redemptions', status, {
    storeId, rewardId: reward.id, revision: reward.revision, requestId: randomUUID()
  });
  const stock = async () => (await api(onePurchase, '/rewards', 200)).rewards[0].stock;
  async function checkSummary(token, balance, earned, spent, pickups) {
    const summary = await api(token, '/summary', 200);
    assert.equal(summary.balance, balance);
    assert.deepEqual(summary.wallets.map(w => [w.storeId, w.balance, w.lifetimeEarned, w.lifetimeSpent]),
      [[storeId, balance, earned, spent]]);
    assert.equal(summary.redemptions.length, pickups);
  }

  await checkSummary(onePurchase, 100, 100, 0, 0);
  await redeem(onePurchase, 409);
  await checkSummary(onePurchase, 100, 100, 0, 0);
  assert.equal(await stock(), 2);

  await checkSummary(twoPurchases, 200, 200, 0, 0);
  assert.equal((await redeem(twoPurchases, 201)).balance, 50);
  assert.equal((await audit(db, true)).enforced, true);
  await checkSummary(twoPurchases, 50, 200, 150, 1);
  await redeem(twoPurchases, 409);
  assert.equal(await stock(), 1);

  await t.test('an earlier inflated merge is repaired once without losing subsequent purchases or debits', async () => {
    const buyerId = jwt.decode(twoPurchases).id;
    const wallet = await Wallet.findOne({ buyerId }).lean();
    // The previous migration added the same 100 twice, followed by another
    // real 100 credit and a 150 redemption. The correct current balance is 50.
    const snapshot = { ...wallet, lifetimeEarned: 100, lifetimeSpent: 0, balance: 100 };
    await db.collection('sellerwalletmerges').insertOne({
      source: { ...snapshot, _id: new mongoose.Types.ObjectId(), storeId: storeId.toUpperCase() },
      previous: snapshot, destination: wallet._id, storeId, mergedAt: new Date()
    });
    await Wallet.collection.updateOne({ buyerId }, { $inc: { lifetimeEarned: 100, balance: 100 } });
    const report = await audit(db);
    assert.equal(report.enforced, false);
    assert.equal(report.pendingMergeGroups, 1);
    assert.deepEqual(report.review, []);
    assert.deepEqual(report.adjustments, [{ buyerId, storeId, recordedBalance: 150, verifiedBalance: 50 }]);
    await checkSummary(twoPurchases, 150, 300, 150, 1);
    for (let pass = 0; pass < 2; pass++) assert.equal((await audit(db, true)).enforced, true);
    await checkSummary(twoPurchases, 50, 200, 150, 1);
    await redeem(twoPurchases, 409);
    assert.equal(await stock(), 1);
  });

  await t.test('an already overspent copy blocks migration without changing any balance or claim', async () => {
    const buyerId = jwt.decode(onePurchase).id;
    const wallet = await Wallet.findOne({ buyerId }).lean();
    await db.collection('sellerwalletmerges').insertOne({
      source: { ...wallet, _id: new mongoose.Types.ObjectId(), storeId: storeId.toUpperCase() },
      previous: wallet, destination: wallet._id, storeId, mergedAt: new Date()
    });
    await Wallet.collection.updateOne({ buyerId }, { $inc: { lifetimeEarned: 100, balance: 100 } });
    await redeem(onePurchase, 201);
    const before = await audit(db);
    assert.equal(before.review[0].buyerId, buyerId);
    assert.match(before.review[0].reason, /Spending exceeds verified credits/);
    await assert.rejects(audit(db, true), /Wallet review required/);
    assert.deepEqual(await audit(db), before);
    await checkSummary(onePurchase, 50, 200, 150, 1);
    assert.equal(await PointClaim.countDocuments({ buyerId }), 1);
  });
});

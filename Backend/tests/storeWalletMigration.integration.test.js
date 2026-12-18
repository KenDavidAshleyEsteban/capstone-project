const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const BuyerReceipt = require('../models/BuyerReceipt');
const PointClaim = require('../models/PointClaim');
const RewardRedemption = require('../models/RewardRedemption');
const LoyaltyWallet = require('../models/LoyaltyWallet');

test('pooled loyalty balances migrate to store wallets', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'isolated-wallet-migration-test-secret';
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: `wallet_migration_test_${Date.now()}_${process.pid}` });
  await Promise.all([User, BuyerReceipt, PointClaim, RewardRedemption, LoyaltyWallet].map(model => model.init()));
  const pooled = mongoose.connection.collection('loyaltywallets');
  await pooled.createIndex({ buyerId: 1 }, { unique: true });
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));

  const [first, second, buyer, other] = await Promise.all(['seller', 'seller', 'buyer', 'buyer'].map(async (role, index) => {
    const account = await User.create({
      username: `Migration ${index}`, email: `migration-${index}@test.invalid`, password: 'fixture-hash',
      role, isVerified: true, storeName: role === 'seller' ? 'Shared name' : ''
    });
    return String(account._id);
  }));
  async function summary(buyerId) {
    const token = jwt.sign({ id: buyerId, role: 'buyer' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/buyer/summary`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function oldClaim(buyerId, storeId, points, date) {
    const receiptId = randomUUID();
    await BuyerReceipt.create({
      id: receiptId, reservationId: randomUUID(), saleId: randomUUID(), buyerId, storeId, store: 'Shared name',
      date, amount: points * 10, points, items: 'Older kit', qrNonce: randomUUID(), claimedAt: new Date(date)
    });
    // Historical documents predate the required storeId on claims and redemptions.
    await PointClaim.collection.insertOne({
      id: randomUUID(), receiptId, buyerId, points, store: 'Shared name', date, createdAt: new Date(date)
    });
    return receiptId;
  }

  await t.test('concurrent loads apply past spending to the oldest credits once and preserve the pickup code', async () => {
    await pooled.insertOne({ buyerId: buyer, lifetimeEarned: 600, lifetimeSpent: 350, balance: 250 });
    // Insert out of order. A 350-point redemption consumes 200 from the first store and 150 from the second.
    await oldClaim(buyer, first, 100, '2026-01-03');
    await oldClaim(buyer, second, 300, '2026-01-02');
    await oldClaim(buyer, first, 200, '2026-01-01');
    await RewardRedemption.collection.insertOne({
      id: randomUUID(), buyerId: buyer, requestId: randomUUID(), rewardId: 'reward-panel', cost: 350,
      title: 'Free Panel Liner Use', store: 'Historical reward store', status: 'Ready for pickup',
      code: 'ORIGINAL-CODE', date: '2026-01-04', createdAt: new Date('2026-01-04')
    });
    const summaries = await Promise.all([summary(buyer), summary(buyer), summary(buyer)]);
    for (const result of summaries) {
      assert.equal(result.legacyReviewBalance, null);
      assert.equal(result.balance, 250);
      assert.equal(result.wallets.length, 2);
      assert.deepEqual(Object.fromEntries(result.wallets.map(row => [row.storeId, [row.balance, row.lifetimeEarned, row.lifetimeSpent]])),
        { [first]: [100, 300, 200], [second]: [150, 300, 150] });
      assert.equal(result.transactions.length, 3);
      assert.ok(result.transactions.every(row => row.storeId === (row.points === 300 ? second : first)));
      assert.equal(result.redemptions.length, 1);
      assert.equal(result.redemptions[0].code, 'ORIGINAL-CODE');
      assert.equal(result.redemptions[0].store, 'Historical reward store');
    }
    const audit = await pooled.findOne({ buyerId: buyer });
    assert.ok(audit.migratedAt instanceof Date);
    assert.equal(audit.balance, 250);
    assert.equal((await summary(buyer)).balance, 250);
    assert.equal(await LoyaltyWallet.countDocuments({ buyerId: buyer }), 2);
  });

  await t.test('importing a pooled debit cannot fund an unrelated overdue store pickup', async t => {
    const buyerId = String((await User.create({ role: 'buyer', username: 'Pooled buyer',
      email: 'pooled-debit@test.invalid', password: 'fixture-hash', isVerified: true }))._id);
    await oldClaim(buyerId, first, 100, '2026-01-01');
    await pooled.insertOne({ buyerId, balance: 50, lifetimeEarned: 100, lifetimeSpent: 50 });
    await RewardRedemption.collection.insertOne({
      id: randomUUID(), buyerId, requestId: randomUUID(), code: randomUUID(), cost: 50, status: 'Collected'
    });
    const pickup = await RewardRedemption.create({
      id: randomUUID(), requestId: randomUUID(), buyerId, storeId: first, store: 'Shared name',
      title: 'Unfunded', rewardId: 'legacy', inventorySource: 'unlimited', cost: 50,
      date: '2026-01-02', code: randomUUID(), collectBy: new Date(0)
    });
    t.mock.method(console, 'error', () => {});
    // First visit imports the historical spending after attempting the refund.
    assert.equal((await summary(buyerId)).balance, 50);
    const result = await summary(buyerId);
    assert.equal(result.balance, 50);
    assert.equal(result.redemptions.find(row => row.id === pickup.id).status, 'Refund pending');

    await LoyaltyWallet.updateOne({ buyerId, storeId: first }, { balance: 0, lifetimeSpent: 100 });
    const repaired = await summary(buyerId);
    assert.equal(repaired.balance, 50);
    assert.equal(repaired.wallets[0].lifetimeSpent, 50);
    assert.equal(repaired.redemptions.find(row => row.id === pickup.id).status, 'Expired');
  });

  await t.test('unreconciled points stay separate from new earnings until receipt data is corrected', async () => {
    await pooled.insertOne({ buyerId: other, lifetimeEarned: 120, lifetimeSpent: 0, balance: 120 });
    await oldClaim(other, first, 80, '2026-01-01');
    const receiptId = await oldClaim(other, second, 40, '2026-01-02');
    await BuyerReceipt.updateOne({ id: receiptId }, { $set: { points: 41 } });
    await LoyaltyWallet.create({ buyerId: other, storeId: first, store: 'Shared name', balance: 15, lifetimeEarned: 15 });
    const pending = await summary(other);
    assert.equal(pending.legacyReviewBalance, 120);
    assert.ok(pending.receipts.every(row => row.needsReview));
    assert.equal(pending.balance, 15);
    assert.equal(pending.wallets.length, 1);
    assert.equal((await pooled.findOne({ buyerId: other })).migratedAt, undefined);
    assert.equal(await PointClaim.countDocuments({ buyerId: other, storeId: { $exists: false } }), 2);

    await BuyerReceipt.updateOne({ id: receiptId }, { $set: { points: 40 } });
    const resolved = await summary(other);
    assert.equal(resolved.legacyReviewBalance, null);
    assert.ok(resolved.receipts.every(row => !row.needsReview));
    assert.equal(resolved.balance, 135);
    assert.equal(resolved.wallets.find(row => row.storeId === first).balance, 95);
    assert.equal(resolved.wallets.find(row => row.storeId === second).balance, 40);
  });

  await t.test('admin wallets merge once after explicit approval, including pooled credits and future claims', async () => {
    const { inspect, reconcile, assertReconciled } = require('../utils/adminWallets');
    const admin = String((await User.create({ _id: 'ab1234567890ab1234567890', role: 'admin', username: 'Admin', isVerified: true,
      email: 'admin@test.invalid', password: 'fixture-hash' }))._id);
    const buyerId = String((await User.create({ role: 'buyer', username: 'Returning buyer', isVerified: true,
      email: 'returning@test.invalid', password: 'fixture-hash' }))._id);
    await oldClaim(buyerId, admin, 17, '2026-01-01');
    await pooled.insertOne({ buyerId, balance: 17, lifetimeEarned: 17, lifetimeSpent: 0 });
    await LoyaltyWallet.create({ buyerId, storeId: admin, store: 'Admin', balance: 10, lifetimeEarned: 12, lifetimeSpent: 2 });
    await LoyaltyWallet.create({ buyerId, storeId: first, store: 'Shop', balance: 5, lifetimeEarned: 5 });
    const receipt = await BuyerReceipt.create({ id: randomUUID(), reservationId: randomUUID(), saleId: randomUUID(),
      buyerId, storeId: admin, store: 'Admin', date: '2026-01-02', amount: 50, points: 5, items: 'Kit', qrNonce: require('node:crypto').randomBytes(32).toString('base64url') });
    const key = admin + ':' + buyerId;
    assert.equal((await inspect()).destinations[key], '');
    await assert.rejects(assertReconciled(), /reconciliation/);
    await assert.rejects(reconcile({ [key]: admin }), /ineligible/);
    assert.equal((await LoyaltyWallet.findOne({ buyerId, storeId: admin })).balance, 10);
    const accounting = require('../utils/walletAccounting');
    const db = mongoose.connection.db;
    const destination = { buyerId, storeId: first };
    await LoyaltyWallet.collection.updateOne(destination, { $inc: { balance: 30 } });
    await assert.rejects(reconcile({ [key]: first }), /Invalid wallet totals/);
    assert.equal((await LoyaltyWallet.findOne({ buyerId, storeId: admin })).balance, 10);
    await assert.rejects(accounting.audit(db, true), /Invalid wallet totals/);
    await LoyaltyWallet.collection.updateOne(destination, { $inc: { balance: -30 } });
    assert.deepEqual(await accounting.audit(db, true), { invalid: 0, enforced: true });
    await assert.rejects(LoyaltyWallet.collection.updateOne(destination, { $inc: { balance: 1 } }), { code: 121 });
    assert.equal(await reconcile({ [key]: first }), 1);
    await assertReconciled();
    assert.equal(await reconcile({ [key]: first }), 0);
    const wallet = await LoyaltyWallet.findOne({ buyerId, storeId: first });
    assert.deepEqual([wallet.balance, wallet.lifetimeEarned, wallet.lifetimeSpent], [32, 34, 2]);
    assert.equal(await LoyaltyWallet.countDocuments({ buyerId }), 1);
    assert.equal((await PointClaim.findOne({ buyerId })).storeId, first);
    const routed = await BuyerReceipt.findById(receipt._id);
    assert.equal(routed.storeId, admin);
    assert.equal(routed.creditStoreId, first);
    const token = require('../utils/receiptToken').receiptToken(receipt.qrNonce);
    for (const expected of [201, 200]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/buyer/claims`, {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          Authorization: 'Bearer ' + jwt.sign({ id: buyerId, role: 'buyer' }, process.env.JWT_SECRET) },
        body: JSON.stringify({ token })
      });
      assert.equal(response.status, expected);
      const data = await response.json();
      assert.equal(data.balance, 37);
      assert.equal(data.transaction.storeId, first);
    }
    assert.equal(await LoyaltyWallet.countDocuments({ buyerId }), 1);
    assert.equal(await mongoose.connection.collection('adminwallettransfers').countDocuments({ destination: first }), 1);

    const { settleDue } = require('../utils/adminWallets');
    const pending = await RewardRedemption.create({
      id: randomUUID(), requestId: randomUUID(), buyerId, storeId: admin, store: 'Admin', title: 'Pending',
      rewardId: 'bonus', inventorySource: 'unlimited', cost: 5, date: '2026-01-02', code: randomUUID()
    });
    await LoyaltyWallet.create({ buyerId, storeId: admin, store: 'Admin', balance: 5, lifetimeSpent: 5, lifetimeEarned: 10 });
    // Legacy writes bypassed the schema's lower-case ID setter.
    const upper = admin.toUpperCase();
    await RewardRedemption.collection.updateOne({ id: pending.id }, { $set: { storeId: upper } });
    assert.equal((await inspect()).outstanding[0].storeId, upper);
    await assert.rejects(reconcile({ [key]: first }), /noncanonical admin store IDs/i);
    await assert.rejects(assertReconciled(), /noncanonical admin store IDs/i);
    assert.equal((await LoyaltyWallet.findOne({ buyerId, storeId: admin })).balance, 5);
    await RewardRedemption.collection.updateOne({ id: pending.id }, { $set: { storeId: admin } });
    await LoyaltyWallet.collection.updateOne({ buyerId, storeId: admin }, { $set: { storeId: upper } });
    await assert.rejects(settleDue(), /noncanonical admin store IDs/i);
    assert.equal((await RewardRedemption.findById(pending._id)).collectBy, undefined);
    await LoyaltyWallet.collection.updateOne({ buyerId, storeId: upper }, { $set: { storeId: admin } });
    await assert.rejects(reconcile({ [key]: first }), /Outstanding/);
    await assert.rejects(assertReconciled(), /Outstanding/);
    assert.ok((await settleDue()).outstanding[0].collectBy > new Date());
    assert.equal((await LoyaltyWallet.findOne({ buyerId, storeId: admin })).balance, 5);
    await RewardRedemption.updateOne({ id: pending.id }, { collectBy: new Date(0) });
    assert.equal((await settleDue()).outstanding.length, 0);
    await settleDue();
    assert.equal(await reconcile({ [key]: first }), 1);
    assert.equal((await LoyaltyWallet.findOne({ buyerId, storeId: first })).balance, 47);
  });
});

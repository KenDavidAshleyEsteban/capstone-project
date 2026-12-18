const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Wallet = require('../models/LoyaltyWallet');
const Pickup = require('../models/RewardRedemption');
const StoreReward = require('../models/StoreReward');
const { audit } = require('../utils/sellerIds');
const { sweepExpired } = require('../utils/rewardExpiry');

test('seller IDs merge safely without losing outstanding refunds', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  const dbName = 'gunpla_seller_ids_test_' + randomUUID();
  t.after(async () => {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  await Promise.all([User, Wallet, Pickup, StoreReward].map(model => model.init()));
  const db = mongoose.connection.db;
  const storeId = 'abcd1234abcd1234abcd1234';
  const upper = storeId.toUpperCase();
  const store = 'Test store';
  await User.create({ _id: storeId, username: 'Owner', storeName: store, email: 'seller@test.invalid',
    role: 'seller', isVerified: true, password: 'fixture-hash' });
  const buyer = await User.create({ username: 'Buyer', email: 'buyer@test.invalid', role: 'buyer',
    isVerified: true, password: 'fixture-hash' });
  const buyerId = String(buyer._id);
  // Raw writes reproduce historical IDs even after schema normalization is enabled.
  const wallets = db.collection('storeloyaltywallets');
  const pickups = db.collection('rewardredemptions');
  async function purchase(owner, points, collected) {
    const credit = { buyerId, storeId: owner, store, points, date: '2026-01-01' };
    const receiptId = randomUUID();
    await db.collection('buyerreceipts').insertOne({ ...credit, id: receiptId, claimedAt: new Date(),
      amount: points * 10, saleId: randomUUID(), reservationId: randomUUID(), qrNonce: randomUUID() });
    await db.collection('pointclaims').insertOne({ ...credit, id: randomUUID(), receiptId });
    if (collected) await pickups.insertOne({ buyerId, storeId: owner, id: randomUUID(), code: randomUUID(),
      requestId: randomUUID(), cost: collected, status: 'Collected', collectedAt: new Date() });
  }
  await wallets.insertMany([
    { buyerId, storeId, store, balance: 80, lifetimeEarned: 100, lifetimeSpent: 20 },
    { buyerId, storeId: upper, store, balance: 35, lifetimeEarned: 50, lifetimeSpent: 15 }
  ]);
  await pickups.insertOne({
    id: 'RWD-legacy', requestId: 'original-redemption', rewardId: 'bonus', storeId: upper, buyerId, store,
    title: 'Pending bonus', status: 'Ready for pickup', cost: 15, inventorySource: 'unlimited',
    date: '2026-01-02', code: 'A'.repeat(24), collectBy: new Date(0)
  });
  await purchase(storeId, 100, 20);
  await purchase(upper, 50, 0);
  const snapshot = () => wallets.find({ buyerId }).sort({ _id: 1 }).toArray();

  await t.test('preview leaves both wallets and the pickup unchanged', async () => {
    const before = await snapshot();
    const report = await audit(db);
    assert.equal(report.enforced, false);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await pickups.findOne({ buyerId })).storeId, upper);
  });

  await t.test('an inconsistent balance blocks the entire merge', async () => {
    await wallets.updateOne({ storeId }, { $inc: { balance: 1 } });
    const before = await snapshot();
    await assert.rejects(audit(db, true));
    assert.deepEqual(await snapshot(), before);
    assert.equal((await pickups.findOne({ buyerId })).storeId, upper);
    await wallets.updateOne({ storeId }, { $inc: { balance: -1 } });
  });

  await t.test('canonical wallet preserves all totals and remains stable on rerun', async () => {
    for (let pass = 0; pass < 2; pass++) {
      const report = await audit(db, true);
      assert.equal(report.invalid, 0);
      assert.equal(report.enforced, true);
      const rows = await snapshot();
      assert.equal(rows.length, 1);
      const wallet = rows[0];
      assert.equal(wallet.storeId, storeId);
      assert.deepEqual([wallet.balance, wallet.lifetimeEarned, wallet.lifetimeSpent], [115, 150, 35]);
      assert.equal((await pickups.findOne({ buyerId })).storeId, storeId);
    }
  });

  await t.test('an outstanding pickup refunds the merged wallet exactly once', async () => {
    assert.equal(await sweepExpired(), 1);
    assert.equal(await sweepExpired(), 0);
    const wallet = await wallets.findOne({ buyerId, storeId });
    assert.deepEqual([wallet.balance, wallet.lifetimeEarned, wallet.lifetimeSpent], [130, 150, 20]);
    assert.equal((await pickups.findOne({ buyerId })).status, 'Expired');
  });

  await t.test('an older database without a unique index reconciles exact duplicates too', async () => {
    await wallets.dropIndex('buyerId_1_storeId_1');
    const extra = { buyerId, storeId, store, balance: 8, lifetimeEarned: 10, lifetimeSpent: 2 };
    await purchase(storeId, 10, 2);
    await purchase(storeId, 10, 2);
    await wallets.insertMany([{ ...extra }, { ...extra }]);
    assert.equal((await audit(db)).duplicateGroups, 1);
    assert.equal((await audit(db, true)).enforced, true);
    const [merged] = await snapshot();
    assert.deepEqual([merged.balance, merged.lifetimeEarned, merged.lifetimeSpent], [146, 170, 24]);
    await assert.rejects(wallets.insertOne(extra), { code: 11000 });
    assert.equal((await audit(db, true)).invalid, 0);
  });

  await t.test('a historical merge with missing evidence cannot silently wipe a remaining balance', async () => {
    const missing = { buyerId: String(new mongoose.Types.ObjectId()), storeId, store,
      balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 };
    const { insertedId } = await wallets.insertOne({ ...missing });
    await db.collection('sellerwalletmerges').insertOne({
      source: { ...missing, _id: new mongoose.Types.ObjectId(), storeId: upper },
      previous: { ...missing, _id: insertedId }, storeId, destination: insertedId, mergedAt: new Date()
    });
    const before = await audit(db);
    assert.equal(before.review.length, 1);
    assert.equal(before.review[0].buyerId, missing.buyerId);
    await assert.rejects(audit(db, true), /Wallet review required/);
    assert.deepEqual(await audit(db), before);
    assert.equal((await wallets.findOne({ _id: insertedId })).balance, 100);
  });
});

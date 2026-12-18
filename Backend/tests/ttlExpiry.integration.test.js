const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Pickup = require('../models/RewardRedemption');
const Reservation = require('../models/Reservation');
const Wallet = require('../models/LoyaltyWallet');
const Product = require('../models/Product');
const rewards = require('../utils/rewardExpiry');
const holds = require('../utils/reservationExpiry');

test('legacy TTL indexes cannot delete pickups and holds before their workers settle them', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  const dbName = 'gunpla_ttl_test_' + randomUUID();
  t.after(async () => {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  const db = mongoose.connection.db;
  const pickups = db.collection(Pickup.collection.name);
  const reservations = db.collection(Reservation.collection.name);
  await pickups.createIndex({ collectBy: 1 }, { name: 'legacy_reward_cleanup', expireAfterSeconds: 0 });
  await reservations.createIndex({ expiresAt: 1 }, {
    name: 'legacy_active_hold_cleanup', expireAfterSeconds: 60, partialFilterExpression: { status: 'Reserved' }
  });
  await reservations.createIndex({ customer: 1 }, { name: 'customer_lookup' });
  const originalPickups = await pickups.indexes();
  const originalHolds = await reservations.indexes();

  // The expected compound indexes already exist. Even with no missing deadlines,
  // the extra TTL indexes alone must make both previews fail.
  assert.ok(originalPickups.some(i => i.name === 'status_1_collectBy_1'));
  assert.ok(originalHolds.some(i => i.name === 'status_1_expiresAt_1'));
  assert.equal((await rewards.audit(db)).enforced, false);
  assert.equal((await holds.audit(db)).enforced, false);

  const storeId = String(new mongoose.Types.ObjectId());
  const buyerId = String(new mongoose.Types.ObjectId());
  const owner = { storeId, buyerId, store: 'Test store' };
  const wallet = await Wallet.create({ ...owner, balance: 50, lifetimeEarned: 100, lifetimeSpent: 50 });
  const kit = await Product.create({ storeId, id: 'KIT', name: 'Test kit', grade: 'HG', skill: 'Beginner',
    price: 100, stock: 1, status: 'Low Stock', image: 'images/product-placeholder.svg' });
  const pickup = await Pickup.create({ ...owner, id: 'PICKUP', rewardId: 'bonus', inventorySource: 'unlimited',
    cost: 50, requestId: randomUUID(), code: randomUUID(), title: 'Bonus', date: '2026-01-01' });
  const hold = await Reservation.create({ ...owner, id: 'HOLD', customer: 'Test buyer', productObjectId: kit._id,
    productId: kit.id, name: kit.name, quantity: 1, unitPrice: 100, amount: 100, requestId: randomUUID(), fingerprint: 'kit' });
  const readPickup = () => Pickup.findById(pickup._id).lean();
  const readHold = () => Reservation.findById(hold._id).lean();
  const assertSafe = async (collection, original) => {
    const current = await collection.indexes();
    assert.ok(current.every(i => !Object.hasOwn(i, 'expireAfterSeconds')));
    for (const index of original.filter(i => !Object.hasOwn(i, 'expireAfterSeconds'))) {
      assert.deepEqual(current.find(i => i.name === index.name), index);
    }
  };

  await rewards.audit(db);
  await holds.audit(db);
  assert.deepEqual(await pickups.indexes(), originalPickups);
  assert.deepEqual(await reservations.indexes(), originalHolds);
  assert.equal((await readPickup()).collectBy, undefined);
  assert.equal((await readHold()).expiresAt, undefined);

  assert.equal((await rewards.audit(db, true)).enforced, true);
  await assertSafe(pickups, originalPickups);
  assert.deepEqual(await reservations.indexes(), originalHolds);
  assert.equal((await readHold()).expiresAt, undefined);
  const { collectBy } = await readPickup();
  assert.ok(collectBy instanceof Date);
  assert.equal((await holds.audit(db, true)).enforced, true);
  await assertSafe(reservations, originalHolds);
  const { expiresAt } = await readHold();
  assert.ok(expiresAt instanceof Date);
  for (const stage of [rewards, holds]) {
    assert.equal((await stage.audit(db, true)).enforced, true);
    assert.equal((await stage.audit(db)).enforced, true);
  }
  assert.deepEqual((await readPickup()).collectBy, collectBy);
  assert.deepEqual((await readHold()).expiresAt, expiresAt);

  await pickups.updateOne({ _id: pickup._id }, { $set: { collectBy: new Date(0) } });
  await reservations.updateOne({ _id: hold._id }, { $set: { expiresAt: new Date(0) } });
  for (const expected of [1, 0]) {
    assert.equal(await rewards.sweepExpired(), expected);
    assert.equal(await holds.sweepExpired(), expected);
  }
  const refunded = await readPickup();
  const returned = await readHold();
  assert.equal(refunded.status, 'Expired');
  assert.ok(refunded.refundedAt instanceof Date);
  assert.equal(returned.status, 'Expired');
  assert.ok(returned.expiredAt instanceof Date);
  const result = await Wallet.findById(wallet._id);
  assert.deepEqual([result.balance, result.lifetimeEarned, result.lifetimeSpent], [100, 100, 0]);
  assert.equal((await Product.findById(kit._id)).stock, 2);

  await t.test('ambiguous TTL indexes require review before any index is dropped', async () => {
    const future = new Date(Date.now() + 86400000);
    await pickups.updateOne({ _id: pickup._id }, { $set: { collectBy: future } });
    await reservations.updateOne({ _id: hold._id }, { $set: { expiresAt: future } });
    await pickups.createIndex({ collectBy: 1 }, { expireAfterSeconds: 86400, name: 'known_deadline' });
    await pickups.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400, name: 'other_retention' });
    const before = await pickups.indexes();
    const report = await rewards.audit(db);
    assert.equal(report.enforced, false);
    assert.equal(report.ttlIndexes.find(i => i.name === 'other_retention').removable, false);
    await assert.rejects(rewards.audit(db, true), /Manual TTL index review required/);
    assert.deepEqual(await pickups.indexes(), before);
    await reservations.createIndex({ expiresAt: -1 }, {
      name: 'unique_hold_cleanup', unique: true, expireAfterSeconds: 86400
    });
    await assert.rejects(holds.audit(db, true), /unique_hold_cleanup/);
    assert.equal(await reservations.indexExists('unique_hold_cleanup'), true);
  });

  await t.test('a misleading index name never passes the deadline audit', async () => {
    await reservations.dropIndex('unique_hold_cleanup');
    await reservations.dropIndex('status_1_expiresAt_1');
    await reservations.createIndex({ customer: -1 }, { name: 'status_1_expiresAt_1' });
    const report = await holds.audit(db);
    assert.equal(report.ttlIndexes.length, 0);
    assert.equal(report.indexed, false);
    assert.equal(report.enforced, false);
  });
});

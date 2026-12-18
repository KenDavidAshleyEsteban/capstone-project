const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Product = require('../models/Product');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const StoreReward = require('../models/StoreReward');
const RewardRedemption = require('../models/RewardRedemption');
const { rewardToken } = require('../utils/rewardToken');
const { backfillDeadlines, sweepExpired, startExpiryWorker } = require('../utils/rewardExpiry');

const week = 7 * 24 * 60 * 60 * 1000;

test('reward pickup deadlines and refunds', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'isolated-reward-expiry-tests';
  const database = `reward_expiry_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: database });
  await Promise.all([User, Product, LoyaltyWallet, StoreReward, RewardRedemption].map(model => model.init()));
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function api(user, path, method = 'GET', body) {
    const token = jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(base + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json(), cacheControl: response.headers.get('cache-control') };
  }
  const account = role => User.create({
    username: 'Pickup ' + role, email: randomUUID() + '@test.invalid', password: 'fixture-hash',
    role, isVerified: true, storeName: role === 'seller' ? 'Same name' : ''
  });
  const [seller, other, admin] = await Promise.all(['seller', 'seller', 'admin'].map(account));
  const storeId = String(seller._id);
  const verify = (body, user = seller) => api(user, '/buyer/store/redemptions/verify', 'POST', body);
  const setDeadline = (id, collectBy = new Date(Date.now() - 1000)) =>
    RewardRedemption.collection.updateOne({ id }, { $set: { collectBy } });

  async function issue(overrides = {}) {
    const buyer = await account('buyer');
    const buyerId = String(buyer._id);
    await LoyaltyWallet.create({ buyerId, storeId, store: seller.storeName, balance: 500, lifetimeEarned: 570, lifetimeSpent: 70 });
    const reward = await StoreReward.create({
      id: 'reward-' + randomUUID(), title: 'Workshop', description: 'One admission', storeId,
      cost: 50, stock: 1, enabled: true, ...overrides
    });
    const request = { storeId, rewardId: reward.id, requestId: randomUUID(), revision: reward.revision };
    const redeem = () => api(buyer, '/buyer/redemptions', 'POST', request);
    const result = await redeem();
    assert.equal(result.status, 201, result.data.message);
    assert.equal(result.data.balance, 450);
    const pickup = result.data.redemption;
    const inventory = () => StoreReward.findById(reward._id).lean();
    const read = suffix => api(buyer, '/buyer/redemptions/' + pickup.id + '/' + suffix);
    async function checkWallet(balance, spent) {
      const wallet = await LoyaltyWallet.findOne({ buyerId, storeId }).lean();
      assert.deepEqual([wallet.balance, wallet.lifetimeSpent, wallet.lifetimeEarned], [balance, spent, 570]);
    }
    const lookup = (user = buyer, key = request.requestId) => api(user, '/buyer/redemptions/by-request/' + key);
    return { pickup, buyer, buyerId, reward, inventory, read, redeem, lookup, checkWallet };
  }

  await t.test('a new TTL index pauses new debits while existing requests and refunds remain available', async () => {
    const { buyer, pickup, reward, redeem, inventory, checkWallet } = await issue({ stock: 2 });
    const name = await RewardRedemption.collection.createIndex({ collectBy: 1 }, { expireAfterSeconds: 3600 });
    try {
      assert.equal((await redeem()).data.redemption.id, pickup.id);
      const result = await api(buyer, '/buyer/redemptions', 'POST', {
        storeId, rewardId: reward.id, revision: reward.revision, requestId: randomUUID()
      });
      assert.equal(result.status, 503);
      await checkWallet(450, 120);
      assert.equal((await inventory()).stock, 1);
      await RewardRedemption.collection.updateOne({ id: pickup.id }, { $set: { collectBy: new Date(Date.now() - 10000) } });
      assert.equal(await sweepExpired({ id: pickup.id }), 1);
      await checkWallet(500, 70);
      assert.equal((await inventory()).stock, 2);
    } finally { await RewardRedemption.collection.dropIndex(name); }
  });

  await t.test('request recovery is private and returns the original pickup without a second debit', async () => {
    const { pickup, buyer, lookup, redeem, inventory, checkWallet } = await issue({ stock: 3 });
    const stranger = await account('buyer');
    const unknown = await lookup(buyer, randomUUID());
    assert.equal(unknown.status, 404);
    assert.equal(unknown.data.code, 'REDEMPTION_NOT_FOUND');
    assert.deepEqual(await lookup(stranger), unknown);
    assert.equal((await lookup(seller)).status, 403);
    assert.equal((await lookup(buyer, 'short')).status, 400);
    const recovered = await lookup();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.cacheControl, 'no-store');
    assert.deepEqual(recovered.data, { redemption: pickup, balance: 450 });
    assert.deepEqual((await redeem()).data, recovered.data);
    assert.equal((await verify({ code: pickup.code, confirm: true })).status, 200);
    const collected = await lookup();
    assert.equal(collected.data.redemption.id, pickup.id);
    assert.equal(collected.data.redemption.status, 'Collected');
    assert.equal((await inventory()).stock, 2);
    assert.equal(await RewardRedemption.countDocuments({ buyerId: String(buyer._id) }), 1);
    await checkWallet(450, 120);
  });

  await t.test('request recovery refunds an overdue pickup once and returns its final balance', async () => {
    const { pickup, lookup, redeem, inventory, checkWallet } = await issue();
    await setDeadline(pickup.id);
    const recovered = await lookup();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.redemption.status, 'Expired');
    assert.equal(recovered.data.redemption.code, undefined);
    assert.equal(recovered.data.balance, 500);
    assert.deepEqual((await lookup()).data, recovered.data);
    assert.deepEqual((await redeem()).data, recovered.data);
    assert.equal((await inventory()).stock, 1);
    await checkWallet(500, 70);
  });

  await t.test('refreshing a five-minute QR never extends the seven-day pickup window', async () => {
    const start = Date.now();
    const { pickup, read, redeem, checkWallet } = await issue({ stock: null });
    const deadline = Date.parse(pickup.collectBy);
    assert.ok(deadline >= start + week && deadline <= Date.now() + week);
    const qr = await read('qr');
    assert.equal(qr.status, 200);
    assert.equal(Date.parse(qr.data.expiresAt) - Date.parse(qr.data.serverTime), 300000);
    assert.equal((await verify({ token: rewardToken(pickup.id, Date.now() - 1000), confirm: true })).status, 410);
    assert.equal((await redeem()).data.redemption.collectBy, pickup.collectBy);
    const soon = new Date(Date.now() + 60000);
    await setDeadline(pickup.id, soon);
    assert.equal((await read('qr')).data.expiresAt, soon.toISOString());
    assert.equal((await read('status')).data.collectBy, soon.toISOString());
    assert.equal((await verify({ code: pickup.code })).data.redemption.collectBy, soon.toISOString());
    await checkWallet(450, 120);
  });

  // Read an independent time bound from the replica set. Skew only the Node
  // process, preserving BSON Date instances, timer scheduling and real elapsed time.
  const databaseTime = async () => +(await mongoose.connection.db.command({ hello: 1 })).localTime;
  async function withClockOffset(ms, run) {
    const realDate = global.Date;
    const now = () => realDate.now() + ms;
    global.Date = new Proxy(realDate, {
      construct: (target, args) => Reflect.construct(target, args.length ? args : [now()]),
      get: (target, key) => key === 'now' ? now : target[key]
    });
    try { await run(); } finally { global.Date = realDate; }
  }

  await t.test('a fast app clock cannot expire a live pickup or stamp collection after its deadline', async () => {
    await withClockOffset(10000, async () => {
      const start = await databaseTime();
      const { pickup, read, checkWallet } = await issue();
      const issued = Date.parse(pickup.collectBy) - week;
      assert.ok(issued >= start && issued <= await databaseTime(), 'pickup deadline starts at database time');
      const before = await databaseTime();
      const deadline = before + 6000;
      await setDeadline(pickup.id, new Date(deadline));
      await sweepExpired();
      const status = await read('status');
      assert.equal(status.data.status, 'Ready for pickup');
      const qr = await read('qr');
      assert.equal(qr.status, 200);
      assert.equal(Date.parse(qr.data.expiresAt), deadline);
      const result = await verify({ token: rewardToken(pickup.id, deadline), confirm: true });
      assert.equal(result.status, 200, result.data.message);
      const after = await databaseTime();
      for (const time of [status.data.serverTime, qr.data.serverTime, result.data.serverTime, result.data.redemption.collectedAt]) {
        assert.ok(Date.parse(time) >= before && Date.parse(time) <= after, 'timestamp outside database time bounds: ' + time);
      }
      const row = await RewardRedemption.findOne({ id: pickup.id }).lean();
      assert.equal(row.collectedAt.toISOString(), result.data.redemption.collectedAt);
      assert.ok(+row.collectedAt < deadline);
      await checkWallet(450, 120);
    });
  });

  await t.test('a slow app clock cannot revive an expired QR or delay a due refund', async () => {
    const { pickup, read, checkWallet, inventory } = await issue();
    const before = await databaseTime();
    await withClockOffset(-10000, async () => {
      const token = rewardToken(pickup.id, before - 1000);
      assert.equal((await verify({ token, confirm: true })).status, 410);
      await setDeadline(pickup.id, new Date(before - 1000));
      await sweepExpired();
      const row = await RewardRedemption.findOne({ id: pickup.id }).lean();
      assert.equal(row.status, 'Expired');
      assert.ok(+row.refundedAt >= before && +row.refundedAt <= await databaseTime());
      assert.equal((await read('qr')).status, 409);
      assert.equal((await verify({ code: pickup.code, confirm: true })).status, 409);
      assert.equal((await read('status')).data.refundedAt, row.refundedAt.toISOString());
      await checkWallet(500, 70);
      assert.equal((await inventory()).stock, 1);
    });
  });

  await t.test('late QR and manual confirmations cannot beat simultaneous refund workers or duplicate the credit', async () => {
    const { pickup, buyerId, read, redeem, inventory, checkWallet } = await issue();
    const { id, code } = pickup;
    const untouched = await LoyaltyWallet.create({
      buyerId, storeId: String(other._id), store: other.storeName, balance: 17, lifetimeEarned: 17
    });
    const token = rewardToken(id, Date.now() + 300000);
    await setDeadline(id);
    const [manual, qr] = await Promise.all([
      verify({ code, confirm: true }), verify({ token, confirm: true }), sweepExpired(), sweepExpired(), read('status')
    ]);
    assert.equal(manual.status, 409);
    assert.equal(qr.status, 409);
    assert.equal((await verify({ code }, other)).status, 404);
    const preview = await verify({ code });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.redemption.status, 'Expired');
    assert.equal(preview.data.redemption.code, undefined);
    assert.equal((await read('qr')).status, 409);
    const saved = await RewardRedemption.findOne({ id }).lean();
    assert.equal(saved.status, 'Expired');
    assert.ok(saved.refundedAt instanceof Date);
    assert.ok(saved.refundedAt >= saved.collectBy);
    assert.equal(saved.collectedAt, undefined);
    await sweepExpired();
    const replay = await redeem();
    assert.equal(replay.status, 200);
    assert.equal(replay.data.redemption.id, id);
    assert.equal(replay.data.redemption.refundedAt, saved.refundedAt.toISOString());
    assert.equal(replay.data.balance, 500);
    await checkWallet(500, 70);
    assert.equal((await LoyaltyWallet.findById(untouched._id)).balance, 17);
    assert.equal((await inventory()).stock, 1);
  });

  await t.test('summary refunds the original price and releases one unit after a restock and archive', async () => {
    const { pickup, buyer, reward, inventory, checkWallet } = await issue();
    const url = '/buyer/store/rewards/' + reward.id;
    const version = (await inventory()).version + 1;
    for (const stock of [1000000, null]) {
      assert.equal((await api(seller, url, 'PATCH', { version, stock })).status, 409);
    }
    const edit = await api(seller, url, 'PATCH', { version, stock: 6, cost: 85, enabled: false });
    assert.equal(edit.status, 200, edit.data.message);
    assert.equal((await api(seller, url, 'DELETE', { version: (await inventory()).version + 1 })).status, 200);
    await setDeadline(pickup.id);
    const summary = await api(buyer, '/buyer/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.data.balance, 500);
    assert.equal(summary.data.redemptions[0].status, 'Expired');
    assert.ok(summary.data.redemptions[0].refundedAt);
    await checkWallet(500, 70);
    const restored = await inventory();
    assert.equal(restored.stock, 7);
    assert.equal(restored.cost, 85);
    assert.equal(restored.archived, true);
    assert.equal(restored.enabled, false);
  });

  await t.test('status releases linked inventory exactly once and guards store transfers while held', async () => {
    const item = await Product.create({
      id: randomUUID(), name: 'Last kit', grade: 'HG', skill: 'Beginner', price: 500, stock: 1,
      status: 'Low Stock', image: 'images/product-placeholder.svg', storeId
    });
    const { pickup, read, inventory, checkWallet } = await issue({ productId: item._id, stock: null });
    const update = body => api(admin, '/products/' + item.id, 'PUT', body);
    assert.equal((await Product.findById(item._id)).stock, 0);
    assert.equal((await update({ storeId: String(other._id) })).status, 409);
    assert.equal((await update({ stock: 1000000 })).status, 409);
    await setDeadline(pickup.id);
    const response = await read('status');
    assert.equal(response.status, 200);
    assert.equal(response.data.status, 'Expired');
    assert.ok(response.data.refundedAt);
    await sweepExpired();
    await checkWallet(500, 70);
    const restored = await Product.findById(item._id);
    assert.equal(restored.stock, 1);
    assert.equal(restored.status, 'Low Stock');
    assert.equal(restored.__v, item.__v + 2);
    assert.equal((await inventory()).stock, null);
    assert.equal((await update({ storeId: String(other._id) })).status, 200);
  });

  await t.test('collected rewards never refund even after the pickup deadline passes', async () => {
    const { pickup, read, checkWallet, inventory } = await issue();
    assert.equal((await verify({ code: pickup.code, confirm: true })).status, 200);
    await setDeadline(pickup.id);
    await sweepExpired();
    const status = (await read('status')).data;
    assert.equal(status.status, 'Collected');
    assert.equal(status.refundedAt, undefined);
    await checkWallet(450, 120);
    assert.equal((await inventory()).stock, 0);
  });

  await t.test('an unlimited reward never adds units if the seller later limits stock', async () => {
    const { pickup, reward, inventory, checkWallet } = await issue({ stock: null });
    const edit = await api(seller, '/buyer/store/rewards/' + reward.id, 'PATCH', {
      version: (await inventory()).version + 1, stock: 5
    });
    assert.equal(edit.status, 200, edit.data.message);
    await setDeadline(pickup.id);
    assert.equal((await verify({ code: pickup.code, confirm: true })).status, 409);
    await sweepExpired();
    await checkWallet(500, 70);
    assert.equal((await inventory()).stock, 5);
  });

  await t.test('older store pickups get one grace period, refund points and flag uncertain stock for review', async () => {
    const { pickup, read, inventory, checkWallet } = await issue();
    const { id } = pickup;
    await RewardRedemption.collection.updateOne({ id }, {
      $unset: { collectBy: 1, inventorySource: 1 }, $set: { createdAt: new Date(Date.now() - 4 * week) }
    });
    const start = Date.now();
    await backfillDeadlines();
    const original = await RewardRedemption.findOne({ id }).lean();
    assert.ok(+original.collectBy >= start + week && +original.collectBy <= Date.now() + week);
    assert.equal(original.inventorySource, 'legacy');
    await backfillDeadlines();
    assert.equal((await read('status')).data.collectBy, original.collectBy.toISOString());
    await checkWallet(450, 120);
    await setDeadline(id);
    await sweepExpired();
    await checkWallet(500, 70);
    assert.equal((await inventory()).stock, 0);
    assert.equal((await RewardRedemption.findOne({ id })).inventoryReview, true);
  });

  await t.test('a missing historical debit cannot use a newer pickup before or after collection', async t => {
    const buyer = await account('buyer');
    const buyerId = String(buyer._id);
    const owner = { buyerId, storeId, store: seller.storeName };
    await LoyaltyWallet.create({ ...owner, balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 });
    const offer = { storeId, title: 'Workshop', description: 'One admission', cost: 50, enabled: true };
    const old = await StoreReward.create({ ...offer, id: 'old-workshop', stock: 0 });
    const fresh = await StoreReward.create({ ...offer, id: 'new-workshop', stock: 1 });
    const missing = await RewardRedemption.create({
      ...owner, id: randomUUID(), requestId: randomUUID(), code: randomUUID(), date: '2026-01-01',
      rewardId: old.id, title: old.title, cost: 50, inventorySource: 'reward', collectBy: new Date(0)
    });
    const summary = async () => (await api(buyer, '/buyer/summary')).data;
    const oldStock = async () => (await api(seller, '/buyer/store/rewards')).data.rewards.find(r => r.id === old.id).stock;
    const issues = async () => (await api(admin, '/admin/database')).data.issues.filter(i => i.reference === missing.id);
    const log = t.mock.method(console, 'error', () => {});
    assert.equal((await summary()).redemptions[0].status, 'Refund pending');
    const [issue] = await issues();
    assert.equal(issue.kind, 'refund');
    const retry = () => api(admin, '/admin/reconciliation/' + encodeURIComponent(issue.id) + '/retry', 'POST');
    const redeemed = await api(buyer, '/buyer/redemptions', 'POST', {
      storeId, rewardId: fresh.id, requestId: randomUUID(), revision: fresh.revision
    });
    assert.equal(redeemed.status, 201);
    assert.equal(redeemed.data.balance, 50);
    assert.equal((await retry()).status, 409);
    assert.equal((await summary()).balance, 50);
    assert.equal(await oldStock(), 0);
    assert.equal((await verify({ code: redeemed.data.redemption.code, confirm: true })).status, 200);
    assert.equal((await api(buyer, '/buyer/redemptions/' + missing.id + '/status')).status, 409);
    assert.equal((await retry()).status, 409);
    const pending = await summary();
    assert.equal(pending.balance, 50);
    assert.equal(pending.wallets[0].lifetimeSpent, 50);
    assert.equal(pending.redemptions.find(r => r.id === missing.id).status, 'Refund pending');
    assert.equal((await issues())[0].id, issue.id);
    assert.equal(await oldStock(), 0);
    log.mock.restore();

    // A verified repair restores the missing 50-point charge alongside the collected one.
    await LoyaltyWallet.updateOne({ buyerId, storeId }, { $set: { balance: 0, lifetimeSpent: 100 } });
    assert.equal((await retry()).status, 200);
    assert.equal((await retry()).status, 409);
    const repaired = await summary();
    assert.equal(repaired.balance, 50);
    assert.equal(repaired.wallets[0].lifetimeSpent, 50);
    assert.equal(await oldStock(), 1);
    assert.deepEqual(await issues(), []);
  });

  await t.test('an admin transfer cannot replace a lost debit on a wallet-linked pickup', async t => {
    const { buyer, buyerId, pickup, lookup, inventory, checkWallet } = await issue();
    // A partial restore lost the new charge. The other 70 spent points belong to an admin transfer.
    await mongoose.connection.collection('adminwallettransfers').insertOne({
      source: { buyerId, storeId: String(admin._id), lifetimeSpent: 70 }, destination: storeId
    });
    await LoyaltyWallet.updateOne({ buyerId, storeId }, { balance: 500, lifetimeSpent: 70 });
    await setDeadline(pickup.id);
    const log = t.mock.method(console, 'error', () => {});
    const pending = await lookup(buyer);
    assert.equal(pending.data.redemption.status, 'Refund pending');
    assert.equal(pending.data.balance, 500);
    assert.equal((await inventory()).stock, 0);
    log.mock.restore();

    await LoyaltyWallet.updateOne({ buyerId, storeId }, { balance: 450, lifetimeSpent: 120 });
    assert.equal((await lookup()).data.redemption.status, 'Expired');
    await checkWallet(500, 70);
    assert.equal((await inventory()).stock, 1);
  });

  await t.test('a failed refund rolls back cleanly and the worker retries without buyer activity', async t => {
    const { pickup, buyer, buyerId, inventory, checkWallet } = await issue();
    const { id } = pickup;
    const wallet = { buyerId, storeId };
    await LoyaltyWallet.updateOne(wallet, { lifetimeSpent: 0 });
    await setDeadline(id);
    const log = t.mock.method(console, 'error', () => {});
    const summary = await api(buyer, '/buyer/summary');
    assert.equal(summary.data.redemptions[0].status, 'Refund pending');
    assert.equal(summary.data.redemptions[0].code, undefined);
    assert.ok(log.mock.calls.some(call => call.arguments[1] === id));
    assert.equal((await RewardRedemption.findOne({ id })).refundedAt, undefined);
    assert.equal((await inventory()).stock, 0);
    await checkWallet(450, 0);
    await LoyaltyWallet.updateOne(wallet, { lifetimeSpent: 120 });
    const stop = startExpiryWorker();
    t.after(stop);
    for (let i = 0; i < 100; i++) {
      if (await RewardRedemption.exists({ id, status: 'Expired' })) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await checkWallet(500, 70);
    assert.equal((await inventory()).stock, 1);
    assert.ok((await RewardRedemption.findOne({ id })).refundedAt);
  });
});

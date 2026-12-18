const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Wallet = require('../models/LoyaltyWallet');
const StoreReward = require('../models/StoreReward');
const Pickup = require('../models/RewardRedemption');
const { sweepExpired } = require('../utils/rewardExpiry');
const { audit } = require('../utils/walletAccounting');
const reconciliation = require('../utils/reconciliation');
const Case = require('../models/ReconciliationCase');

test('admin database monitoring and refund reconciliation', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'isolated-reconciliation-test-secret';
  const dbName = 'reconciliation_test_' + randomUUID();
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  const app = require('../app');
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  await audit(mongoose.connection.db, true);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/admin';
  const [admin, buyer, seller] = await Promise.all(['admin', 'buyer', 'seller'].map(role => User.create({
    role, username: 'Test ' + role, email: role + '@test.invalid', password: 'fixture-hash', isVerified: true
  })));
  async function api(user, path = '/database', method = 'GET', role = user?.role, body) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (user) headers.Authorization = 'Bearer ' + jwt.sign({ id: String(user._id), role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(url + path, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  const monitor = async () => {
    const result = await api(admin);
    assert.equal(result.status, 200, result.data.message);
    return result.data;
  };
  const retry = (user, id) => api(user, '/reconciliation/' + encodeURIComponent(id) + '/retry', 'POST');
  const review = (user, id, note) => api(user, '/reconciliation/' + encodeURIComponent(id) + '/resolve', 'POST', user.role, { note });
  const storeId = String(seller._id);
  const buyerId = String(buyer._id);
  const offer = await StoreReward.create({ storeId, id: 'limited', title: 'One decal', description: 'A decal',
    enabled: true, cost: 50, stock: 0 });
  const pickup = await Pickup.create({ storeId, buyerId, store: 'Shop', id: 'RWD-' + randomUUID(),
    requestId: randomUUID(), rewardId: offer.id, title: offer.title, cost: 50, inventorySource: 'reward',
    date: '2026-01-01', code: randomUUID(), collectBy: new Date(0) });
  // Totals balance, but the wallet is missing the original debit. The worker must not mint points.
  const wallet = await Wallet.create({ buyerId, storeId, store: 'Shop', balance: 50, lifetimeEarned: 50, lifetimeSpent: 0 });
  const log = t.mock.method(console, 'error', () => {});
  assert.equal(await sweepExpired(), 0);
  const first = await monitor();
  assert.equal(await sweepExpired(), 0);
  log.mock.restore();
  const second = await monitor();
  const [issue] = second.issues;

  await t.test('repeated failures persist as one case and leave wallet and stock untouched', async () => {
    assert.equal(second.status, 'attention');
    assert.ok(Number.isFinite(Date.parse(second.serverTime)));
    assert.equal(second.checks.openIssues, 1);
    assert.equal(second.checks.overdueRewards, 1);
    assert.equal(second.checks.invalidWallets, 0);
    assert.equal(second.checks.adminIndex, true);
    assert.equal(second.checks.walletValidator, true);
    assert.equal(second.issues.length, 1);
    assert.ok(issue.id);
    assert.equal(issue.id, first.issues[0].id);
    assert.equal(issue.reference, pickup.id);
    assert.equal(issue.canRetry, true);
    assert.ok(issue.attempts >= 2);
    assert.ok(!JSON.stringify(second).includes(pickup.code));
    assert.equal((await Wallet.findById(wallet._id)).balance, 50);
    assert.equal((await StoreReward.findById(offer._id)).stock, 0);
    assert.equal((await Pickup.findById(pickup._id)).status, 'Ready for pickup');
  });

  await t.test('monitoring and retries require current administrator authority', async () => {
    for (const user of [null, buyer, seller]) {
      const denied = user ? 403 : 401;
      assert.equal((await api(user)).status, denied);
      assert.equal((await retry(user, issue.id)).status, denied);
    }
    assert.equal((await api(seller, '/database', 'GET', 'admin')).status, 403);
    assert.equal((await review(admin, issue.id, 'Cannot close a pending refund.')).status, 409);
    await User.updateOne({ _id: admin._id }, { isVerified: false });
    assert.equal((await api(admin)).status, 403);
    await User.updateOne({ _id: admin._id }, { isVerified: true });
  });

  await t.test('a repaired wallet allows exactly one credit and inventory return', async () => {
    await Wallet.updateOne({ _id: wallet._id }, { $set: { lifetimeSpent: 50, lifetimeEarned: 100 } });
    const outcomes = await Promise.all([retry(admin, issue.id), retry(admin, issue.id)]);
    const result = outcomes.find(r => r.status === 200) || outcomes[0];
    assert.equal(result.status, 200, result.data.message);
    assert.equal(result.data.resolved, true);
    assert.equal((await retry(admin, issue.id)).status, 409);
    assert.equal(await sweepExpired(), 0);
    const saved = await Wallet.findById(wallet._id);
    assert.deepEqual([saved.balance, saved.lifetimeSpent, saved.lifetimeEarned], [100, 0, 100]);
    assert.equal((await StoreReward.findById(offer._id)).stock, 1);
    assert.equal((await Pickup.findById(pickup._id)).status, 'Expired');
    const after = await monitor();
    assert.equal(after.checks.overdueRewards, 0);
    assert.equal(after.checks.openIssues, 0);
    assert.deepEqual(after.issues, []);
  });

  await t.test('legacy stock reviews are backfilled once and require an attributed inventory note', async () => {
    await Pickup.updateOne({ _id: pickup._id }, { inventoryReview: true });
    const db = mongoose.connection.db;
    assert.equal((await reconciliation.audit(db)).invalid, 1);
    for (let pass = 0; pass < 2; pass++) assert.equal((await reconciliation.audit(db, true)).enforced, true);
    const [stock] = (await monitor()).issues;
    assert.equal(stock.canRetry, false);
    assert.equal(stock.attempts, 1);
    const note = 'Verified returned item against original stock.';
    assert.equal((await retry(admin, stock.id)).status, 409);
    assert.equal((await review(seller, stock.id, note)).status, 403);
    assert.equal((await review(admin, stock.id, '   ')).status, 400);
    assert.equal((await review(admin, stock.id, note)).status, 200);
    assert.equal((await review(admin, stock.id, note)).status, 409);
    const saved = await Case.findById(stock.id);
    assert.equal(saved.note, note);
    assert.equal(saved.resolvedBy, String(admin._id));
    assert.equal((await Pickup.findById(pickup._id)).inventoryReview, false);
    assert.equal((await Wallet.findById(wallet._id)).balance, 100);
    assert.equal((await StoreReward.findById(offer._id)).stock, 1);
  });

  await t.test('a newly added TTL index overrides healthy worker heartbeats until repaired', async () => {
    await reconciliation.monitor('rewards', sweepExpired);
    const holds = require('../utils/reservationExpiry');
    await reconciliation.monitor('reservations', holds.sweepExpired);
    assert.equal((await monitor()).status, 'healthy');
    const db = mongoose.connection.db;
    await db.collection('reservations').createIndex({ expiresAt: -1 }, { name: 'hidden_cleanup', hidden: true, expireAfterSeconds: 0 });
    const warning = await monitor();
    assert.equal(warning.status, 'attention');
    assert.equal(warning.checks.reservationTTLIndexes, 1);
    assert.equal(warning.checks.rewardTTLIndexes, 0);
    assert.equal((await holds.audit(db, true)).enforced, true);
    assert.equal((await monitor()).status, 'healthy');
  });

  await t.test('worker outages, recovery and stale heartbeats surface on the dashboard', async () => {
    const sweep = reconciliation.monitor;
    await sweep('rewards', sweepExpired);
    await assert.rejects(sweep('reservations', async () => { throw new Error('private error'); }));
    const failed = await monitor();
    assert.equal(failed.status, 'attention');
    assert.ok(!JSON.stringify(failed).includes('private error'));
    await sweep('reservations', require('../utils/reservationExpiry').sweepExpired);
    assert.equal((await monitor()).status, 'healthy');
    await mongoose.connection.db.collection('expiryworkers').updateOne({ _id: 'rewards' }, { $set: { lastSuccessAt: new Date(0) } });
    assert.equal((await monitor()).status, 'attention');
  });

  await t.test('the review queue keeps all cases reachable across repeated worker attempts', async () => {
    await Case.insertMany(Array.from({ length: 51 }, (_, n) => ({
      _id: 'refund:item-' + n, kind: 'refund', reference: 'item-' + n, firstSeenAt: new Date(n)
    })));
    await reconciliation.report('refund', 'item-50');
    const firstPage = await monitor();
    assert.equal(firstPage.issues.length, 50);
    assert.equal(firstPage.pages, 2);
    const nextPage = await api(admin, '/database?page=2');
    assert.equal(nextPage.data.issues[0].reference, 'item-50');
    assert.equal((await api(admin, '/database?page=-1')).status, 400);
  });
});

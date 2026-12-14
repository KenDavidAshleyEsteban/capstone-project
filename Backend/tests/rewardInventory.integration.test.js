const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const StoreReward = require('../models/StoreReward');
const RewardRedemption = require('../models/RewardRedemption');

test('seller rewards and inventory are isolated by store', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  process.env.JWT_SECRET = 'isolated-reward-inventory-test-secret';
  const database = `reward_inventory_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: database });
  await Promise.all([User, Product, Reservation, LoyaltyWallet, StoreReward, RewardRedemption].map(model => model.init()));
  const [seller, other, buyer, second, broke] = await Promise.all(['seller', 'seller', 'buyer', 'buyer', 'buyer'].map((role, index) => User.create({
    username: `Reward account ${index}`, email: `reward-${index}@test.invalid`, password: 'fixture-hash',
    role, isVerified: true, storeName: role === 'seller' ? 'Same store name' : ''
  })));
  const storeId = String(seller._id);
  await LoyaltyWallet.insertMany([buyer, second].map(user => ({
    buyerId: String(user._id), storeId, store: seller.storeName, balance: 500, lifetimeEarned: 500
  })));
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/buyer`;
  async function api(user, path, method = 'GET', body) {
    const token = jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(base + path, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }
  const settings = '/store/rewards';
  const draft = { title: 'Build session', description: 'One seat at a build session', cost: 50, stock: null, productId: null, enabled: true };
  const kit = owner => Product.create({
    id: randomUUID(), name: 'Last kit', grade: 'HG', skill: 'Beginner', price: 500, stock: 1, status: 'Low Stock',
    image: 'images/product-placeholder.svg', storeId: String(owner._id)
  });
  const balance = async user => (await LoyaltyWallet.findOne({ storeId, buyerId: String(user._id) })).balance;
  const listing = async (id, user = seller) => {
    const response = await api(user, user.role === 'buyer' ? '/rewards' : settings);
    assert.equal(response.status, 200);
    return response.data.rewards.find(row => row.id === id);
  };
  const create = async (title, options = {}) => {
    const response = await api(seller, settings, 'POST', { ...draft, title, ...options });
    assert.equal(response.status, 201, response.data.message);
    return response.data.rewards.find(row => row.title === title);
  };
  const edit = (row, changes, owner = seller) => api(owner, settings + '/' + row.id, 'PATCH', { version: row.version, ...changes });
  const archive = (row, owner = seller) => api(owner, settings + '/' + row.id, 'DELETE', { version: row.version });
  const redeem = (row, user = buyer, requestId = randomUUID()) => api(user, '/redemptions', 'POST', {
    storeId, rewardId: row.id, revision: row.revision, requestId
  });
  const { rewardToken } = require('../utils/rewardToken');
  const checkPickup = (user, body) => api(user, '/store/redemptions/verify', 'POST', body);

  await t.test('sellers can only list, link and edit their own inventory', async () => {
    const mine = await kit(seller);
    const theirs = await kit(other);
    assert.equal((await api(buyer, settings, 'POST', draft)).status, 403);
    for (const invalid of [
      { title: '  ' }, { description: 'x'.repeat(501) }, { cost: 0 }, { cost: 10.5 }, { stock: -1 },
      { stock: 1.5 }, { enabled: 'true' }, { storeId: String(other._id) }, { stock: 2, productId: String(mine._id) }
    ]) assert.equal((await api(seller, settings, 'POST', { ...draft, ...invalid })).status, 400, JSON.stringify(invalid));
    assert.equal((await api(seller, settings, 'POST', { ...draft, productId: String(theirs._id) })).status, 404);
    const catalog = (await api(seller, settings)).data;
    assert.deepEqual(catalog.products.map(item => item.id), [String(mine._id)]);
    const reward = await create('Private draft', { enabled: false });
    assert.equal(await listing(reward.id, buyer), undefined);
    assert.equal(await listing(reward.id, other), undefined);
    assert.equal((await edit(reward, { cost: 1 }, other)).status, 404);
    assert.equal((await archive(reward, other)).status, 404);
    assert.equal((await edit(reward, { productId: String(theirs._id) })).status, 404);
    assert.deepEqual(await listing(reward.id), reward);
  });

  await t.test('paused and repriced offers require a fresh buyer confirmation, unlimited offers stay available', async () => {
    const reward = await create('Unlimited workshop');
    const original = await listing(reward.id, buyer);
    const before = await balance(buyer);
    assert.equal((await edit(reward, { enabled: false })).status, 200);
    assert.equal(await listing(reward.id, buyer), undefined);
    assert.equal((await redeem(original)).status, 404);
    const paused = await listing(reward.id);
    assert.equal((await edit(paused, { enabled: true, cost: 75 })).status, 200);
    assert.equal((await redeem(original)).status, 409);
    assert.equal(await balance(buyer), before);
    const current = await listing(reward.id, buyer);
    assert.equal(current.cost, 75);
    assert.equal((await redeem(current)).status, 201);
    assert.equal((await redeem(current)).status, 201);
    assert.equal(await balance(buyer), before - 150);
    const saved = await listing(reward.id);
    assert.equal(saved.stock, null);
    assert.equal(saved.redeemed, 2);
    assert.equal(saved.revision, current.revision);
  });

  await t.test('only one buyer gets the last unit and retries after archival keep the issued code', async () => {
    const reward = await create('Limited voucher', { stock: 1 });
    assert.equal((await redeem(reward, broke)).status, 409);
    assert.equal((await listing(reward.id)).stock, 1);
    const buyers = [buyer, second];
    const before = await Promise.all(buyers.map(balance));
    const keys = buyers.map(() => randomUUID());
    const attempts = await Promise.all(buyers.map((user, i) => redeem(reward, user, keys[i])));
    assert.deepEqual(attempts.map(result => result.status).sort(), [201, 409]);
    const winner = attempts.findIndex(result => result.status === 201);
    const soldOut = await listing(reward.id);
    assert.equal(soldOut.stock, 0);
    assert.equal(soldOut.redeemed, 1);
    assert.equal((await listing(reward.id, buyer)).stock, 0);
    assert.equal((await edit(reward, { stock: 100 })).status, 409);
    assert.equal((await edit(soldOut, { stock: 3 })).status, 200);
    const restocked = await listing(reward.id);
    assert.equal(restocked.stock, 3);
    assert.equal((await archive(restocked)).status, 200);
    assert.equal(await listing(reward.id, buyer), undefined);
    assert.equal((await redeem(restocked)).status, 404);
    const replay = await redeem(reward, buyers[winner], keys[winner]);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.redemption.code, attempts[winner].data.redemption.code);
    const code = replay.data.redemption.code;
    const verify = (user, confirm = false) => api(user, '/store/redemptions/verify', 'POST', { code, confirm });
    assert.equal((await verify(buyer)).status, 403);
    assert.equal((await verify(other, true)).status, 404);
    const preview = await verify(seller);
    assert.equal(preview.data.redemption.status, 'Ready for pickup');
    assert.equal(preview.data.redemption.title, 'Limited voucher');
    assert.equal(preview.data.redemption.buyerId, undefined);
    const results = await Promise.all([verify(seller, true), verify(seller, true)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal((await verify(seller)).data.redemption.status, 'Collected');
    assert.equal((await redeem(reward, buyers[winner], keys[winner])).data.redemption.status, 'Collected');
    assert.equal((await StoreReward.findOne({ storeId, id: reward.id })).stock, 3);
    assert.equal(await RewardRedemption.countDocuments({ rewardId: reward.id }), 1);
    assert.deepEqual(await Promise.all(buyers.map(balance)), before.map((value, i) => i === winner ? value - reward.cost : value));
  });

  await t.test('a linked reward deducts product stock exactly once, only when payment succeeds', async () => {
    const item = await kit(seller);
    const reward = await create('Free kit', { productId: String(item._id) });
    assert.equal(reward.stock, 1);
    assert.equal((await redeem(reward, broke)).status, 409);
    assert.equal((await Product.findById(item._id)).stock, 1);
    const requestId = randomUUID();
    const attempts = await Promise.all([1, 2].map(() => redeem(reward, buyer, requestId)));
    assert.deepEqual(attempts.map(result => result.status).sort(), [200, 201]);
    assert.equal(attempts[0].data.redemption.id, attempts[1].data.redemption.id);
    const saved = await Product.findById(item._id);
    assert.equal(saved.stock, 0);
    assert.equal(saved.status, 'Out of Stock');
    assert.equal(saved.__v, item.__v + 1);
    assert.equal((await listing(reward.id)).redeemed, 1);
    assert.equal((await listing(reward.id, buyer)).stock, 0);
  });

  await t.test('a reservation and a linked reward compete for the same final catalog unit', async () => {
    const item = await kit(seller);
    const reward = await create('Shared catalog kit', { productId: String(item._id) });
    const before = await balance(second);
    const [reservation, redemption] = await Promise.all([
      api(buyer, '/reservations', 'POST', { productId: item.id, quantity: 1, requestId: randomUUID() }),
      redeem(reward, second)
    ]);
    assert.deepEqual([reservation.status, redemption.status].sort(), [201, 409]);
    const redeemed = redemption.status === 201 ? 1 : 0;
    assert.equal((await Product.findById(item._id)).stock, 0);
    assert.equal(await Reservation.countDocuments({ productObjectId: item._id }), 1 - redeemed);
    assert.equal(await RewardRedemption.countDocuments({ rewardId: reward.id }), redeemed);
    assert.equal(await balance(second), before - redeemed * reward.cost);
    assert.equal((await listing(reward.id, buyer)).stock, 0);
  });

  await t.test('only the buying account can show a reward QR and only its store can preview it', async () => {
    const reward = await create('QR pickup', { stock: 2 });
    const before = await balance(buyer);
    const purchase = await redeem(reward);
    assert.equal(purchase.status, 201);
    const { id, code } = purchase.data.redemption;
    const path = `/redemptions/${id}`;
    for (const suffix of ['/qr', '/status']) {
      assert.equal((await api(second, path + suffix)).status, 404);
      assert.equal((await api(seller, path + suffix)).status, 403);
    }
    const qr = await api(buyer, path + '/qr');
    assert.equal(qr.status, 200);
    assert.match(qr.data.image, /^data:image\/svg\+xml;base64,/);
    assert.match(Buffer.from(qr.data.image.split(',')[1], 'base64').toString(), /<svg\b/);
    assert.equal(qr.data.code, undefined);
    const expires = Date.parse(qr.data.expiresAt);
    assert.ok(expires > Date.parse(qr.data.serverTime));
    const token = rewardToken(id, expires);
    assert.equal((await checkPickup(buyer, { token })).status, 403);
    assert.equal((await checkPickup(other, { token })).status, 404);
    assert.equal((await checkPickup(other, { token, confirm: true })).status, 404);
    const preview = await checkPickup(seller, { token });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.redemption.status, 'Ready for pickup');
    assert.equal(preview.data.redemption.title, reward.title);
    assert.equal(preview.data.redemption.code, undefined);
    assert.equal(preview.data.redemption.buyerId, undefined);
    const ready = await api(buyer, path + '/status');
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'Ready for pickup');
    assert.equal(ready.data.code, undefined);
    const collected = await checkPickup(seller, { token, confirm: true });
    assert.equal(collected.status, 200);
    assert.equal(collected.data.redemption.status, 'Collected');
    assert.equal(collected.data.redemption.fulfillmentMethod, 'qr');
    const saved = await RewardRedemption.findOne({ id }).lean();
    assert.equal(saved.collectedBy, storeId);
    assert.equal(saved.fulfillmentMethod, 'qr');
    assert.ok(saved.collectedAt instanceof Date);
    const status = await api(buyer, path + '/status');
    assert.equal(status.data.status, 'Collected');
    assert.equal(status.data.collectedAt, saved.collectedAt.toISOString());
    assert.equal(status.data.fulfillmentMethod, 'qr');
    assert.equal(status.data.code, undefined);
    assert.equal((await api(buyer, path + '/qr')).status, 409);
    const repeat = await checkPickup(seller, { token });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.redemption.status, 'Collected');
    assert.equal((await checkPickup(seller, { token, confirm: true })).status, 409);
    assert.equal((await checkPickup(seller, { code, confirm: true })).status, 409);
    assert.equal(await balance(buyer), before - reward.cost);
    assert.equal((await listing(reward.id)).stock, 1);
  });

  await t.test('invalid, unrelated and expired QR codes cannot confirm pickup', async () => {
    const reward = await create('Fresh QR required', { stock: 2 });
    const { id, code } = (await redeem(reward, second)).data.redemption;
    const valid = rewardToken(id, Date.now() + 300000);
    const tampered = valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A');
    const receipt = require('../utils/receiptToken').receiptToken('r'.repeat(43));
    for (const input of [{ token: 'bad' }, { token: tampered }, { token: receipt }, { token: valid, code }]) {
      assert.equal((await checkPickup(seller, { ...input, confirm: true })).status, 400);
    }
    const expired = rewardToken(id, Date.now() - 1000);
    assert.equal((await checkPickup(seller, { token: expired })).status, 410);
    assert.equal((await checkPickup(seller, { token: expired, confirm: true })).status, 410);
    const untouched = await RewardRedemption.findOne({ id }).lean();
    assert.equal(untouched.status, 'Ready for pickup');
    assert.equal(untouched.collectedAt, undefined);
    assert.equal((await checkPickup(seller, { token: valid, confirm: true })).status, 200);
  });

  await t.test('simultaneous QR and manual confirmations share one fulfillment record', async () => {
    const reward = await create('Pickup race', { stock: 3 });
    const before = await balance(second);
    const { id, code } = (await redeem(reward, second)).data.redemption;
    const token = rewardToken(id, Date.now() + 300000);
    const [qr, manual] = await Promise.all([
      checkPickup(seller, { token, confirm: true }),
      checkPickup(seller, { code, confirm: true })
    ]);
    assert.deepEqual([qr.status, manual.status].sort(), [200, 409]);
    const saved = await RewardRedemption.findOne({ id }).lean();
    assert.equal(saved.status, 'Collected');
    assert.equal(saved.fulfillmentMethod, qr.status === 200 ? 'qr' : 'manual');
    assert.equal(saved.collectedBy, storeId);
    assert.equal(await balance(second), before - reward.cost);
    const inventory = await listing(reward.id);
    assert.equal(inventory.stock, 2);
    assert.equal(inventory.redeemed, 1);
  });

  await t.test('editing a starter reward leaves the same template at other stores untouched', async () => {
    const template = await listing('reward-panel');
    const otherTemplate = await listing(template.id, other);
    assert.equal(template.revision, 0);
    assert.equal((await edit(template, { enabled: true, cost: 100, stock: 2 })).status, 200);
    assert.equal((await edit(template, { stock: 9 })).status, 409);
    const visible = await listing(template.id, buyer);
    assert.equal(visible.storeId, storeId);
    assert.equal(visible.cost, 100);
    assert.equal(visible.stock, 2);
    assert.ok(visible.revision > template.revision);
    assert.deepEqual(await listing(template.id, other), otherTemplate);
  });
  await t.test('a repeated upgrade imports only previous opt-ins and preserves edited terms', async () => {
    const { importEnabledTemplates } = require('../utils/storeRewards');
    await User.updateOne({ _id: seller._id }, { $set: { rewardIds: ['reward-panel', 'reward-tools'] } });
    await importEnabledTemplates();
    const saved = await listing('reward-panel');
    assert.equal(saved.cost, 100);
    assert.equal(saved.stock, 2);
    const imported = await listing('reward-tools');
    assert.equal(imported.enabled, true);
    assert.equal(imported.stock, null);
    assert.equal(imported.cost, 650);
    assert.equal((await listing('reward-workshop')).enabled, false);
    assert.equal((await edit(imported, { enabled: false })).status, 200);
    await importEnabledTemplates();
    assert.equal((await listing('reward-tools')).enabled, false);
    assert.equal(await StoreReward.countDocuments({ storeId, id: 'reward-tools' }), 1);
  });
});

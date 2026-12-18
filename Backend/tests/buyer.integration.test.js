const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { randomUUID, randomBytes } = require('node:crypto');
const User = require('../models/User');
const Product = require('../models/Product');
const BuyerReceipt = require('../models/BuyerReceipt');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const PointClaim = require('../models/PointClaim');
const { receiptToken } = require('../utils/receiptToken');

test('buyer commerce requires authentication', async (t) => {
  const emailModule = require.resolve('../utils/sendEmail');
  require.cache[emailModule] = { id: emailModule, filename: emailModule, loaded: true, exports: async () => {} };
  const server = require('../app').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/buyer/summary`);
  assert.equal(response.status, 401);
});

test('buyer reservations and loyalty stay with their authenticated account', { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.JWT_SECRET = 'isolated-buyer-http-test-secret';
  const database = `gunpla_buyer_test_${Date.now()}_${process.pid}`;
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: database });
  await require('../models/Reservation').init();
  await BuyerReceipt.init();
  await Promise.all([LoyaltyWallet.init(), PointClaim.init()]);
  await require('../models/RewardRedemption').init();
  await require('../models/StoreReward').init();
  await Promise.all([Product.init(), require('../models/Sale').init(), User.init()]);
  const [seller, otherSeller, buyer, otherBuyer] = await Promise.all(['seller', 'seller', 'buyer', 'buyer'].map((role, index) => User.create({
    username: `Commerce ${index}`, email: `commerce-${index}@test.invalid`, password: 'fixture-hash', role,
    // Two different owners can choose the same display name.
    storeName: role === 'seller' ? 'Commerce Store' : '', isVerified: true
  })));
  const emailModule = require.resolve('../utils/sendEmail');
  require.cache[emailModule] = { id: emailModule, filename: emailModule, loaded: true, exports: async () => {} };
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const api = async (path, user, method = 'GET', body, tokenRole) => {
    const token = user && jwt.sign({ id: String(user._id), role: tokenRole || user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(`${base}${path}`, { method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const product = await Product.create({ id: 'COMMERCE-HG', name: 'HG Commerce Kit', grade: 'HG', skill: 'Beginner', price: 4000, stock: 3,
    status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: String(seller._id) });
  const reserve = (extra = {}) => ({ requestId: randomUUID(), productId: product.id, quantity: 1, ...extra });
  const storeId = String(seller._id);
  const otherStoreId = String(otherSeller._id);
  const setRewards = (owner, rewardIds) => api('/buyer/store/rewards', owner, 'PUT', { rewardIds });
  const redeem = (ownerId, extra = {}) => api('/buyer/redemptions', buyer, 'POST', {
    rewardId: 'reward-panel', storeId: ownerId, requestId: randomUUID(), ...extra
  });

  await t.test('a buyer holds inventory once and sees only their own reservations', async () => {
    const request = reserve();
    const created = await api('/buyer/reservations', buyer, 'POST', request);
    assert.equal(created.status, 201);
    assert.equal(created.data.amount, 4000);
    assert.equal(created.data.status, 'Reserved');
    const repeated = await api('/buyer/reservations', buyer, 'POST', request);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.id, created.data.id);
    assert.equal((await api('/products/stock')).data.products[0].stock, 2);
    const mine = (await api('/buyer/summary', buyer)).data;
    assert.equal(mine.reservations.length, 1);
    assert.equal(mine.receipts.length, 0);
    assert.equal(mine.balance, 0);
    assert.deepEqual(mine.wallets, []);
    assert.deepEqual((await api('/buyer/reservations/pending', buyer)).data.ids, [created.data.id]);
    assert.deepEqual((await api('/buyer/reservations/pending', otherBuyer)).data.ids, []);
    assert.equal((await api('/buyer/reservations/pending', seller)).status, 403);
    assert.equal((await api(`/buyer/receipts/${created.data.id}/qr`, buyer)).status, 404);
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token: created.data.id })).status, 400);
    assert.equal((await api('/buyer/summary', otherBuyer)).data.reservations.length, 0);
    assert.equal((await api('/buyer/reservations', buyer, 'POST', { ...request, quantity: 2 })).status, 409);
    assert.equal((await api('/buyer/reservations', buyer, 'POST', reserve({ amount: 1 }))).status, 400);
    assert.equal((await api('/buyer/summary', seller)).status, 403);
    assert.equal((await api('/buyer/store/reservations', buyer, 'GET', null, 'seller')).status, 403);
    assert.equal((await api('/buyer/store/reservations', otherSeller)).data.reservations.length, 0);
  });
  await t.test('competing buyers cannot reserve the same remaining stock and cancellation restores it once', async () => {
    const attempts = await Promise.all([api('/buyer/reservations', buyer, 'POST', reserve({ quantity: 2 })), api('/buyer/reservations', otherBuyer, 'POST', reserve({ quantity: 2 }))]);
    assert.equal(attempts.filter((response) => response.status === 201).length, 1);
    assert.equal(attempts.filter((response) => response.status === 409).length, 1);
    assert.equal((await api('/products/stock')).data.products[0].stock, 0);
    const reservation = attempts.find((response) => response.status === 201).data;
    const owner = reservation.buyerId === String(buyer._id) ? buyer : otherBuyer;
    const outsider = owner === buyer ? otherBuyer : buyer;
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, outsider, 'PATCH', { status: 'Cancelled' })).status, 404);
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, otherSeller, 'PATCH', { status: 'Cancelled' })).status, 404);
    const retries = await Promise.all([1, 2].map(() => api(`/buyer/reservations/${reservation.id}`, owner, 'PATCH', { status: 'Cancelled' })));
    assert.ok(retries.every((response) => response.status === 200));
    assert.equal((await api('/products/stock')).data.products[0].stock, 2);
    const original = (await api('/buyer/summary', buyer)).data.reservations.find((row) => row.status === 'Reserved');
    assert.equal((await api(`/buyer/reservations/${original.id}`, seller, 'PATCH', { status: 'Cancelled' })).status, 200);
    assert.equal((await api('/products/stock')).data.products[0].stock, 3);
  });
  await t.test('only the owning store can complete pickup and concurrent confirmations credit points once', async () => {
    const reservation = (await api('/buyer/reservations', buyer, 'POST', reserve())).data;
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, buyer, 'PATCH', { status: 'Completed' })).status, 403);
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, otherSeller, 'PATCH', { status: 'Completed' })).status, 404);
    assert.equal((await api('/buyer/summary', buyer)).data.balance, 0);
    assert.equal(await PointClaim.countDocuments(), 0);
    const retries = await Promise.all([1, 2].map(() => api(`/buyer/reservations/${reservation.id}`, seller, 'PATCH', { status: 'Completed' })));
    assert.ok(retries.every((response) => response.status === 200));
    assert.equal((await api('/products/stock')).data.products[0].stock, 2);
    const sales = (await api('/sales', seller)).data.sales;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].amount, 4000);
    assert.equal(sales[0].lineItems[0].quantity, 1);
    const summary = (await api('/buyer/summary', buyer)).data;
    assert.equal(summary.receipts.length, 1);
    assert.equal(summary.balance, 400);
    assert.equal(summary.transactions.length, 1);
    const completedReceipt = summary.receipts[0];
    assert.equal(summary.transactions[0].receiptId, completedReceipt.id);
    assert.equal(summary.transactions[0].storeId, storeId);
    assert.equal(summary.transactions[0].points, 400);
    assert.equal(summary.wallets.length, 1);
    assert.equal(summary.wallets[0].storeId, storeId);
    assert.equal(summary.wallets[0].balance, 400);
    assert.equal((await LoyaltyWallet.findOne({ buyerId: String(buyer._id), storeId })).lifetimeEarned, 400);
    assert.deepEqual((await api('/buyer/reservations/pending', buyer)).data.ids, []);
    assert.equal(completedReceipt.amount, 4000);
    assert.equal(completedReceipt.points, 400);
    assert.equal(completedReceipt.claimed, true);
    assert.equal(completedReceipt.claimedAt, retries[0].data.completedAt);
    assert.equal(completedReceipt.qrToken, undefined);
    assert.equal(completedReceipt.qrNonce, undefined);
    assert.equal((await api('/buyer/summary', otherBuyer)).data.receipts.length, 0);
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, buyer, 'PATCH', { status: 'Cancelled' })).status, 409);
    const cancelled = summary.reservations.find((row) => row.status === 'Cancelled');
    assert.equal((await api(`/buyer/reservations/${cancelled.id}`, seller, 'PATCH', { status: 'Completed' })).status, 409);
    assert.equal((await api(`/buyer/receipts/${completedReceipt.id}/qr`, buyer)).status, 409);
    const receipt = await BuyerReceipt.findOne({ id: completedReceipt.id }).select('+qrNonce');
    const repeated = await api('/buyer/claims', buyer, 'POST', { token: receiptToken(receipt.qrNonce) });
    assert.equal(repeated.data.alreadyClaimed, true);
    assert.equal(repeated.data.balance, 400);
  });
  await t.test('an unclaimed receipt from before automatic earning can still be scanned exactly once', async () => {
    const buyer = await User.create({ username: 'Legacy buyer', email: 'legacy@test.invalid', password: 'fixture-hash', role: 'buyer', isVerified: true });
    const completedReceipt = await BuyerReceipt.create({
      id: 'RCP-legacy', reservationId: 'RSV-legacy', saleId: 'GH-legacy', buyerId: String(buyer._id),
      storeId: String(seller._id), store: seller.storeName, date: '2026-01-01', amount: 4000, points: 400,
      items: 'Legacy pickup', qrNonce: randomBytes(32).toString('base64url')
    });
    const qrResponse = await fetch(`${base}/buyer/receipts/${completedReceipt.id}/qr`, { headers: { Authorization: `Bearer ${jwt.sign({ id: String(buyer._id), role: 'buyer' }, process.env.JWT_SECRET)}` } });
    assert.equal(qrResponse.status, 200);
    assert.match(qrResponse.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(qrResponse.headers.get('cache-control'), /no-store/);
    assert.match(await qrResponse.text(), /<svg/);
    assert.equal((await api(`/buyer/receipts/${completedReceipt.id}/qr`, otherBuyer)).status, 404);
    const token = receiptToken(completedReceipt.qrNonce);
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token: completedReceipt.id })).status, 400);
    assert.equal((await api('/buyer/claims', otherBuyer, 'POST', { token })).status, 404);
    const forged = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token: forged })).status, 400);
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token, points: 10000 })).status, 400);
    const scans = await Promise.all([1, 2, 3].map(() => api('/buyer/claims', buyer, 'POST', { token })));
    assert.ok(scans.every((response) => [200, 201].includes(response.status)));
    assert.equal(scans.filter((response) => response.status === 201 && response.data.alreadyClaimed === false).length, 1);
    assert.equal(scans.filter((response) => response.status === 200 && response.data.alreadyClaimed === true).length, 2);
    assert.equal(scans[0].data.balance, 400);
    assert.equal(scans[0].data.transaction.storeId, storeId);
    assert.equal(scans[0].data.transaction.points, 400);
    assert.equal(scans[0].data.transaction.id, scans[1].data.transaction.id);
    const mine = (await api('/buyer/summary', buyer)).data;
    assert.equal(mine.balance, 400);
    assert.equal(mine.transactions.length, 1);
    assert.equal(mine.receipts[0].claimed, true);
    assert.equal(mine.receipts[0].qrToken, undefined);
    assert.equal((await api(`/buyer/receipts/${completedReceipt.id}/qr`, buyer)).status, 409);
    const other = (await api('/buyer/summary', otherBuyer)).data;
    assert.equal(other.balance, 0);
    assert.equal(other.transactions.length, 0);
  });
  await t.test('only verified owners can opt their own store into catalog rewards', async () => {
    const initial = await api('/buyer/store/rewards', seller);
    assert.equal(initial.status, 200);
    assert.ok(initial.data.rewards.length > 0);
    assert.ok(initial.data.rewards.every(row => row.enabled === false));
    assert.deepEqual((await api('/buyer/rewards', buyer)).data.rewards, []);
    assert.equal((await api('/buyer/store/rewards', buyer, 'GET', null, 'seller')).status, 403);
    assert.equal((await setRewards(buyer, ['reward-panel'])).status, 403);
    assert.equal((await setRewards(seller, ['unknown'])).status, 400);
    assert.equal((await api('/buyer/store/rewards', seller, 'PUT', { storeId: otherStoreId, rewardIds: ['reward-panel'] })).status, 400);
    const enabled = await setRewards(seller, ['reward-panel', 'reward-voucher']);
    assert.equal(enabled.status, 200);
    assert.deepEqual(enabled.data.rewards.filter(row => row.enabled).map(row => row.id).sort(), ['reward-panel', 'reward-voucher']);
    assert.ok((await api('/buyer/store/rewards', otherSeller)).data.rewards.every(row => !row.enabled));
    const catalog = await api('/buyer/rewards', buyer);
    assert.equal(catalog.status, 200);
    assert.equal(catalog.data.rewards.length, 2);
    assert.ok(catalog.data.rewards.every(row => row.storeId === storeId && row.store === seller.storeName));
    assert.equal(catalog.data.rewards.find((reward) => reward.id === 'reward-voucher').cost, 500);
    assert.equal((await redeem(otherStoreId)).status, 404);
    assert.equal((await redeem(storeId, { rewardId: 'reward-tools' })).status, 404);
  });
  await t.test('reward prices come from the server and competing redemptions cannot overdraw a store wallet', async () => {
    assert.equal((await api('/buyer/redemptions', otherBuyer, 'POST', { storeId, rewardId: 'reward-panel', requestId: randomUUID() })).status, 409);
    assert.equal((await redeem(undefined)).status, 400);
    assert.equal((await redeem('invalid-store')).status, 400);
    assert.equal((await redeem(String(new mongoose.Types.ObjectId()))).status, 404);
    assert.equal((await redeem(storeId, { cost: 0 })).status, 400);
    assert.equal((await redeem(storeId, { rewardId: 'unknown-reward' })).status, 404);
    const requests = [1, 2].map(() => ({ storeId, rewardId: 'reward-panel', requestId: randomUUID() }));
    const results = await Promise.all(requests.map((request) => api('/buyer/redemptions', buyer, 'POST', request)));
    assert.equal(results.filter((response) => response.status === 201).length, 1);
    assert.equal(results.filter((response) => response.status === 409).length, 1);
    const winner = results.findIndex((response) => response.status === 201);
    assert.equal(results[winner].data.balance, 50);
    assert.equal(results[winner].data.redemption.storeId, storeId);
    const repeated = await api('/buyer/redemptions', buyer, 'POST', requests[winner]);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.redemption.id, results[winner].data.redemption.id);
    assert.equal(repeated.data.redemption.code, results[winner].data.redemption.code);
    assert.equal((await api('/buyer/redemptions', buyer, 'POST', { ...requests[winner], rewardId: 'reward-voucher' })).status, 409);
    const mine = (await api('/buyer/summary', buyer)).data;
    assert.equal(mine.balance, 50);
    assert.equal(mine.wallets[0].lifetimeSpent, 350);
    assert.equal(mine.redemptions.length, 1);
    assert.equal(mine.redemptions[0].storeId, storeId);
    assert.equal(mine.redemptions[0].cost, 350);
    const other = (await api('/buyer/summary', otherBuyer)).data;
    assert.equal(other.balance, 0);
    assert.deepEqual(other.wallets, []);
    assert.equal(other.redemptions.length, 0);
  });
  await t.test('pickup receipts preserve the reserved cent price when the seller later changes the catalog price', async () => {
    assert.equal((await api(`/products/${product.id}`, seller, 'PUT', { price: 19.99, stock: 3 })).status, 200);
    const reservation = await api('/buyer/reservations', buyer, 'POST', reserve({ quantity: 3 }));
    assert.equal(reservation.status, 201);
    assert.equal(reservation.data.amount, 59.97);
    assert.equal((await api(`/products/${product.id}`, seller, 'PUT', { price: 999 })).status, 200);
    assert.equal((await api(`/buyer/reservations/${reservation.data.id}`, seller, 'PATCH', { status: 'Completed' })).status, 200);
    const summary = (await api('/buyer/summary', buyer)).data;
    const receipt = summary.receipts.find((row) => row.reservationId === reservation.data.id);
    assert.equal(receipt.amount, 59.97);
    assert.equal(receipt.points, 5);
    assert.equal(summary.balance, 55);
    assert.equal(summary.transactions.length, 2);
    assert.equal((await api('/products/stock')).data.products[0].stock, 0);
  });
  await t.test('a failed wallet credit rolls back the sale and receipt so pickup can be retried', async () => {
    const item = await Product.create({ id: 'ROLLBACK-KIT', name: 'Rollback kit', grade: 'HG', skill: 'Beginner',
      price: 100, stock: 1, status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: String(seller._id) });
    const reservation = (await api('/buyer/reservations', otherBuyer, 'POST', reserve({ productId: item.id }))).data;
    const complete = () => api(`/buyer/reservations/${reservation.id}`, seller, 'PATCH', { status: 'Completed' });
    const walletUpdate = LoyaltyWallet.findOneAndUpdate;
    try {
      LoyaltyWallet.findOneAndUpdate = () => { throw Object.assign(new Error('Wallet unavailable'), { status: 503 }); };
      assert.equal((await complete()).status, 503);
    } finally {
      LoyaltyWallet.findOneAndUpdate = walletUpdate;
    }
    const summary = (await api('/buyer/summary', otherBuyer)).data;
    assert.equal(summary.reservations.find(row => row.id === reservation.id).status, 'Reserved');
    assert.equal(summary.balance, 0);
    assert.equal(summary.transactions.length, 0);
    assert.equal(summary.receipts.length, 0);
    assert.equal(await require('../models/Sale').countDocuments({ requestId: `reservation-${reservation.id}` }), 0);
    assert.equal((await complete()).status, 200);
    assert.equal((await api('/buyer/summary', otherBuyer)).data.balance, 10);
  });
  await t.test('pickups below ₱10 issue a receipt without a zero-point wallet entry', async () => {
    const item = await Product.create({ id: 'SMALL-KIT', name: 'Small kit', grade: 'HG', skill: 'Beginner',
      price: 9.99, stock: 1, status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: String(seller._id) });
    const reservation = (await api('/buyer/reservations', buyer, 'POST', reserve({ productId: item.id }))).data;
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, seller, 'PATCH', { status: 'Completed' })).status, 200);
    const summary = (await api('/buyer/summary', buyer)).data;
    assert.equal(summary.balance, 55);
    assert.equal(summary.transactions.length, 2);
    assert.equal(summary.receipts[0].points, 0);
    assert.equal(summary.receipts[0].claimed, true);
  });
  await t.test('same-name stores cannot pool balances, redirect older QR points, or reuse each other’s redemption requests', async () => {
    assert.equal((await setRewards(otherSeller, ['reward-panel'])).status, 200);
    const panels = (await api('/buyer/rewards', buyer)).data.rewards.filter(row => row.id === 'reward-panel');
    assert.deepEqual(panels.map(row => row.storeId).sort(), [storeId, otherStoreId].sort());
    const item = await Product.create({ id: 'SECOND-STORE', name: 'Second store kit', grade: 'HG', skill: 'Beginner',
      price: 3000, stock: 1, status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: otherStoreId });
    const reservation = (await api('/buyer/reservations', buyer, 'POST', reserve({ productId: item.id }))).data;
    assert.equal((await api(`/buyer/reservations/${reservation.id}`, otherSeller, 'PATCH', { status: 'Completed' })).status, 200);
    const before = (await api('/buyer/summary', buyer)).data;
    assert.equal(before.balance, 355);
    assert.equal(before.wallets.length, 2);
    assert.equal(before.wallets.find(row => row.storeId === storeId).balance, 55);
    assert.equal(before.wallets.find(row => row.storeId === otherStoreId).balance, 300);
    // The total exceeds the price, but neither seller owes this buyer 350 points.
    assert.equal((await redeem(storeId)).status, 409);
    assert.equal((await redeem(otherStoreId)).status, 409);

    const receipt = await BuyerReceipt.create({
      id: 'RCP-second', reservationId: 'RSV-second', saleId: 'GH-second', buyerId: String(buyer._id),
      storeId: otherStoreId, store: otherSeller.storeName, date: '2026-01-01', amount: 700, points: 70,
      items: 'Older purchase', qrNonce: randomBytes(32).toString('base64url')
    });
    const token = receiptToken(receipt.qrNonce);
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token, storeId })).status, 400);
    const claimed = await api('/buyer/claims', buyer, 'POST', { token });
    assert.equal(claimed.status, 201);
    assert.equal(claimed.data.transaction.storeId, otherStoreId);
    assert.equal(claimed.data.balance, 370);
    const requestId = randomUUID();
    const purchase = await redeem(otherStoreId, { requestId });
    assert.equal(purchase.status, 201);
    assert.equal(purchase.data.redemption.storeId, otherStoreId);
    assert.equal(purchase.data.balance, 20);
    assert.equal((await redeem(storeId, { requestId })).status, 409);
    assert.equal((await setRewards(otherSeller, [])).status, 200);
    assert.equal((await redeem(otherStoreId)).status, 404);
    const replay = await redeem(otherStoreId, { requestId });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.redemption.code, purchase.data.redemption.code);
    assert.equal(replay.data.balance, 20);
    assert.equal((await api('/buyer/claims', buyer, 'POST', { token })).data.balance, 20);
    const after = (await api('/buyer/summary', buyer)).data;
    assert.equal(after.balance, 75);
    assert.equal(after.redemptions.length, 2);
    assert.deepEqual(after.wallets.find(row => row.storeId === storeId), before.wallets.find(row => row.storeId === storeId));
    const second = after.wallets.find(row => row.storeId === otherStoreId);
    assert.equal(second.balance, 20);
    assert.equal(second.lifetimeEarned, 370);
    assert.equal(second.lifetimeSpent, 350);
  });
  await t.test('an unverified store cannot hold buyer inventory for a pickup it cannot complete', async () => {
    const unverified = await User.create({ username: 'Pending Store', email: 'pending-store@test.invalid', password: 'fixture-hash', role: 'seller', storeName: 'Pending Store', isVerified: false });
    assert.equal((await setRewards(unverified, ['reward-panel'])).status, 403);
    const pendingKit = await Product.create({ id: 'PENDING-HG', name: 'HG Pending Kit', grade: 'HG', skill: 'Beginner', price: 100, stock: 1,
      status: 'Low Stock', image: 'images/product-placeholder.svg', storeId: String(unverified._id) });
    assert.equal((await api('/buyer/reservations', buyer, 'POST', reserve({ productId: pendingKit.id }))).status, 409);
    assert.equal((await Product.findById(pendingKit._id)).stock, 1);
    assert.ok(!(await api('/products/stock')).data.products.some(row => row.id === pendingKit.id));
    assert.ok(!(await api('/products')).data.some(row => row.id === pendingKit.id));
    assert.ok(!(await api('/buyer/summary', buyer)).data.reservations.some((row) => row.productId === pendingKit.id));
  });
});

const router = require('express').Router();
const mongoose = require('mongoose');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const qrcode = require('qrcode-generator');
const auth = require('../middleware/auth');
const User = require('../models/User');
const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const BuyerReceipt = require('../models/BuyerReceipt');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const PointClaim = require('../models/PointClaim');
const RewardRedemption = require('../models/RewardRedemption');
const Sale = require('../models/Sale');
const { inventoryStatus } = require('../utils/productValidation');
const deductStock = require('../utils/deductStock');
const { today } = require('../utils/saleValidation');
const { receiptToken, receiptNonce } = require('../utils/receiptToken');
const { lifetimeMs, rewardToken, rewardIdFromToken } = require('../utils/rewardToken');
const storeRewards = require('../utils/storeRewards');
const { addPoints, pendingWallet, migrateWallet } = require('../utils/storeWallets');

const fail = (status, message) => Object.assign(new Error(message), { status });
const route = (handler) => async (req, res, next) => {
  try { await handler(req, res, next); }
  catch (error) {
    if (error.code === 20 || /Transaction numbers are only allowed/.test(error.message)) return res.status(503).json({ message: 'Reservations and points require MongoDB Atlas or a local replica set.' });
    if (error.status && error.status >= 400 && error.status < 600) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};
const fields = (body, allowed) => {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key))) throw fail(400, 'Unsupported request details.');
};
const requestId = (value) => {
  if (typeof value !== 'string' || !/^[\w-]{16,100}$/.test(value)) throw fail(400, 'A valid request ID is required.');
  return value;
};
const publicReservation = (row) => ({
  id: row.id, buyerId: row.buyerId, customer: row.customer, productId: row.productId,
  name: row.name, image: row.image, grade: row.grade, storeId: row.storeId, store: row.store,
  quantity: row.quantity, unitPrice: row.unitPrice, amount: row.amount, status: row.status,
  createdAt: row.createdAt, completedAt: row.completedAt, cancelledAt: row.cancelledAt
});
const publicReceipt = (row) => ({
  id: row.id, reservationId: row.reservationId, storeId: row.storeId, store: row.store,
  date: row.date, amount: row.amount, points: row.points, items: row.items, status: 'Completed',
  claimed: Boolean(row.claimedAt), claimedAt: row.claimedAt
});
const publicClaim = (row) => ({ id: row.id, receiptId: row.receiptId, points: row.points, storeId: row.storeId, store: row.store, date: row.date, type: 'earn' });
const publicRedemption = (row) => ({ id: row.id, rewardId: row.rewardId, title: row.title, description: row.description,
  cost: row.cost, storeId: row.storeId, store: row.store, status: row.status, date: row.date,
  code: row.code, collectedAt: row.collectedAt, fulfillmentMethod: row.fulfillmentMethod });
function qrSvg(payload) {
  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  return qr.createSvgTag({ cellSize: 12 });
}
const storeName = (owner) => owner.storeName || `${owner.username}'s store`;
async function transaction(work) {
  // A concurrent idempotent retry may hit a unique index before seeing the winner.
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(async () => { result = await work(session); });
      return result;
    } catch (error) {
      if (error.code !== 11000 || attempt === 2) throw error;
    } finally { await session.endSession(); }
  }
}
router.use(auth, route(async (req, res, next) => {
  if (!mongoose.isObjectIdOrHexString(req.user.id)) throw fail(401, 'Sign in again to access your account.');
  const user = await User.findById(req.user.id).select('username role storeName isVerified');
  if (!user) throw fail(401, 'Your account is no longer available. Sign in again.');
  if (!user.isVerified) throw fail(403, 'Verify your email before using reservations or points.');
  req.commerceUser = user;
  res.set('Cache-Control', 'no-store');
  next();
}));
const buyer = (req) => {
  if (req.commerceUser.role !== 'buyer') throw fail(403, 'A buyer account is required.');
  return String(req.commerceUser._id);
};
const storeOwner = (req) => {
  if (!['seller', 'admin'].includes(req.commerceUser.role)) throw fail(403, 'A store owner or admin account is required.');
  return String(req.commerceUser._id);
};

// The unique receiptId on PointClaim protects both pickup credits and older QR claims.
async function creditReceipt(receipt, date, session) {
  const { buyerId, points, storeId, store } = receipt;
  const [claim] = await PointClaim.create([{
    id: `PNT-${randomUUID()}`, buyerId, receiptId: receipt.id, points, storeId, store, date
  }], { session });
  const wallet = await addPoints(receipt, session);
  return { claim, balance: wallet.balance };
}

router.get('/summary', route(async (req, res) => {
  const buyerId = buyer(req);
  const legacyReviewBalance = await pendingWallet(buyerId)
    ? await transaction(session => migrateWallet(buyerId, session)) : null;
  const reservations = await Reservation.find({ buyerId }).sort({ createdAt: -1 }).lean();
  const [receipts, wallets, claims, redemptions] = await Promise.all([
    BuyerReceipt.find({ buyerId }).sort({ createdAt: -1 }).lean(),
    LoyaltyWallet.find({ buyerId }).select('storeId store balance lifetimeEarned lifetimeSpent -_id').sort({ balance: -1, storeId: 1 }).lean(),
    PointClaim.find({ buyerId }).sort({ createdAt: -1 }).lean(),
    RewardRedemption.find({ buyerId }).sort({ createdAt: -1 }).lean()
  ]);
  if (wallets.length) {
    const owners = await User.find({ _id: { $in: wallets.map(w => w.storeId) }, role: { $in: ['seller', 'admin'] } })
      .select('username storeName').lean();
    const names = new Map(owners.map(owner => [String(owner._id), storeName(owner)]));
    for (const wallet of wallets) wallet.store = names.get(wallet.storeId) || wallet.store;
  }
  // The sum is informational only. There is no pooled debit path.
  const balance = wallets.reduce((sum, wallet) => sum + wallet.balance, 0);
  const purchases = receipts.map(publicReceipt);
  if (legacyReviewBalance !== null) {
    const credited = new Set(claims.filter(c => c.storeId).map(c => c.receiptId));
    for (const row of purchases) {
      if (row.claimed && row.points > 0 && !credited.has(row.id)) row.needsReview = true;
    }
  }
  res.json({ accountId: buyerId, wallets, balance, legacyReviewBalance, reservations: reservations.map(publicReservation),
    receipts: purchases, transactions: claims.map(publicClaim), redemptions: redemptions.map(publicRedemption) });
}));
router.get('/reservations/pending', route(async (req, res) => {
  const pending = await Reservation.find({ buyerId: buyer(req), status: 'Reserved' }).select('id -_id').lean();
  res.json({ ids: pending.map(row => row.id) });
}));
function seller(req) {
  if (req.commerceUser.role !== 'seller') throw fail(403, 'A seller account is required.');
  return String(req.commerceUser._id);
}
router.get('/store/rewards', route(async (req, res) => {
  res.json(await storeRewards.settings(seller(req)));
}));
router.put('/store/rewards', route(async (req, res) => {
  const storeId = seller(req);
  fields(req.body, ['rewardIds']);
  await transaction(session => storeRewards.setTemplates(storeId, req.body.rewardIds, session));
  res.json(await storeRewards.settings(storeId));
}));
const rewardFields = ['title', 'description', 'cost', 'enabled', 'stock', 'productId'];
async function saveReward(req, res) {
  const storeId = seller(req);
  const archive = req.method === 'DELETE';
  const id = req.params.id;
  fields(req.body, archive ? ['version'] : id ? [...rewardFields, 'version'] : rewardFields);
  if (!archive && id && !rewardFields.some(field => Object.hasOwn(req.body, field))) throw fail(400, 'Choose a reward detail to change.');
  await transaction(session => storeRewards.save(storeId, id, req.body, archive, session));
  res.status(id ? 200 : 201).json(await storeRewards.settings(storeId));
}
router.post('/store/rewards', route(saveReward));
router.patch('/store/rewards/:id', route(saveReward));
router.delete('/store/rewards/:id', route(saveReward));
router.get('/rewards', route(async (req, res) => {
  buyer(req);
  res.json({ rewards: await storeRewards.catalog() });
}));
router.get('/redemptions/:id/status', route(async (req, res) => {
  const record = await RewardRedemption.findOne({ id: req.params.id, buyerId: buyer(req) })
    .select('status collectedAt fulfillmentMethod -_id').lean();
  if (!record) throw fail(404, 'Reward pickup not found.');
  res.json(record);
}));
router.get('/redemptions/:id/qr', route(async (req, res) => {
  const record = await RewardRedemption.findOne({ id: req.params.id, buyerId: buyer(req) })
    .select('id storeId status').lean();
  if (!record) throw fail(404, 'Reward pickup not found.');
  if (!record.storeId) throw fail(409, 'This older reward needs manual store review.');
  if (record.status !== 'Ready for pickup') throw fail(409, 'This reward was already collected.');
  const serverTime = new Date();
  const expiresAt = new Date(serverTime.getTime() + lifetimeMs);
  const svg = qrSvg(rewardToken(record.id, expiresAt.getTime()));
  res.json({ image: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), expiresAt, serverTime });
}));
router.post('/store/redemptions/verify', route(async (req, res) => {
  const storeId = seller(req);
  fields(req.body, ['code', 'token', 'confirm']);
  const { code, token, confirm = false } = req.body;
  const scanned = token !== undefined;
  if (scanned === (code !== undefined) || typeof confirm !== 'boolean') {
    throw fail(400, 'Scan one reward QR or enter one pickup code.');
  }
  if (!scanned && (typeof code !== 'string' || !/^[a-f0-9]{24}$/i.test(code.trim()))) {
    throw fail(400, 'Enter the 24-character pickup code from the buyer’s reward.');
  }
  const filter = scanned ? { storeId, id: rewardIdFromToken(token) } : { storeId, code: code.trim().toUpperCase() };
  if (confirm) {
    const collected = await RewardRedemption.findOneAndUpdate({ ...filter, status: 'Ready for pickup' },
      { $set: { status: 'Collected', collectedAt: new Date(), collectedBy: storeId, fulfillmentMethod: scanned ? 'qr' : 'manual' } },
      { returnDocument: 'after', runValidators: true }).select('-code');
    if (collected) return res.json({ redemption: publicRedemption(collected) });
  }
  const record = await RewardRedemption.findOne(filter).select('-code').lean();
  if (!record) throw fail(404, 'No reward with that code was issued by your store.');
  if (confirm) throw fail(409, 'This reward was already collected. Do not issue it again.');
  res.json({ redemption: publicRedemption(record) });
}));
router.get('/receipts/:id/qr', route(async (req, res) => {
  const buyerId = buyer(req);
  const receipt = await BuyerReceipt.findOne({ id: req.params.id, buyerId }).select('+qrNonce');
  if (!receipt) throw fail(404, 'Receipt not found.');
  if (receipt.claimedAt) throw fail(409, 'The points from this receipt have already been claimed.');
  if (!receipt.qrNonce) throw fail(409, 'No QR code is available for this receipt.');
  res.type('image/svg+xml').send(qrSvg(receiptToken(receipt.qrNonce)));
}));
router.get('/store/reservations', route(async (req, res) => {
  const storeId = storeOwner(req);
  const reservations = await Reservation.find(req.commerceUser.role === 'admin' ? {} : { storeId }).sort({ createdAt: -1 }).lean();
  res.json({ reservations: reservations.map(publicReservation) });
}));
router.post('/reservations', route(async (req, res) => {
  const buyerId = buyer(req);
  fields(req.body, ['productId', 'quantity', 'requestId']);
  const key = requestId(req.body.requestId);
  if (typeof req.body.productId !== 'string' || !req.body.productId || req.body.productId.length > 100) throw fail(400, 'Choose a catalog product.');
  if (!Number.isSafeInteger(req.body.quantity) || req.body.quantity < 1 || req.body.quantity > 100) throw fail(400, 'Choose a whole quantity from 1 to 100.');
  const fingerprint = createHash('sha256').update(JSON.stringify([req.body.productId, req.body.quantity])).digest('hex');
  const result = await transaction(async (session) => {
    const existing = await Reservation.findOne({ buyerId, requestId: key }).session(session);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw fail(409, 'This request already reserved a different quantity or product.');
      return { reservation: existing, created: false };
    }
    const identity = mongoose.isObjectIdOrHexString(req.body.productId) ? { $or: [{ _id: req.body.productId }, { id: req.body.productId }] } : { id: req.body.productId };
    let product = await Product.findOne(identity).session(session);
    if (!product) throw fail(404, 'This product is no longer available.');
    const owner = mongoose.isObjectIdOrHexString(product.storeId) && await User.findById(product.storeId).session(session);
    if (!owner?.isVerified || !['seller', 'admin'].includes(owner.role)) throw fail(409, 'This store is not accepting reservations.');
    product = await deductStock(product, req.body.quantity, session, { forPickup: true });
    if (!product) throw fail(409, 'Not enough stock is available for pickup. Refresh the catalog.');
    const [reservation] = await Reservation.create([{
      id: `RSV-${randomUUID()}`, buyerId, customer: req.commerceUser.username,
      storeId: product.storeId, store: storeName(owner),
      productObjectId: product._id, productId: product.id, name: product.name, image: product.image, grade: product.grade,
      quantity: req.body.quantity, unitPrice: product.price, amount: Math.round(product.price * 100) * req.body.quantity / 100,
      requestId: key, fingerprint
    }], { session });
    return { reservation, created: true };
  });
  res.status(result.created ? 201 : 200).json(publicReservation(result.reservation));
}));
router.patch('/reservations/:id', route(async (req, res) => {
  fields(req.body, ['status']);
  if (!['Cancelled', 'Completed'].includes(req.body.status)) throw fail(400, 'Choose a valid reservation status.');
  const user = req.commerceUser;
  if (req.body.status === 'Completed') storeOwner(req);
  const access = user.role === 'admin' ? {} : user.role === 'seller' ? { storeId: String(user._id) } : { buyerId: String(user._id) };
  const reservation = await transaction(async (session) => {
    const row = await Reservation.findOne({ id: req.params.id, ...access }).session(session);
    if (!row) throw fail(404, 'Reservation not found.');
    if (row.status === req.body.status) return row;
    if (row.status !== 'Reserved') throw fail(409, 'This reservation is already completed or cancelled.');
    if (req.body.status === 'Cancelled') {
      const product = await Product.findOne({ _id: row.productObjectId, storeId: row.storeId }).session(session);
      if (!product) throw fail(409, 'The original store no longer holds this product. Ask an admin to review the reservation before cancellation.');
      product.stock += row.quantity;
      product.status = inventoryStatus(product.stock, product.status);
      await product.save({ session });
      row.cancelledAt = new Date();
    } else {
      const saleId = `GH-${randomUUID()}`;
      const date = today();
      const points = Math.floor(row.amount / 10);
      const items = `${row.name} (x${row.quantity})`;
      await Sale.create([{
        id: saleId, requestId: `reservation-${row.id}`, fingerprint: createHash('sha256').update(row.id).digest('hex'),
        storeId: row.storeId, store: row.store, createdBy: String(user._id), date, amount: row.amount, points, items,
        source: 'sale', status: 'Completed', category: 'Kit', deductStock: false,
        lineItems: [{ productId: row.productId, name: row.name, grade: row.grade, quantity: row.quantity, unitPrice: row.unitPrice }]
      }], { session });
      row.completedAt = new Date();
      const [receipt] = await BuyerReceipt.create([{
        id: `RCP-${randomUUID()}`, reservationId: row.id, saleId, buyerId: row.buyerId, storeId: row.storeId,
        store: row.store, date, amount: row.amount, points, items, claimedAt: row.completedAt,
        qrNonce: randomBytes(32).toString('base64url')
      }], { session });
      if (points > 0) await creditReceipt(receipt, date, session);
    }
    row.status = req.body.status;
    await row.save({ session });
    return row;
  });
  res.json(publicReservation(reservation));
}));
router.post('/claims', route(async (req, res) => {
  const buyerId = buyer(req);
  fields(req.body, ['token', 'requestId']);
  if (req.body.requestId !== undefined) requestId(req.body.requestId);
  const nonce = receiptNonce(req.body.token);
  const result = await transaction(async (session) => {
    const receipt = await BuyerReceipt.findOne({ buyerId, qrNonce: nonce }).session(session);
    if (!receipt) throw fail(404, 'Receipt not found for your account.');
    await migrateWallet(buyerId, session);
    const prior = await PointClaim.findOne({ receiptId: receipt.id, buyerId }).session(session);
    if (prior) {
      const wallet = await LoyaltyWallet.findOne({ buyerId, storeId: receipt.storeId }).session(session);
      return { receipt, claim: prior, balance: wallet?.balance || 0, created: false };
    }
    if (receipt.claimedAt) throw fail(409, 'The points from this receipt have already been claimed.');
    const { claim, balance } = await creditReceipt(receipt, today(), session);
    receipt.claimedAt = new Date();
    await receipt.save({ session });
    return { receipt, claim, balance, created: true };
  });
  res.status(result.created ? 201 : 200).json({
    receipt: publicReceipt(result.receipt), transaction: publicClaim(result.claim), balance: result.balance,
    alreadyClaimed: !result.created
  });
}));
router.post('/redemptions', route(async (req, res) => {
  const buyerId = buyer(req);
  fields(req.body, ['rewardId', 'storeId', 'requestId', 'revision']);
  const key = requestId(req.body.requestId);
  const { storeId, rewardId, revision = 0 } = req.body;
  if (typeof storeId !== 'string' || !/^[a-f0-9]{24}$/.test(storeId)) throw fail(400, 'Choose a store.');
  if (typeof rewardId !== 'string' || !rewardId || rewardId.length > 100) throw fail(400, 'Choose a reward.');
  if (!Number.isSafeInteger(revision) || revision < 0) throw fail(400, 'Refresh the reward and try again.');
  const result = await transaction(async (session) => {
    await migrateWallet(buyerId, session);
    const existing = await RewardRedemption.findOne({ buyerId, requestId: key }).session(session);
    if (existing) {
      if (existing.rewardId !== rewardId || existing.storeId !== storeId) throw fail(409, 'This request already redeemed a different reward or store.');
      const wallet = await LoyaltyWallet.findOne({ buyerId, storeId }).session(session);
      return { redemption: existing, balance: wallet?.balance || 0, created: false };
    }
    const owner = await User.findOne({ _id: storeId, role: 'seller', isVerified: true })
      .select('storeName username').session(session).lean();
    if (!owner) throw fail(404, 'This reward is unavailable at the selected store.');
    const reward = await storeRewards.takeOne(storeId, rewardId, revision, session);
    const wallet = await LoyaltyWallet.findOneAndUpdate({ buyerId, storeId, balance: { $gte: reward.cost } }, {
      $inc: { balance: -reward.cost, lifetimeSpent: reward.cost }
    }, { returnDocument: 'after', session, runValidators: true });
    if (!wallet) throw fail(409, 'You do not have enough points at this store.');
    const [redemption] = await RewardRedemption.create([{
      id: `RWD-${randomUUID()}`, buyerId, requestId: key, rewardId: reward.id, title: reward.title,
      description: reward.description, productId: reward.productId,
      cost: reward.cost, storeId, store: storeName(owner), date: today(), code: randomBytes(12).toString('hex').toUpperCase()
    }], { session });
    return { redemption, balance: wallet.balance, created: true };
  });
  res.status(result.created ? 201 : 200).json({ redemption: publicRedemption(result.redemption), balance: result.balance });
}));
module.exports = router;

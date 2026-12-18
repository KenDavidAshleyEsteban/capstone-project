const mongoose = require('mongoose');
const RewardRedemption = require('../models/RewardRedemption');
const LoyaltyWallet = require('../models/LoyaltyWallet');
const StoreReward = require('../models/StoreReward');
const Product = require('../models/Product');
const cases = require('./reconciliation');
const { remainingSpending } = require('./walletEvidence');
const indexes = require('./expiryIndexes').rewards;
const { MAX_STOCK, inventoryStatus } = require('./productValidation');

const collectionDays = 7;
const databaseNow = require('./databaseClock');
const windowMs = collectionDays * 86400000;
const deadline = now => new Date(now.getTime() + windowMs);
const ready = 'Ready for pickup';

// Give earlier store-backed pickups one full window from the upgrade. Never
// reset an existing deadline on restart or guess the owner of pooled rewards.
async function backfillDeadlines(filter = {}) {
  await indexes.assertSafe(mongoose.connection.db);
  return RewardRedemption.updateMany({
    $and: [filter, { status: ready, collectBy: null, storeId: { $type: 'string', $ne: '' } }]
  }, [{ $set: {
    collectBy: { $add: ['$$NOW', windowMs] },
    inventorySource: { $ifNull: ['$inventorySource', { $cond: ['$productId', 'product', 'legacy'] }] }
  } }], { updatePipeline: true });
}

async function releaseInventory(row, session) {
  const reward = { storeId: row.storeId, id: row.rewardId };
  if (row.inventorySource === 'reward') {
    const result = await StoreReward.updateOne({
      ...reward, productId: null, stock: { $gte: 0, $lt: MAX_STOCK }
    }, { $inc: { stock: 1, version: 1 } }, { session });
    return result.matchedCount === 1;
  }
  // Refresh the seller's redemption count even for unlimited offers.
  await StoreReward.updateOne(reward, { $inc: { version: 1 } }, { session });
  if (row.inventorySource === 'unlimited') return true;
  if (!row.productId) return false;
  const product = await Product.findOne({
    _id: row.productId, storeId: row.storeId, stock: { $lt: MAX_STOCK }
  }).session(session);
  if (!product) return false;
  product.stock++;
  product.status = inventoryStatus(product.stock, product.status);
  await product.save({ session, validateModifiedOnly: true });
  return true;
}

function refundReview() {
  return Object.assign(new Error('Reward refund needs a store wallet review.'), { status: 409 });
}

async function refundWallet(row, session) {
  const { buyerId, storeId, cost, debit } = row;
  if (typeof buyerId !== 'string' || !buyerId || typeof storeId !== 'string' || !storeId ||
      row.refundedAt != null || !Number.isSafeInteger(cost) || cost < 1) throw refundReview();
  const owner = { buyerId, storeId };
  const linked = debit !== undefined;
  if (linked && (!(debit?.walletId instanceof mongoose.Types.ObjectId) || debit.points !== cost)) throw refundReview();
  let remaining;
  try {
    remaining = await remainingSpending(mongoose.connection.db, owner, session, linked);
  } catch (error) {
    if (error.code === 'WALLET_REVIEW') throw refundReview();
    throw error;
  }
  const required = remaining + cost;
  if (!Number.isSafeInteger(required)) throw refundReview();
  // Unlinked legacy pickups require a fully reconciled spending history.
  // A proven charge can still be returned while an unrelated legacy case is open.
  const match = linked
    ? { ...owner, _id: debit.walletId, lifetimeSpent: { $gte: required } }
    : { ...owner, lifetimeSpent: required };
  const wallet = await LoyaltyWallet.findOneAndUpdate(match, {
    $inc: { balance: cost, lifetimeSpent: -cost }
  }, { session, returnDocument: 'after' });
  if (!wallet) throw refundReview();
  await wallet.validate();
}

// The conditional write competes with collection and with other workers.
// Nothing becomes visible until the wallet and inventory changes commit.
async function refundDue(filter) {
  return mongoose.connection.transaction(async session => {
    const row = await RewardRedemption.findOneAndUpdate({
      ...filter, status: ready, collectBy: { $type: 'date' }, $expr: { $lte: ['$collectBy', '$$NOW'] }
    }, [{ $set: { status: 'Expired', refundedAt: '$$NOW' } }], { session, updatePipeline: true, returnDocument: 'before' }).lean();
    if (!row) return false;
    await refundWallet(row, session);
    // Ambiguous pre-upgrade stock must never withhold a buyer's refund.
    if (!await releaseInventory(row, session)) {
      await RewardRedemption.updateOne({ _id: row._id }, { $set: { inventoryReview: true } }, { session });
      await cases.report('inventory', row.id, session);
    }
    await cases.resolved('refund', row.id, session);
    return true;
  });
}

async function sweepExpired(filter = {}) {
  const now = await databaseNow();
  const due = RewardRedemption.find({ ...filter, status: ready, collectBy: { $lte: now } })
    .select('_id id').lean().cursor();
  let count = 0;
  for await (const record of due) {
    try {
      if (await refundDue({ _id: record._id })) count++;
    } catch (error) {
      // One damaged historical wallet must not stall unrelated refunds.
      console.error('Reward refund failed', record.id, error.message);
      await cases.failed('refund', record.id);
    }
  }
  return count;
}

function startExpiryWorker(sweep = sweepExpired) {
  let timer, stopped = false;
  async function run() {
    try { await sweep(); }
    catch (error) { console.error('Expiry sweep failed:', error.message); }
    if (!stopped) timer = setTimeout(run, 60000).unref();
  }
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function audit(db, apply = false) {
  return indexes.audit(db, apply, { status: ready, storeId: { $type: 'string', $ne: '' } }, backfillDeadlines);
}

module.exports = { collectionDays, deadline, backfillDeadlines, refundDue, sweepExpired, startExpiryWorker, audit };

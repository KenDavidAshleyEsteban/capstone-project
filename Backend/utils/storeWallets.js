const mongoose = require('mongoose');
const BuyerReceipt = require('../models/BuyerReceipt');
const PointClaim = require('../models/PointClaim');
const RewardRedemption = require('../models/RewardRedemption');
const LoyaltyWallet = require('../models/LoyaltyWallet');

function addPoints({ buyerId, storeId, store, points }, session, spent = 0) {
  return LoyaltyWallet.findOneAndUpdate({ buyerId, storeId }, {
    $setOnInsert: { buyerId, storeId, store },
    $inc: { balance: points - spent, lifetimeEarned: points, lifetimeSpent: spent }
  }, { returnDocument: 'after', upsert: true, session, runValidators: true, setDefaultsOnInsert: false });
}

// The old collection has a unique buyerId index. Keep it as an audit record.
const legacyWallets = () => mongoose.connection.collection('loyaltywallets');
function pendingWallet(buyerId, session) {
  return legacyWallets().findOne({ buyerId, migratedAt: { $exists: false } }, { session });
}

// Return the unresolved balance for review if the old ledger cannot be reconciled.
// New earnings have storeId and stay independent, even while a review is pending.
async function migrateWallet(buyerId, session) {
  const old = await pendingWallet(buyerId, session);
  if (!old) return null;
  const legacy = { buyerId, storeId: { $exists: false } };
  const claims = await PointClaim.find(legacy).sort({ createdAt: 1, _id: 1 }).session(session).lean();
  const spent = await RewardRedemption.find(legacy).select('cost').session(session).lean();
  const receipts = await BuyerReceipt.find({ buyerId, id: { $in: claims.map(c => c.receiptId) } })
    .select('id storeId store points claimedAt').session(session).lean();
  const byId = new Map(receipts.map(row => [row.id, row]));
  const validAmount = n => Number.isSafeInteger(n) && n >= 0;
  if (![old.balance, old.lifetimeEarned, old.lifetimeSpent].every(validAmount) ||
      old.balance !== old.lifetimeEarned - old.lifetimeSpent ||
      spent.some(r => !validAmount(r.cost)) ||
      claims.reduce((sum, c) => sum + c.points, 0) !== old.lifetimeEarned ||
      spent.reduce((sum, r) => sum + r.cost, 0) !== old.lifetimeSpent ||
      claims.some(c => {
        const receipt = byId.get(c.receiptId);
        return !receipt?.claimedAt || !receipt.store || !/^[a-f0-9]{24}$/.test(receipt.storeId) ||
          !validAmount(c.points) || receipt.points !== c.points;
      })) return validAmount(old.balance) ? old.balance : 0;

  // Pooled redemptions didn't identify a funding store. Consume oldest credits
  // first, retaining the original redemption records and exactly the unspent total.
  let remaining = old.lifetimeSpent;
  const groups = new Map();
  for (const claim of claims) {
    const { storeId, store } = byId.get(claim.receiptId);
    if (!groups.has(storeId)) groups.set(storeId, { buyerId, storeId, store, points: 0, spent: 0, ids: [] });
    const group = groups.get(storeId);
    const used = Math.min(remaining, claim.points);
    group.points += claim.points;
    group.spent += used;
    group.ids.push(claim._id);
    remaining -= used;
  }
  // Pooled pickups retain their original records without a storeId. Preserve
  // the actual split so their debits cannot be reused to refund a store pickup.
  const spentByStore = [...groups.values()].filter(group => group.spent > 0)
    .map(({ storeId, spent }) => ({ storeId, spent }));
  await legacyWallets().updateOne({ _id: old._id }, { $set: { migratedAt: new Date(), spentByStore } }, { session });
  for (const group of groups.values()) {
    await addPoints(group, session, group.spent);
    await PointClaim.updateMany({ _id: { $in: group.ids }, buyerId }, { $set: { storeId: group.storeId } }, { session });
  }
  return null;
}

module.exports = { addPoints, pendingWallet, migrateWallet };

const mongoose = require('mongoose');
const User = require('../models/User');
const Wallet = require('../models/LoyaltyWallet');
const Receipt = require('../models/BuyerReceipt');
const Claim = require('../models/PointClaim');
const Pickup = require('../models/RewardRedemption');
const { assertTotals } = require('./walletAccounting');
const { migrateWallet, addPoints } = require('./storeWallets');

// IDs come from users._id. Match historical case variants before deciding a
// wallet is safe to move. The normal refund queries use exact lower-case IDs.
const adminIdPattern = id => new RegExp('^' + id + '$', 'i');

// A seller cannot be inferred from the current product owner or a store name.
async function inspect(session = null) {
  const admins = (await User.distinct('_id', { role: 'admin' }).session(session)).map(String);
  const source = { storeId: { $in: admins.map(adminIdPattern) } };
  const outstanding = await Pickup.find({ ...source, status: 'Ready for pickup' })
    .select('-_id id buyerId storeId collectBy cost').session(session).lean();
  const wallets = await Wallet.find(source).select('-_id buyerId storeId balance lifetimeEarned lifetimeSpent').session(session).lean();
  const receipts = await Receipt.find({ ...source, points: { $gt: 0 }, creditStoreId: null })
    .select('buyerId storeId claimedAt id').session(session).lean();
  const old = await mongoose.connection.collection('loyaltywallets').distinct('buyerId', {
    buyerId: { $in: receipts.map(r => r.buyerId) }, migratedAt: { $exists: false }
  }, { session });
  const pending = new Set(old);
  const pairs = new Map();
  const candidates = [...wallets, ...receipts.filter(r => !r.claimedAt || pending.has(r.buyerId))];
  const noncanonical = [...new Set([...outstanding, ...candidates].map(row => row.storeId)
    .filter(id => id !== id.toLowerCase()))];
  for (const row of candidates) {
    const key = row.storeId + ':' + row.buyerId;
    if (!pairs.has(key)) pairs.set(key, '');
  }
  return { outstanding, wallets, legacyBuyers: old, noncanonical, destinations: Object.fromEntries(pairs) };
}

function requireCanonical(report) {
  if (report.noncanonical.length) {
    throw new Error('Noncanonical admin store IDs: ' + report.noncanonical.join(', ') +
      '. Review duplicate balances and correct admin wallet, receipt and pickup IDs to lowercase before retrying.');
  }
}

function requireSettled(report) {
  requireCanonical(report);
  if (report.outstanding.length) {
    throw new Error('Outstanding admin reward pickups block migration. Run npm run wallets:admin -- --settle-due and review remaining pickups.');
  }
}

async function settleDue() {
  requireCanonical(await inspect());
  const expiry = require('./rewardExpiry');
  const filter = { storeId: { $in: (await User.distinct('_id', { role: 'admin' })).map(String) } };
  await expiry.backfillDeadlines(filter);
  await expiry.sweepExpired(filter);
  return inspect();
}

async function reconcile(destinations) {
  await require('./expiryIndexes').rewards.assertSafe(mongoose.connection.db);
  return mongoose.connection.transaction(async session => {
    const report = await inspect(session);
    requireSettled(report);
    const targets = new Map();
    for (const key of Object.keys(report.destinations)) {
      const id = destinations?.[key];
      const seller = typeof id === 'string' && /^[a-f0-9]{24}$/.test(id) &&
        await User.findOne({ _id: id, role: 'seller', isVerified: true }).session(session);
      if (!seller) throw new Error('Missing or ineligible seller for ' + key);
      targets.set(key, { storeId: id, store: seller.storeName || seller.username + "'s store" });
    }
    for (const buyerId of report.legacyBuyers) {
      if (await migrateWallet(buyerId, session) !== null) throw new Error('Legacy ledger requires review: ' + buyerId);
    }
    for (const [key, target] of targets) {
      const [storeId, buyerId] = key.split(':');
      const source = { buyerId, storeId };
      const wallet = await Wallet.findOne(source).session(session).lean();
      if (wallet) {
        assertTotals(await Wallet.findOne({ buyerId, storeId: target.storeId }).session(session).lean());
        assertTotals(wallet);
        const { lifetimeEarned, lifetimeSpent } = wallet;
        const merged = await addPoints({ ...target, buyerId, points: lifetimeEarned }, session, lifetimeSpent);
        await merged.validate();
        await mongoose.connection.collection('adminwallettransfers').insertOne({
          _id: wallet._id, source: wallet, destination: target.storeId, transferredAt: new Date()
        }, { session });
        await Claim.updateMany({ buyerId, storeId: adminIdPattern(storeId) }, { $set: target }, { session });
        await Wallet.deleteOne({ _id: wallet._id }, { session });
      }
      // Keep the original sale and receipt intact, including for unclaimed QR receipts.
      await Receipt.updateMany({ ...source, creditStoreId: null, points: { $gt: 0 } },
        { $set: { creditStoreId: target.storeId } }, { session });
    }
    await assertReconciled(session);
    return targets.size;
  });
}

async function assertReconciled(session) {
  const report = await inspect(session);
  requireSettled(report);
  if (Object.keys(report.destinations).length) {
    throw new Error('Admin loyalty records need reconciliation. Run npm run wallets:admin before starting.');
  }
}

module.exports = { inspect, reconcile, assertReconciled, settleDue };

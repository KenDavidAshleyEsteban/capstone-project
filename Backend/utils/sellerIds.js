const mongoose = require('mongoose');
const { assertTotals } = require('./walletAccounting');
const { verifiedTotals, requireReview } = require('./walletEvidence');

// Preserve legacy catalog slugs. Only account identifiers are case insensitive.
function canonical(value) {
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value) ? value.toLowerCase() : value;
}

const walletName = 'storeloyaltywallets';
const references = [
  ['products'], ['reservations'], ['sales'], ['buyerreceipts'], ['buyerreceipts', 'creditStoreId'],
  ['pointclaims'], ['storerewards'], ['rewardredemptions'], ['rewardredemptions', 'collectedBy']
];
const noncanonical = /^(?=.*[A-F])[a-fA-F0-9]{24}$/;
const archiveName = 'sellerwalletmerges';
const groupKey = ({ buyerId, storeId }) => JSON.stringify([buyerId, storeId]);

// Merge every casing of a buyer/store pair together, including exact duplicates
// in deployments that predate the unique wallet index.
async function candidates(db, session) {
  const groups = new Map();
  const rows = db.collection(walletName).aggregate([
    { $group: {
      _id: { buyerId: '$buyerId', storeId: { $cond: [
        { $regexMatch: { input: { $cond: [{ $eq: [{ $type: '$storeId' }, 'string'] }, '$storeId', ''] }, regex: noncanonical } },
        { $toLower: '$storeId' }, '$storeId'
      ] } },
      count: { $sum: 1 }, original: { $first: '$storeId' }
    } },
    { $match: { $or: [{ count: { $gt: 1 } }, { original: noncanonical }] } }
  ], { session });
  for await (const { _id, count } of rows) {
    groups.set(groupKey(_id), { ..._id, duplicate: count > 1, history: [] });
  }
  // A prior version summed snapshots. Its destination may now be the only
  // wallet, so a scan for current duplicates alone would miss the overcredit.
  const historical = db.collection(archiveName).find({
    verifiedAt: null, $expr: { $ne: ['$source._id', '$destination'] }
  }, { session });
  for await (const entry of historical) {
    const pair = { buyerId: entry.source?.buyerId, storeId: canonical(entry.storeId) };
    const key = groupKey(pair);
    if (!groups.has(key)) groups.set(key, { ...pair, duplicate: false, history: [] });
    groups.get(key).history.push(entry);
  }
  return [...groups.values()];
}

async function plan(db, group, session) {
  const { buyerId, storeId, history } = group;
  if (typeof buyerId !== 'string' || !buyerId || typeof storeId !== 'string' || !/^[a-f0-9]{24}$/.test(storeId)) {
    requireReview('Invalid wallet owner');
  }
  const owner = await db.collection('users').findOne({
    _id: new mongoose.Types.ObjectId(storeId), role: 'seller', isVerified: true
  }, { session });
  if (!owner) requireReview('Unverified or missing seller');
  const filter = { buyerId, storeId: new RegExp('^' + storeId + '$', 'i') };
  const rows = await db.collection(walletName).find(filter, { session }).sort({ _id: 1 }).toArray();
  if (!rows.length) requireReview('Missing destination wallet');
  for (const row of rows) assertTotals(row);
  const target = rows.find(row => row.storeId === storeId) || rows[0];
  const totals = rows.length > 1 || history.length ? await verifiedTotals(db, filter, rows, history, session) : {};
  const recordedBalance = rows.reduce((sum, row) => sum + row.balance, 0);
  return { storeId, target, sources: rows.filter(row => row !== target), totals, history, recordedBalance };
}

async function applyPlan(db, { storeId, target, sources, totals, history }, session) {
  const wallets = db.collection(walletName);
  const verifiedAt = new Date();
  if (history.length) {
    await db.collection(archiveName).updateMany({ _id: { $in: history.map(row => row._id) } },
      { $set: { verifiedAt, beforeVerification: target, totals } }, { session });
  }
  const renameOnly = !sources.length && target.storeId !== storeId;
  for (const source of renameOnly ? [target] : sources) {
    await db.collection(archiveName).insertOne({
      source, previous: source === target ? null : target, destination: target._id,
      storeId, mergedAt: verifiedAt, verifiedAt, totals
    }, { session });
    if (source !== target) await wallets.deleteOne({ _id: source._id }, { session });
  }
  await wallets.updateOne({ _id: target._id }, {
    $set: { ...totals, storeId, updatedAt: verifiedAt }
  }, { session });
}

async function preview(db) {
  const counts = {};
  for (const [name, field = 'storeId'] of [[walletName], ...references]) {
    counts[name + '.' + field] = await db.collection(name).countDocuments({ [field]: noncanonical });
  }
  const wallets = db.collection(walletName);
  const groups = await candidates(db);
  const review = [];
  const adjustments = [];
  for (const group of groups) {
    try {
      const { totals, recordedBalance } = await plan(db, group);
      if (totals.balance !== undefined && totals.balance !== recordedBalance) {
        adjustments.push({ buyerId: group.buyerId, storeId: group.storeId, recordedBalance, verifiedBalance: totals.balance });
      }
    } catch (error) {
      if (error.code !== 'WALLET_REVIEW' && error.status !== 409) throw error;
      review.push({ buyerId: group.buyerId, storeId: group.storeId, reason: error.message });
    }
  }
  const exists = await db.listCollections({ name: walletName }).hasNext();
  const indexed = exists && (await wallets.indexes()).some(i =>
    i.unique && !i.sparse && !i.partialFilterExpression && i.key.buyerId === 1 &&
    i.key.storeId === 1 && Object.keys(i.key).length === 2);
  const duplicateGroups = groups.filter(group => group.duplicate).length;
  const pendingMergeGroups = groups.filter(group => group.history.length).length;
  const invalid = Object.values(counts).reduce((sum, n) => sum + n, duplicateGroups + pendingMergeGroups);
  return { counts, duplicateGroups, pendingMergeGroups, adjustments, review, invalid, indexed, enforced: indexed && !invalid };
}

async function audit(db, apply = false) {
  const report = await preview(db);
  if (!apply || report.enforced) return report;
  if (report.review.length) throw new Error('Wallet review required before stage 3. ' + report.review[0].reason);
  if (report.invalid) await mongoose.connection.transaction(async session => {
    // Re-read the ledger in the same snapshot as the writes.
    for (const group of await candidates(db, session)) {
      await applyPlan(db, await plan(db, group, session), session);
    }
    for (const [name, field = 'storeId'] of references) {
      if (!report.counts[name + '.' + field]) continue;
      await db.collection(name).updateMany({ [field]: noncanonical },
        [{ $set: { [field]: { $toLower: '$' + field } } }], { session });
    }
  });
  if (!report.indexed) await db.collection(walletName).createIndex({ buyerId: 1, storeId: 1 }, { unique: true });
  return preview(db);
}
module.exports = { canonical, audit };

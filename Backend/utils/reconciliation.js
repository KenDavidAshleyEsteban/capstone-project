const mongoose = require('mongoose');
const Case = require('../models/ReconciliationCase');
const Pickup = require('../models/RewardRedemption');
const Reservation = require('../models/Reservation');
const databaseNow = require('./databaseClock');
const accounting = require('./walletAccounting');
const admins = require('./adminIndex');
const expiryIndexes = require('./expiryIndexes');

const reasons = {
  refund: 'Check wallet ownership and spent points before retrying the refund.',
  reservation: 'Check original ownership and inventory capacity before returning stock.',
  inventory: 'Points refunded. Verify the original stock deduction and reconcile inventory manually.'
};

async function report(kind, reference, session) {
  const now = await databaseNow(session);
  await Case.updateOne({ _id: kind + ':' + reference }, {
    $setOnInsert: { kind, reference, reason: reasons[kind], firstSeenAt: now },
    $inc: { attempts: 1 }, $set: { lastSeenAt: now }
  }, { upsert: true, session });
}

async function resolved(kind, reference, session) {
  await Case.updateOne({ _id: kind + ':' + reference, resolvedAt: null },
    { $currentDate: { resolvedAt: true }, $set: { resolvedBy: 'automatic' } }, { session });
}

// Failure evidence must be written outside the rolled-back commerce transaction.
async function failed(kind, reference) {
  try {
    await report(kind, reference);
    const model = kind === 'refund' ? Pickup : Reservation;
    // Another worker may have succeeded between the rollback and this upsert.
    if (await model.exists({ id: reference, status: 'Expired' })) await resolved(kind, reference);
  } catch (error) {
    console.error('Unable to record reconciliation case', kind, reference, error.name);
  }
}

async function retry(id, adminId) {
  const issue = await Case.findOneAndUpdate({ _id: id, resolvedAt: null, kind: { $in: ['reservation', 'refund'] } },
    { $set: { lastRetryBy: adminId } }).lean();
  if (!issue) return false;
  const worker = issue.kind === 'refund' ? require('./rewardExpiry') : require('./reservationExpiry');
  await worker.sweepExpired({ id: issue.reference });
  return Boolean(await Case.exists({ _id: id, resolvedAt: { $type: 'date' } }));
}

async function review(id, adminId, note) {
  return mongoose.connection.transaction(async session => {
    const issue = await Case.findOneAndUpdate({ _id: id, kind: 'inventory', resolvedAt: null }, {
      $currentDate: { resolvedAt: true }, $set: { resolvedBy: adminId, note }
    }, { session });
    if (!issue) return false;
    const result = await Pickup.updateOne({ id: issue.reference, status: 'Expired', inventoryReview: true },
      { $set: { inventoryReview: false } }, { session });
    if (!result.matchedCount) throw Object.assign(new Error('The pickup needs further review.'), { status: 409 });
    return true;
  });
}

async function monitor(name, sweep) {
  const workers = mongoose.connection.db.collection('expiryworkers');
  const key = { _id: name };
  try {
    await workers.updateOne(key, { $currentDate: { lastRunAt: true } }, { upsert: true });
  } catch (error) { console.error('Worker heartbeat failed', name, error.name); }
  try {
    const processed = await sweep();
    await workers.updateOne(key, { $currentDate: { lastSuccessAt: true }, $set: { processed }, $unset: { error: 1 } }, { upsert: true });
  } catch (error) {
    await workers.updateOne(key, { $set: { error: 'Sweep failed. Check server logs.' } }, { upsert: true });
    throw error;
  }
}

async function health(page = 1) {
  const db = mongoose.connection.db;
  const pageSize = 50;
  const serverTime = await databaseNow();
  const [wallets, admin, rewardIndexes, holdIndexes, overdueRewards, overdueReservations, openIssues, rows, ticks] = await Promise.all([
    accounting.audit(db), admins.audit(db),
    expiryIndexes.rewards.inspect(db), expiryIndexes.reservations.inspect(db),
    Pickup.countDocuments({ status: 'Ready for pickup', collectBy: { $lte: serverTime } }),
    Reservation.countDocuments({ status: 'Reserved', expiresAt: { $lte: serverTime } }),
    Case.countDocuments({ resolvedAt: null }),
    Case.find({ resolvedAt: null }).sort({ firstSeenAt: 1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
    db.collection('expiryworkers').find({}).toArray()
  ]);
  const workers = ['rewards', 'reservations'].map(name => {
    const tick = ticks.find(item => item._id === name);
    const stale = !tick?.lastSuccessAt || serverTime - tick.lastSuccessAt > 180000;
    return { name, lastRunAt: tick?.lastRunAt, lastSuccessAt: tick?.lastSuccessAt,
      error: tick?.error || (stale ? 'No successful sweep in the last three minutes.' : null) };
  });
  const checks = { invalidWallets: wallets.invalid, overdueRewards, overdueReservations, openIssues,
    rewardTTLIndexes: rewardIndexes.ttlIndexes.length, reservationTTLIndexes: holdIndexes.ttlIndexes.length,
    rewardDeadlineIndex: rewardIndexes.indexed, reservationDeadlineIndex: holdIndexes.indexed,
    adminIndex: admin.enforced, walletValidator: wallets.enforced };
  const attention = wallets.invalid || !wallets.enforced || !admin.enforced || overdueRewards ||
    checks.rewardTTLIndexes || checks.reservationTTLIndexes || !checks.rewardDeadlineIndex || !checks.reservationDeadlineIndex ||
    overdueReservations || openIssues || workers.some(worker => worker.error);
  const issues = rows.map(({ _id, kind, reference, reason, attempts, lastSeenAt }) =>
    ({ id: _id, kind, reference, reason, attempts, lastSeenAt, canRetry: kind !== 'inventory' }));
  return { serverTime, status: attention ? 'attention' : 'healthy', checks, workers, issues,
    page, pages: Math.max(1, Math.ceil(openIssues / pageSize)) };
}

async function audit(db, apply = false) {
  const missing = await db.collection('rewardredemptions').aggregate([
    { $match: { inventoryReview: true, status: 'Expired' } },
    { $project: { id: 1, issue: { $concat: ['inventory:', '$id'] } } },
    { $lookup: { from: Case.collection.name, localField: 'issue', foreignField: '_id', as: 'cases' } },
    { $match: { cases: { $size: 0 } } }
  ]).toArray();
  if (apply) {
    await Case.createIndexes();
    for (const row of missing) await report('inventory', row.id);
    return audit(db);
  }
  const exists = await db.listCollections({ name: Case.collection.name }).hasNext();
  const indexed = exists && await db.collection(Case.collection.name).indexExists('resolvedAt_1_firstSeenAt_1__id_1');
  return { invalid: missing.length, enforced: indexed && !missing.length };
}

module.exports = { report, resolved, failed, retry, review, monitor, health, audit };

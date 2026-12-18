const { assertTotals } = require('./walletAccounting');

function review(message) {
  throw Object.assign(new Error(message), { code: 'WALLET_REVIEW' });
}

function unique(set, value, field) {
  if (typeof value !== 'string' || !value || set.has(value)) review('Missing or repeated ' + field);
  set.add(value);
}

// A wallet is a running total. A claimed receipt is the unit of credit.
async function earnings(db, filter, session) {
  const receipts = new Map();
  const sales = new Set();
  const reservations = new Set();
  const rows = db.collection('buyerreceipts').find({
    buyerId: filter.buyerId, claimedAt: { $ne: null }, points: { $ne: 0 },
    $or: [{ creditStoreId: filter.storeId }, { creditStoreId: null, storeId: filter.storeId }]
  }, { session });
  for await (const row of rows) {
    if (!row.id || receipts.has(row.id) || !(row.claimedAt instanceof Date)) review('Invalid or repeated receipt');
    if (row.saleId != null) unique(sales, row.saleId, 'sale');
    if (row.reservationId != null) unique(reservations, row.reservationId, 'reservation');
    receipts.set(row.id, row.points);
  }
  const claims = new Set();
  let earned = 0;
  for await (const claim of db.collection('pointclaims').find(filter, { session })) {
    unique(claims, claim.id, 'claim');
    if (claim.points === 0) continue;
    if (!Number.isSafeInteger(claim.points) || claim.points < 0 || receipts.get(claim.receiptId) !== claim.points) {
      review('Claim has no matching unique receipt');
    }
    receipts.delete(claim.receiptId);
    earned += claim.points;
  }
  if (receipts.size) review('Claimed receipt has no matching credit');
  return earned;
}

async function spending(db, filter, session) {
  const ids = new Set();
  const requests = new Set();
  let spent = 0;
  const projection = { id: 1, requestId: 1, cost: 1, status: 1, refundedAt: 1, debit: 1 };
  for await (const row of db.collection('rewardredemptions').find(filter, { session, projection })) {
    unique(ids, row.id, 'redemption');
    unique(requests, row.requestId, 'redemption request');
    if (!Number.isSafeInteger(row.cost) || row.cost < 1) review('Invalid redemption cost');
    if (row.debit !== undefined && (!row.debit?.walletId || row.debit.points !== row.cost)) {
      review('Redemption does not match its original debit');
    }
    if (row.status === 'Expired' && row.refundedAt instanceof Date) continue;
    if (row.refundedAt || !['Ready for pickup', 'Collected'].includes(row.status)) review('Unclear redemption status');
    spent += row.cost;
  }
  return spent;
}

// These charges were added to the wallet at migration. Their original
// redemptions have no store ID or still name the issuing administrator.
async function importedSpending(db, { buyerId, storeId }, session, linked) {
  const pooled = await db.collection('loyaltywallets').findOne({
    buyerId, migratedAt: { $exists: true }, lifetimeSpent: { $gt: 0 }
  }, { session, projection: { lifetimeSpent: 1, spentByStore: 1 } });
  let spent = 0;
  // Imports from before debit tracking have no split. Only new pickups
  // with their own wallet evidence can be handled independently of that gap.
  if (pooled && (!linked || pooled.spentByStore !== undefined)) {
    if (!Array.isArray(pooled.spentByStore)) review('Missing pooled spending allocation');
    const stores = new Set();
    let allocated = 0;
    for (const share of pooled.spentByStore) {
      unique(stores, share?.storeId, 'pooled spending store');
      if (!/^[a-f0-9]{24}$/.test(share.storeId)) review('Invalid pooled spending store');
      if (!Number.isSafeInteger(share.spent) || share.spent < 1) review('Invalid pooled spending');
      allocated += share.spent;
      if (share.storeId === storeId) spent += share.spent;
    }
    if (!Number.isSafeInteger(allocated) || allocated !== pooled.lifetimeSpent) review('Incomplete pooled spending');
  }
  const transfers = db.collection('adminwallettransfers').find({
    'source.buyerId': buyerId, destination: storeId
  }, { session, projection: { 'source.lifetimeSpent': 1 } });
  for await (const { source } of transfers) {
    if (!Number.isSafeInteger(source.lifetimeSpent) || source.lifetimeSpent < 0) review('Invalid transferred spending');
    spent += source.lifetimeSpent;
  }
  return spent;
}

// The target has already been marked expired in the same transaction.
// Reserve pending and collected charges as well as imported spending.
async function remainingSpending(db, owner, session, linked) {
  const filter = linked ? { ...owner, debit: { $exists: true } } : owner;
  const remaining = await spending(db, filter, session);
  return remaining + await importedSpending(db, owner, session, linked);
}

async function verifiedTotals(db, filter, wallets, history, session) {
  const lifetimeEarned = await earnings(db, filter, session);
  const lifetimeSpent = await spending(db, filter, session);
  const balance = lifetimeEarned - lifetimeSpent;
  if (!Number.isSafeInteger(lifetimeEarned) || balance < 0) review('Spending exceeds verified credits or totals are unsafe');
  const totals = { balance, lifetimeEarned, lifetimeSpent };
  assertTotals(totals);

  // Never erase unexplained spending (e.g. pooled debits), or replace an
  // incomplete history with a guess. Only remove provable repeated snapshots.
  let earned = 0;
  let spent = 0;
  const seen = new Set();
  const copies = [];
  for (const row of wallets) {
    earned += row.lifetimeEarned;
    spent += row.lifetimeSpent;
    const key = row.lifetimeEarned + ':' + row.lifetimeSpent;
    if (seen.has(key)) copies.push(row);
    seen.add(key);
  }
  if (!Number.isSafeInteger(earned) || !Number.isSafeInteger(spent)) review('Unsafe wallet totals');
  if (earned === lifetimeEarned && spent === lifetimeSpent) return totals;
  if (!lifetimeEarned) review('Missing purchase evidence for a nonempty wallet');

  // Never replay an old balance. Subsequent purchases, pickups and refunds
  // must still be reflected in the current ledger.
  for (const { source, previous } of history) {
    if (!previous || !source || source.lifetimeEarned !== previous.lifetimeEarned ||
        source.lifetimeSpent !== previous.lifetimeSpent) continue;
    for (const row of [source, previous]) {
      assertTotals(row);
      if (row.buyerId !== filter.buyerId || !filter.storeId.test(row.storeId)) review('Mismatched merge history');
    }
    // Even a copied historical credit must have at least one real purchase
    // backing the original snapshot. Spending never decreases lifetime earnings.
    if (lifetimeEarned < source.lifetimeEarned) review('Incomplete historical purchase evidence');
    copies.push(source);
  }
  const extraEarned = earned - lifetimeEarned;
  const extraSpent = spent - lifetimeSpent;
  if (extraSpent > 0) {
    const pooled = await db.collection('loyaltywallets').findOne({
      buyerId: filter.buyerId, migratedAt: { $exists: true }, lifetimeSpent: { $gt: 0 }
    }, { session });
    const transferred = await db.collection('adminwallettransfers').findOne({
      'source.buyerId': filter.buyerId, destination: filter.storeId, 'source.lifetimeSpent': { $gt: 0 }
    }, { session });
    if (pooled || transferred) review('Confirm historical pooled or transferred spending before reducing debits');
  }
  const matches = row => row.lifetimeEarned === extraEarned && row.lifetimeSpent === extraSpent;
  const allCopies = copies.reduce((sum, row) => ({
    lifetimeEarned: sum.lifetimeEarned + row.lifetimeEarned,
    lifetimeSpent: sum.lifetimeSpent + row.lifetimeSpent
  }), { lifetimeEarned: 0, lifetimeSpent: 0 });
  if (!copies.some(matches) && !matches(allCopies)) review('Wallet credits or spending do not match the transaction history');
  return totals;
}

module.exports = { verifiedTotals, remainingSpending, requireReview: review };

const audits = {
  '2': require('./walletAccounting').audit,
  '3': require('./sellerIds').audit,
  '4': require('./adminIndex').audit,
  '5': require('./rewardExpiry').audit,
  '6': require('./reservationExpiry').audit,
  // Stage 7 changes the public query only. Its checks run through the HTTP tests.
  '8': require('./reconciliation').audit
};

async function verifyEarlier(db, stage) {
  if (stage === undefined) {
    // Report ongoing deletion risks before any other startup blocker.
    const { rewards, reservations } = require('./expiryIndexes');
    await rewards.assertSafe(db);
    await reservations.assertSafe(db);
  }
  await require('./adminWallets').assertReconciled();
  for (const [number, audit] of Object.entries(audits)) {
    if (number === stage) break;
    const check = await audit(db);
    if (check.invalid || !check.enforced) {
      throw new Error('Resolve and verify stage ' + number + ' first. Run npm run db:stage -- ' + number + ' for a preview.');
    }
  }
}

module.exports = { audits, verifyEarlier };

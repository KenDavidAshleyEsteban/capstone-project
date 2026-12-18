const mongoose = require('mongoose');
require('dotenv').config({ quiet: true });

// One stage per invocation. Preview by default and never mutate on connect.
async function main() {
  const [, , stage, ...args] = process.argv;
  const { audits: stages, verifyEarlier } = require('../utils/databaseStages');
  const { rewards, reservations } = require('../utils/expiryIndexes');
  const indexes = stage === '5' ? rewards : stage === '6' ? reservations : null;
  const ttlOnly = args[0] === '--ttl-only';
  if (ttlOnly) args.shift();
  const [flag, ...extra] = args;
  const apply = flag === '--apply';
  if (!Object.hasOwn(stages, stage) || (ttlOnly && !indexes) || (flag !== undefined && !apply) || extra.length) {
    throw new Error('Use npm run db:stage -- <stage> [--ttl-only for 5 or 6] [--apply]');
  }
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required.');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  const db = mongoose.connection.db;
  // Index-only maintenance cannot backfill dates or satisfy the full upgrade.
  if (apply && !ttlOnly) await verifyEarlier(db, stage);
  const result = ttlOnly ? await indexes.ttlOnly(db, apply) : await stages[stage](db, apply);
  console.log(JSON.stringify({ stage, ttlOnly, ...result }, null, 2));
  if (result.invalid || !result.enforced) process.exitCode = 1;
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());

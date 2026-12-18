const Pickup = require('../models/RewardRedemption');
const Reservation = require('../models/Reservation');

// MongoDB's TTL monitor runs independently of the application. A second
// index, even a hidden or partial one, can delete evidence between sweeps.
function protect(model, field, stage) {
  const name = model.collection.name;
  const key = { status: 1, [field]: 1 };
  const expected = 'status_1_' + field + '_1';

  async function inspect(db) {
    let indexes;
    try {
      indexes = await db.collection(name).indexes();
    } catch (error) {
      if (error.code !== 26) throw error; // NamespaceNotFound on a fresh database
      indexes = [];
    }
    const ttlIndexes = indexes.filter(i => Object.hasOwn(i, 'expireAfterSeconds')).map(i => ({
      name: i.name, key: i.key, expireAfterSeconds: i.expireAfterSeconds,
      removable: i.name !== '*' && !i.unique && Object.keys(i.key).length === 1 && [1, -1].includes(i.key[field])
    }));
    const indexed = indexes.some(i => i.name === expected && Object.keys(i.key).length === 2 &&
      Object.keys(i.key)[0] === 'status' && i.key.status === 1 && i.key[field] === 1 &&
      !i.hidden && !i.unique && !i.sparse && !i.partialFilterExpression && !Object.hasOwn(i, 'expireAfterSeconds'));
    return { collection: name, indexed, ttlIndexes };
  }

  async function assertSafe(db) {
    const info = await inspect(db);
    if (info.ttlIndexes.length) {
      throw new Error('Unsafe TTL indexes on ' + name + '. Inspect with npm run db:stage -- ' + stage + ' --ttl-only');
    }
    return info;
  }

  // This repair must also work before admin-wallet settlement. It never
  // assigns dates, runs workers, or modifies the other collection.
  async function ttlOnly(db, apply = false) {
    let info = await inspect(db);
    const removed = [];
    if (apply) {
      const manual = info.ttlIndexes.filter(i => !i.removable);
      if (manual.length) {
        throw new Error('Manual TTL index review required on ' + name + ': ' + manual.map(i => i.name).join(', '));
      }
      for (const index of info.ttlIndexes) {
        await db.collection(name).dropIndex(index.name);
        removed.push(index.name);
      }
      info = await assertSafe(db);
    }
    return { ...info, removed, invalid: info.ttlIndexes.length, enforced: !info.ttlIndexes.length };
  }

  async function audit(db, apply, filter, backfill) {
    let removed = [];
    if (apply) {
      ({ removed } = await ttlOnly(db, true));
      await db.collection(name).createIndex(key);
      if (!(await assertSafe(db)).indexed) throw new Error('Review the deadline index on ' + name);
      await backfill();
    }
    const info = await inspect(db);
    const missingDeadlines = await db.collection(name).countDocuments({ ...filter, [field]: { $not: { $type: 'date' } } });
    const invalid = missingDeadlines + info.ttlIndexes.length;
    return { ...info, removed, missingDeadlines, invalid, enforced: info.indexed && !invalid };
  }

  return { inspect, assertSafe, ttlOnly, audit };
}

module.exports = {
  rewards: protect(Pickup, 'collectBy', 5),
  reservations: protect(Reservation, 'expiresAt', 6)
};

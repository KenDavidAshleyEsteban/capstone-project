const fields = ['balance', 'lifetimeEarned', 'lifetimeSpent'];

function assertTotals(wallet) {
  if (wallet && (!fields.every(k => Number.isSafeInteger(wallet[k]) && wallet[k] >= 0) ||
      wallet.balance !== wallet.lifetimeEarned - wallet.lifetimeSpent)) {
    throw Object.assign(new Error('Invalid wallet totals. Reconcile the ledger before continuing.'), { status: 409 });
  }
}

// MongoDB also checks direct updates, including $inc and bulk writes.
const money = { bsonType: ['double', 'long', 'int'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 };
const rule = { $and: [
  { $jsonSchema: { bsonType: 'object', required: fields, properties: Object.fromEntries(fields.map(k => [k, money])) } },
  { $expr: { $cond: [
    { $and: fields.map(k => ({ $isNumber: '$' + k })) },
    { $eq: ['$balance', { $subtract: ['$lifetimeEarned', '$lifetimeSpent'] }] }, false
  ] } }
] };

function hasRule(validator) {
  return JSON.stringify(validator) === JSON.stringify(rule) ||
    (Array.isArray(validator.$and) && validator.$and.some(hasRule));
}

async function audit(db, apply = false) {
  const name = 'storeloyaltywallets';
  const info = await db.listCollections({ name }).next();
  const invalid = await db.collection(name).countDocuments({ $nor: [rule] });
  if (invalid && apply) throw new Error('Invalid wallet totals in ' + invalid + ' records. No changes applied.');
  const previous = info?.options?.validator || {};
  const installed = hasRule(previous);
  if (apply) {
    const validator = installed || !Object.keys(previous).length ? (installed ? previous : rule) : { $and: [previous, rule] };
    const options = { validator, validationAction: 'error', validationLevel: 'strict' };
    if (info) await db.command({ collMod: name, ...options });
    else await db.createCollection(name, options);
    return audit(db);
  }
  return { invalid, enforced: installed && info.options.validationLevel !== 'off' &&
    info.options.validationLevel !== 'moderate' && info.options.validationAction !== 'warn' };
}

module.exports = { assertTotals, audit };

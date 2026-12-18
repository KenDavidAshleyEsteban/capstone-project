const options = { name: 'single_admin', unique: true, partialFilterExpression: { role: 'admin' } };

async function audit(db, apply = false) {
  const users = db.collection('users');
  const admins = await users.countDocuments({ role: 'admin' });
  const invalid = Math.max(0, admins - 1);
  if (apply && invalid) throw new Error('Multiple administrators exist. Review their roles before creating the index.');
  const exists = await db.listCollections({ name: 'users' }).hasNext();
  const indexes = exists ? await users.indexes() : [];
  const enforced = indexes.some(index => index.unique && index.key.role === 1 &&
    Object.keys(index.key).length === 1 && index.partialFilterExpression?.role === 'admin' &&
    Object.keys(index.partialFilterExpression).length === 1);
  if (apply && !enforced) {
    await users.createIndex({ role: 1 }, options);
    return audit(db);
  }
  return { admins, invalid, enforced };
}
module.exports = { options, audit };

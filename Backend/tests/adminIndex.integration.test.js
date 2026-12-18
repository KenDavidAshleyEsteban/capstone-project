const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const { audit } = require('../utils/adminIndex');

test('MongoDB rejects concurrent admin inserts and role changes without removing legacy admins', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  const dbName = 'admin_index_test_' + process.pid;
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  t.after(async () => {
    if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await User.init();
  const db = mongoose.connection.db;
  const data = i => ({ username: 'Test ' + i, email: i + '@test.invalid', password: 'test-password', role: 'admin' });
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => User.create(data(i))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.reason?.code === 11000).length, 5);
  const buyer = await User.create({ ...data(7), role: 'buyer' });
  await assert.rejects(User.updateOne({ _id: buyer._id }, { role: 'admin' }), { code: 11000 });
  assert.equal((await audit(db)).enforced, true);
  await User.collection.dropIndex('single_admin');
  await User.collection.insertOne(data(8));
  await assert.rejects(audit(db, true), /Multiple administrators/);
  assert.equal(await User.countDocuments({ role: 'admin' }), 2);
  await User.updateOne({ email: data(8).email }, { role: 'buyer' });
  assert.deepEqual(await audit(db, true), { admins: 1, invalid: 0, enforced: true });
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const mongoose = require('mongoose');

test('upgrade commands verify each stage and never migrate a later tier implicitly', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  const dbName = 'gunpla_upgrade_test_' + process.pid + '_' + Date.now();
  const uri = process.env.TEST_MONGODB_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, '$1/' + dbName);
  assert.ok(uri.split('?')[0].endsWith('/' + dbName));
  const env = { ...process.env, MONGODB_URI: uri, PORT: '0' };
  const run = async (...args) => {
    const result = await exec(process.execPath, args, {
      cwd: path.resolve(__dirname, '..'), env, windowsHide: true, timeout: 20000
    });
    return JSON.parse(result.stdout);
  };
  const stage = (...args) => run('scripts/database-stage.cjs', ...args);
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  const db = mongoose.connection.db;
  const seller = new mongoose.Types.ObjectId();
  const storeId = String(seller);
  await db.collection('users').insertOne({ _id: seller, role: 'seller', isVerified: true });
  await db.collection('products').insertMany([{ id: 'public', storeId }, { id: 'hidden', storeId: 'legacy' }]);
  const holds = db.collection('reservations');
  const rewards = db.collection('rewardredemptions');
  await holds.insertOne({ id: 'hold', storeId, status: 'Reserved' });
  await rewards.insertOne({ id: 'pickup', storeId, status: 'Ready for pickup' });
  await assert.rejects(run('server.js'), /stage 2 first/);
  await assert.rejects(stage('8', '--apply'), /stage 2 first/);
  assert.equal(await db.listCollections({ name: 'storeloyaltywallets' }).hasNext(), false);
  // Stage 1 can settle older rewards. The index-only operation must be
  // available even while those pickups still block a normal upgrade.
  await rewards.createIndex({ collectBy: 1 }, { name: 'cleanup', expireAfterSeconds: 0 });
  await holds.createIndex({ expiresAt: 1 }, { name: 'cleanup', expireAfterSeconds: 0 });
  await assert.rejects(run('server.js'), /Unsafe TTL indexes/);
  await assert.rejects(run('scripts/admin-wallets.cjs', '--settle-due'), /Unsafe TTL indexes/);
  await assert.rejects(stage('5', '--ttl-only'), error => {
    assert.equal(JSON.parse(error.stdout).ttlIndexes[0].name, 'cleanup');
    return error.code === 1;
  });
  assert.equal(await rewards.indexExists('cleanup'), true);
  await assert.rejects(stage('4', '--ttl-only', '--apply'), /Use npm run/);
  assert.deepEqual((await stage('5', '--ttl-only', '--apply')).removed, ['cleanup']);
  assert.equal((await stage('5', '--ttl-only')).enforced, true);
  assert.equal(await holds.indexExists('cleanup'), true);
  assert.deepEqual((await stage('6', '--ttl-only', '--apply')).removed, ['cleanup']);
  assert.equal((await stage('6', '--ttl-only')).enforced, true);
  assert.equal((await rewards.findOne()).collectBy, undefined);
  assert.equal((await holds.findOne()).expiresAt, undefined);
  assert.equal(await db.listCollections({ name: 'storeloyaltywallets' }).hasNext(), false);
  await assert.rejects(stage('6', '--apply'), /stage 2 first/);
  const admin = await run('scripts/admin-wallets.cjs');
  assert.deepEqual(admin.destinations, {});
  assert.deepEqual(admin.outstanding, []);
  for (const number of ['2', '3', '4', '5', '6', '8']) {
    if (number === '8') {
      // Step 7 is a query change. Exercise both public feeds before stage 8.
      server = require('../app').listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      for (const suffix of ['', '/stock']) {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/products' + suffix);
        const data = await res.json();
        assert.deepEqual((data.products || data).map(row => row.id), ['public']);
      }
    }
    assert.equal((await stage(number, '--apply')).enforced, true);
    const check = await stage(number);
    assert.equal(check.enforced, true);
    assert.equal(check.invalid, 0);
    assert.equal(Boolean((await rewards.findOne({})).collectBy), Number(number) >= 5);
    assert.equal(Boolean((await holds.findOne({})).expiresAt), Number(number) >= 6);
    assert.equal(await db.listCollections({ name: 'reconciliationcases' }).hasNext(), number === '8');
  }
  await require('../utils/databaseStages').verifyEarlier(db);
  await holds.createIndex({ expiresAt: 1 }, { name: 'cleanup', expireAfterSeconds: 3600 });
  await assert.rejects(run('server.js'), /Unsafe TTL indexes on reservations/);
  await assert.rejects(stage('8', '--apply'), /stage 6 first/);
  assert.equal(await holds.indexExists('cleanup'), true);
  assert.deepEqual((await stage('6', '--apply')).removed, ['cleanup']);
  await require('../utils/databaseStages').verifyEarlier(db);
});

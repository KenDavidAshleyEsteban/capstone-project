const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Store = require('../models/Store');

test('store directory requires seller creation and enforces verified ownership with revision checks', { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.JWT_SECRET = 'isolated-store-directory-test-secret';
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: `gunpla_stores_test_${Date.now()}_${process.pid}` });
  await Store.init();
  const [buyer, other, seller, admin, pending] = await Promise.all(['buyer', 'buyer', 'seller', 'admin', 'seller'].map((role, i) => User.create({
    username: `Directory ${i}`, email: `directory-${i}@test.invalid`, password: 'fixture-hash', role, isVerified: i !== 4
  })));
  server = require('../app').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const api = async (path = '', user, method = 'GET', body, claims = {}) => {
    const token = user && jwt.sign({ id: String(user._id), role: user.role, ...claims }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/stores${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const details = {
    name: 'Buyer-entered hobby shop', location: 'Stall 4, Test Building, Sample Street', city: 'Baguio City', barangay: 'Sample Barangay',
    description: 'A community shop entered by a buyer.', specialties: ['HG', 'Tools'], contactPhone: '+63 912 345 6789',
    contactEmail: 'shop@test.invalid', website: 'https://example.com/shop', hours: 'Monday–Saturday, 9 AM–6 PM', coordinates: [16.41, 120.59]
  };
  let entry;

  await t.test('the public directory has no seeded examples and returns no account-private data', async () => {
    const empty = await api();
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data, []);
    assert.match(empty.headers.get('cache-control'), /no-store/);
    assert.equal((await api('', null, 'POST', details)).status, 401);
    assert.equal((await api('', pending, 'POST', details)).status, 403);
    assert.equal((await api('', buyer, 'POST', details)).status, 403);
    assert.equal((await api('', buyer, 'POST', details, { role: 'admin' })).status, 403);
    assert.equal((await api('', seller, 'POST', { ...details, ownerId: String(other._id) })).status, 400);
    assert.equal((await api('', seller, 'POST', { ...details, coordinates: [99, 120] })).status, 400);
    assert.equal(await Store.countDocuments(), 0);
  });

  await t.test('existing buyer-owned listings remain public and respect ownership', async () => {
    await Store.create({ ...details, ownerId: buyer._id });
    [entry] = (await api()).data;
    assert.match(entry.id, /^store-/);
    assert.equal(entry.ownerId, String(buyer._id));
    assert.equal(entry.revision, 0);
    for (const [key, value] of Object.entries(details)) assert.deepEqual(entry[key], value);
    assert.equal((await User.findById(buyer._id)).role, 'buyer');
    assert.equal((await Store.findOne({ id: entry.id })).location, details.location);
    assert.deepEqual((await api()).data, [entry]);
    assert.ok(!('_id' in entry) && !('email' in entry) && !('password' in entry));
    assert.equal((await api(`/${entry.id}`, other, 'PUT', { ...details, expectedRevision: 0 }, { role: 'admin' })).status, 403);
    assert.equal((await api(`/${entry.id}`, other, 'DELETE', { expectedRevision: 0 }, { role: 'admin' })).status, 403);
    assert.equal((await api('/invalid-id', buyer, 'DELETE', { expectedRevision: 0 })).status, 404);
  });

  await t.test('concurrent edits preserve one revision and stale deletion cannot remove new details', async () => {
    assert.equal((await api(`/${entry.id}`, buyer, 'PUT', details)).status, 400);
    const edits = await Promise.all(['First edit', 'Second edit'].map((name) => api(`/${entry.id}`, buyer, 'PUT', { ...details, name, expectedRevision: 0 })));
    assert.deepEqual(edits.map((item) => item.status).sort(), [200, 409]);
    entry = edits.find((item) => item.status === 200).data;
    assert.equal(entry.revision, 1);
    assert.equal((await api(`/${entry.id}`, buyer, 'DELETE', { expectedRevision: 0 })).status, 409);
    assert.equal((await Store.findOne({ id: entry.id })).name, entry.name);
    assert.equal((await api(`/${entry.id}`, buyer, 'PUT', { ...details, expectedRevision: 1, ownerId: String(other._id) })).status, 400);
    const changed = await api(`/${entry.id}`, admin, 'PUT', { ...details, coordinates: null, expectedRevision: 1 });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.coordinates, null);
    assert.equal(changed.data.ownerId, String(buyer._id));
    assert.equal(changed.data.revision, 2);
    assert.equal((await api(`/${entry.id}`, buyer, 'DELETE', { expectedRevision: 2 })).status, 200);
    assert.deepEqual((await api()).data, []);
    assert.equal((await api(`/${entry.id}`, buyer, 'DELETE', { expectedRevision: 2 })).status, 404);
  });

  await t.test('only verified seller sessions can publish and demoted admins lose elevated management', async () => {
    const staleBuyerClaim = { role: 'buyer' };
    assert.deepEqual((await api('/permissions', seller)).data, { canAdd: true, canManageAll: false });
    assert.deepEqual((await api('/permissions', seller, 'GET', undefined, staleBuyerClaim)).data, { canAdd: false, canManageAll: false });
    assert.equal((await api('', seller, 'POST', details, staleBuyerClaim)).status, 403);
    const saved = await api('', seller, 'POST', { ...details, coordinates: null });
    assert.equal(saved.status, 201);
    assert.deepEqual((await api('/permissions', admin)).data, { canAdd: false, canManageAll: true });
    assert.equal((await api('', admin, 'POST', { ...details, name: 'Admin listing' })).status, 403);
    await User.updateOne({ _id: admin._id }, { $set: { role: 'buyer' } });
    assert.equal((await api('', admin, 'POST', details)).status, 403);
    assert.equal((await api(`/${saved.data.id}`, admin, 'DELETE', { expectedRevision: 0 })).status, 403);
    await User.updateOne({ _id: seller._id }, { $set: { role: 'buyer' } });
    assert.equal((await api('', seller, 'POST', details)).status, 403);
    await User.updateOne({ _id: seller._id }, { $set: { isVerified: false } });
    assert.equal((await api(`/${saved.data.id}`, seller, 'PUT', { ...details, expectedRevision: 0 })).status, 403);
    assert.equal(await Store.countDocuments(), 1);
  });
});

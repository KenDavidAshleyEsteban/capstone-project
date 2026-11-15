const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateStore, validateRevision, publicStore } = require('../utils/storeValidation');

const details = { name: 'Community Hobby Shop', location: 'Stall 4, Test Building', city: 'Baguio City' };

test('store details require a name, full address and city and normalize optional values', () => {
  const store = validateStore({ ...details, name: ' Community Hobby Shop ', specialties: [' HG ', 'Tools', 'HG', ' '], website: 'https://example.com' });
  assert.equal(store.name, details.name);
  assert.deepEqual(store.specialties, ['HG', 'Tools']);
  assert.equal(store.website, 'https://example.com/');
  assert.equal(store.coordinates, null);
  assert.equal(store.contactEmail, '');
  for (const field of ['name', 'location', 'city']) {
    assert.throws(() => validateStore({ ...details, [field]: ' ' }), { status: 400, field });
  }
});

test('store validation rejects forged ownership, malformed contacts and oversized details', () => {
  for (const patch of [{ ownerId: 'other' }, { revision: 0 }, { id: 'store-forged' }, { rating: 5 },
    { name: 'x'.repeat(121) }, { location: 'x'.repeat(301) }, { city: 'x'.repeat(101) },
    { description: 'x'.repeat(1001) }, { specialties: Array(11).fill('HG') },
    { specialties: ['x'.repeat(41)] }, { specialties: [4] }, { specialties: 'HG' },
    { contactEmail: 'broken' }, { contactEmail: 'a@<b>.com' }, { contactPhone: '1234' },
    { contactPhone: 'tel:09123456789' }, { website: 'javascript:alert(1)' },
    { website: 'file:///tmp/shop' }, { website: 'https://user:password@example.com/' }]) {
    assert.throws(() => validateStore({ ...details, ...patch }), { status: 400 });
  }
  assert.throws(() => validateStore([]), { status: 400 });
  assert.throws(() => validateStore(null), { status: 400 });
});

test('coordinates accept numeric geographic limits and reject partial or coercible coordinates', () => {
  assert.deepEqual(validateStore({ ...details, coordinates: [0, 0] }).coordinates, [0, 0]);
  assert.deepEqual(validateStore({ ...details, coordinates: [-90, 180] }).coordinates, [-90, 180]);
  for (const coordinates of [[16], [16, 120, 1], ['16', 120], [null, 120], [NaN, 120], [Infinity, 120], [91, 120], [16, -181], '16,120']) {
    assert.throws(() => validateStore({ ...details, coordinates }), { status: 400, field: 'coordinates' });
  }
});

test('edits and deletion require a current revision and public records expose only directory fields', () => {
  for (const expectedRevision of [undefined, null, -1, 1.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateStore({ ...details, expectedRevision }, true), { status: 400, field: 'expectedRevision' });
    assert.throws(() => validateRevision({ expectedRevision }), { status: 400 });
  }
  assert.equal(validateRevision({ expectedRevision: 0 }), 0);
  const data = validateStore({ ...details, expectedRevision: 0 }, true);
  assert.ok(!('expectedRevision' in data));
  const record = publicStore({ ...data, id: 'store-test', ownerId: 'owner-test', revision: 3, __v: 1, _id: 'private-id' });
  assert.equal(record.ownerId, 'owner-test');
  assert.equal(record.revision, 3);
  assert.ok(!('_id' in record));
  assert.ok(!('__v' in record));
});

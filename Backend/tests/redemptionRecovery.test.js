const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../../Frontend/js/buyer-workflows.js'), 'utf8');
const offer = { id: 'decal', storeId: 'a'.repeat(24), revision: 2 };

function setup() {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  };
  function open(fetch, id = 'buyer-A', api = '/api') {
    const window = {};
    vm.runInNewContext(source, { window, fetch, localStorage: storage, crypto, AbortSignal });
    const account = { id, token: 'private-token' };
    return window.GUNPLA_BUYER.create({ api, account, getAccount: () => account });
  }
  return { open, storage, data };
}

test('write before sending, isolate buyers and API origins, and block debits while status is unavailable', async () => {
  const { open, data } = setup();
  let attempts = 0;
  const client = open(async (url, options) => {
    attempts++;
    assert.equal(options.method, 'POST');
    const pending = JSON.parse([...data.values()][0]);
    assert.deepEqual(pending, [JSON.parse(options.body)]);
    assert.ok(![...data.values()][0].includes('private-token'));
    throw new Error('Interrupted');
  });
  await assert.rejects(client.redeem(offer), /Interrupted/);
  assert.equal(open(null, 'buyer-B').pendingRedemptions().length, 0);
  assert.equal(open(null, 'buyer-A', 'https://other.invalid/api').pendingRedemptions().length, 0);
  const [row] = client.pendingRedemptions();
  const reopened = open(async (url, options) => {
    assert.equal(url, '/api/buyer/redemptions/by-request/' + row.requestId);
    assert.notEqual(options.method, 'POST');
    return Response.json({ message: 'Offline' }, { status: 503 });
  });
  await assert.rejects(reopened.redeem({ ...offer, id: 'another' }), /Offline/);
  assert.equal(reopened.pendingRedemptions()[0].requestId, row.requestId);
  assert.equal(attempts, 1);
});

test('a late commit between the status check and retry returns the original pickup without another POST', async () => {
  const { open, data } = setup();
  const client = open(async () => { throw new Error('Timeout'); });
  await assert.rejects(client.redeem(offer), /Timeout/);
  const [row] = client.pendingRedemptions();
  let checks = 0;
  const retry = open(async (url, options) => {
    assert.notEqual(options.method, 'POST');
    if (!checks++) return Response.json({ code: 'REDEMPTION_NOT_FOUND' }, { status: 404 });
    return Response.json({ redemption: { id: 'original', rewardId: offer.id, storeId: offer.storeId,
      status: 'Ready for pickup', code: 'private-code' }, balance: 40 });
  });
  assert.equal(await retry.checkRedemption(row), null);
  const result = await retry.redeem(offer, row.requestId);
  assert.equal(result.redemption.id, 'original');
  assert.equal(checks, 2);
  assert.ok(![...data.values()][0].includes('private-code'));
  await retry.acknowledgeRedemption(result.requestId);
  assert.equal(data.size, 0);
  await assert.rejects(retry.redeem(offer, row.requestId), /changed/);
});

test('unavailable storage prevents sending; confirmed rejection releases the key', async () => {
  const { open, storage } = setup();
  const store = storage.setItem;
  storage.setItem = () => { throw new Error('Storage full'); };
  let sent = 0;
  const client = open(async () => {
    sent++;
    return Response.json({ message: 'Sold out' }, { status: 409 });
  });
  await assert.rejects(client.redeem(offer), /Storage full/);
  assert.equal(sent, 0);
  storage.setItem = store;
  await assert.rejects(client.redeem(offer), /Sold out/);
  assert.equal(sent, 1);
  assert.equal(client.pendingRedemptions().length, 0);
});

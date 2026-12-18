const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { frontendApiUrl } = require('../config/environment');

const source = fs.readFileSync(path.join(__dirname, '../../Frontend/js/session.js'), 'utf8');

// Exercise the early session request as well as the base URL shared by page scripts.
async function checkApi(page, expected, override, script = source) {
  const window = new EventTarget();
  if (override !== undefined) window.GUNPLA_API_URL = override;
  const location = new URL(page);
  const document = {
    currentScript: { src: new URL('js/session.js', location).href },
    documentElement: { dataset: {} }
  };
  const payload = Buffer.from(JSON.stringify({ id: 'buyer-a', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  const requests = [];
  vm.runInNewContext(script, {
    window, document, location, URL, atob, AbortSignal,
    localStorage: { getItem: key => key === 'token' ? `test.${payload}.test` : null },
    fetch: async url => {
      requests.push(url);
      return { ok: true, status: 200, json: async () => ({ user: { id: 'buyer-a', role: 'buyer' } }) };
    }
  });
  assert.equal(await window.GUNPLA_SESSION.ready, true);
  assert.equal(window.GUNPLA_SESSION.api, expected);
  assert.deepEqual(requests, [`${expected}/auth/session`]);
}

test('Gunpla Hub production domains use Render unless explicitly overridden', async () => {
  const api = 'https://capstone-project-35cd.onrender.com/api';
  await checkApi('https://www.gunplahub.live/login.html', api);
  await checkApi('https://gunplahub.live/', api);
  await checkApi('https://www.gunplahub.live/', 'https://other.example/api', 'https://other.example/api');
});

test('other deployed pages use their own origin regardless of route or port', async () => {
  await checkApi('https://staging.example/store/index.html', 'https://staging.example/api');
  await checkApi('https://shop.example:8443/rewards.html', 'https://shop.example:8443/api');
  await checkApi('http://preview.example:5500/', 'http://preview.example:5500/api');
});

test('local app servers keep their exact host and dynamically assigned port', async () => {
  await checkApi('http://127.0.0.1:5050/login.html', 'http://127.0.0.1:5050/api');
  await checkApi('http://localhost:34879/', 'http://localhost:34879/api');
  await checkApi('http://[::1]:5000/', 'http://[::1]:5000/api');
});

test('file previews and loopback Live Server previews use the development backend', async () => {
  await checkApi('file:///project/Frontend/index.html', 'http://localhost:5000/api');
  await checkApi('http://127.0.0.1:5500/Frontend/', 'http://localhost:5000/api');
  await checkApi('http://localhost:5501/', 'http://localhost:5000/api');
});

test('explicit API base takes precedence over deployed and development defaults', async () => {
  await checkApi('https://shop.example/', 'https://api.example/v1', 'https://api.example/v1/');
  await checkApi('http://localhost:5500/', 'http://localhost:9000/api', 'http://localhost:9000/api');
  await checkApi('https://shop.example/', 'https://shop.example/api', '   ');
});

test('production API configuration requires a public HTTPS base without credentials, queries or fragments', () => {
  assert.equal(frontendApiUrl({}), null);
  for (const value of ['http://api.example/api', '/api', 'https://user@api.example/api', 'https://api.example/api?x=1', 'https://api.example/api#test']) {
    assert.throws(() => frontendApiUrl({ NODE_ENV: 'production', GUNPLA_API_URL: value }), /GUNPLA_API_URL/);
  }
});

test('the Express deployment supplies its optional API override before the first session check', async t => {
  const previous = process.env.GUNPLA_API_URL;
  process.env.GUNPLA_API_URL = 'https://api.example/backend/api/';
  t.after(() => {
    if (previous === undefined) delete process.env.GUNPLA_API_URL;
    else process.env.GUNPLA_API_URL = previous;
  });
  const server = require('../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/js/session.js`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const script = await response.text();
  await checkApi('https://shop.example/', 'https://api.example/backend/api', undefined, script);
  await checkApi('https://shop.example/', 'https://custom.example/api', 'https://custom.example/api', script);
});

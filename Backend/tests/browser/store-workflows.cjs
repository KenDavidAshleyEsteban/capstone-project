const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../../..');
const output = path.join(root, '.tmp/store-workflows', String(Date.now()));
fs.mkdirSync(output, { recursive: true });
const results = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let database, server, browser, socket, call;

async function main() {
  process.env.NODE_ENV = 'test';
  delete process.env.GUNPLA_API_URL;
  process.env.JWT_SECRET = 'isolated-store-browser-test-secret';
  process.env.EMAIL_MODE = 'file';
  process.env.EMAIL_OUTBOX_DIR = path.join(output, 'email-outbox');
  // A separately started, disposable Mongo process is useful on hosts that restrict child-process creation.
  // Always select our unique disposable database, never the application's configured database.
  if (!process.env.STORE_TEST_MONGODB_URI) {
    database = await MongoMemoryServer.create({ binary: {
      version: process.env.MONGOMS_VERSION || '7.0.24',
      downloadDir: path.join(root, '.tmp/mongodb-binaries'),
      ...(process.env.MONGOMS_SYSTEM_BINARY ? { systemBinary: process.env.MONGOMS_SYSTEM_BINARY } : {})
    } });
  }
  await mongoose.connect(process.env.STORE_TEST_MONGODB_URI || database.getUri(), { dbName: `gunpla_store_browser_test_${Date.now()}_${process.pid}` });
  const User = require('../../models/User');
  const Store = require('../../models/Store');
  await Promise.all([User.init(), Store.init()]);
  const password = 'Store-browser-password!';
  const hash = await bcrypt.hash(password, 4);
  const [seller, buyer, admin] = await Promise.all(['seller', 'buyer', 'admin'].map(role => User.create({
    username: `Store Browser ${role}`, email: `store-browser-${role}@test.invalid`,
    password: hash, role, storeName: role === 'seller' ? 'Browser Seller Shop' : undefined, isVerified: true
  })));
  server = require('../../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (route, token, method = 'GET', body) => {
    const response = await fetch(`${base}/api${route}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  for (const account of [seller, buyer, admin]) {
    const login = await api('/auth/login', null, 'POST', { email: account.email, password });
    assert.equal(login.status, 200);
    account.token = login.data.token;
  }

  let debugUrl = process.env.STORE_TEST_BROWSER_DEBUG_URL;
  if (!debugUrl) {
    const executable = process.env.BROWSER_PATH || [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      '/usr/bin/chromium', '/usr/bin/google-chrome'
    ].find(file => fs.existsSync(file));
    if (!executable) throw new Error('Set BROWSER_PATH to an installed Chromium, Chrome, or Edge executable.');
    const profile = path.join(output, 'browser-profile');
    browser = spawn(executable, ['--headless', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let attempt = 0; !fs.existsSync(portFile) && attempt < 100; attempt++) await pause(100);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    debugUrl = `http://127.0.0.1:${port}`;
  }
  // Only point this override at a dedicated disposable browser; cleanup closes it.
  const targets = await (await fetch(`${debugUrl}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const exceptions = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (pending.has(message.id)) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(request.timer);
      message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  });
  call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Browser command timed out: ${method}`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const value = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  };
  const waitFor = async (expression, description) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        if (!/context was destroyed|cannot find context/i.test(error.message)) throw error;
      }
      await pause(100);
    }
    throw new Error(`Timed out: ${description}. Page: ${await evaluate('document.body.innerText.slice(-2200)')}`);
  };
  const navigate = async page => {
    await call('Page.navigate', { url: `${base}/${page}` });
    await waitFor(`location.pathname + location.search === ${JSON.stringify('/' + page)} && document.readyState === 'complete' && Boolean(document.querySelector('#app > *, #mainContent'))`, page);
  };
  const sellerStores = 'seller-dashboard.html?view=stores';
  const sellerDashboard = `location.pathname === '/seller-dashboard.html' && !location.search && Boolean(document.querySelector('#sellerStock'))`;
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const openAddForm = async (selector = '#addStoreBtn') => {
    await click(selector);
    await waitFor(`Boolean(document.querySelector('#storeForm'))`, 'store creation form');
  };
  const fill = values => evaluate(`(() => {
    const form = document.querySelector('#storeForm');
    for (const [key,value] of Object.entries(${JSON.stringify(values)})) {
      const input = form.elements.namedItem(key);
      if (!input) throw new Error('Missing store field: '+key);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
  const login = async account => {
    await navigate('login.html');
    await evaluate(`document.querySelector('#loginEmail').value=${JSON.stringify(account.email)}; document.querySelector('#loginPassword').value=${JSON.stringify(password)}; document.querySelector('#loginForm').requestSubmit();`);
    await waitFor(account.role === 'seller' ? sellerDashboard : `document.querySelector('#modalBody')?.textContent.toLowerCase().includes('login successful')`, 'successful browser login');
  };
  const logout = async () => {
    await click('#logoutBtn');
    await waitFor(`!localStorage.getItem('token') && !localStorage.getItem('gunpla.account.v1') && Boolean(document.querySelector('.login-chip[href="login.html"]'))`, 'logout');
  };
  const screenshot = async name => {
    const data = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(output, `${name}.png`), Buffer.from(data.data, 'base64'));
  };
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['*://*.tile.openstreetmap.org/*', '*://tile.openstreetmap.org/*'] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  await login(admin);
  await navigate('admin-dashboard.html');
  await waitFor(`!document.querySelector('#videoReviewLink').hidden`, 'admin workspace links');
  for (const [width, height] of [[320, 700], [390, 900], [768, 900], [844, 390], [1024, 900], [1440, 900]]) {
    const mobile = width <= 844;
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    const visibleLinks = `Array.from(document.querySelectorAll('.sidebar nav a')).filter(link => link.getClientRects().length)`;
    if (mobile) {
      assert.equal(await evaluate(`${visibleLinks}.length`), 0, `Workspace menu should start collapsed at ${width}px`);
      if (width === 320) await screenshot('admin-menu-closed-320');
      await click('#workspaceMenuToggle');
      assert.equal(await evaluate(`document.querySelector('#workspaceMenuToggle').getAttribute('aria-expanded')`), 'true');
      assert.ok(await evaluate(`${visibleLinks}.every(link => { const rect = link.getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 44; })`));
      assert.ok(await evaluate(`document.querySelector('#logoutBtn').getBoundingClientRect().bottom <= innerHeight`), `Sign out should fit at ${width}x${height}`);
    } else {
      assert.equal(await evaluate(`document.querySelector('#workspaceMenuToggle').getClientRects().length`), 0);
    }
    assert.equal(await evaluate(`${visibleLinks}.length`), 5);
    assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth`), false);
    await screenshot(`admin-menu-${width}`);
    if (mobile) {
      await evaluate(`document.querySelector('#videoReviewLink').focus()`);
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      assert.equal(await evaluate(`${visibleLinks}.length`), 0);
      assert.equal(await evaluate(`document.activeElement.id`), 'workspaceMenuToggle');
    }
    if (width === 320) {
      await evaluate('window.scrollTo(0, 220)');
      await waitFor('window.scrollY >= 100', 'catalog scrolled on a phone');
      assert.equal(await evaluate(`(() => {
        const toggle = document.querySelector('#workspaceMenuToggle');
        const { left, top, width, height } = toggle.getBoundingClientRect();
        return toggle.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      })()`), true, 'Workspace menu must stay reachable while scrolling the catalog');
      const scrollY = await evaluate('window.scrollY');
      await click('#workspaceMenuToggle');
      assert.equal(await evaluate('window.scrollY'), scrollY);
      await click('#mainContent');
      assert.equal(await evaluate(`${visibleLinks}.length`), 0, 'Clicking outside dismisses the workspace menu');
      await evaluate('window.scrollTo(0, 0)');
    }
  }
  results.push({ check: 'Admin navigation fits phones and tablets, opens on demand, and stays visible on desktop', passed: true });

  await navigate('store.html');
  await waitFor(`document.querySelector('#stores').getAttribute('aria-busy') === 'false'`, 'directory loaded for admin');
  assert.equal(await evaluate(`document.querySelectorAll('.store-contribute, #addStoreBtn, [data-store-add], #storeForm').length`), 0);
  assert.equal((await api('/stores', admin.token, 'POST', { name: 'Admin Shop', location: 'Test Road', city: 'Baguio City' })).status, 403);
  results.push({ check: 'Store creation is only available to sellers', passed: true });
  await logout();

  await login(seller);
  await navigate(sellerStores);
  await waitFor(`Boolean(document.querySelector('#addStoreBtn'))`, 'seller store creation control');
  await openAddForm();
  await fill({ name: 'Former Seller Shop', location: 'Test Road', city: 'Baguio City' });
  await User.updateOne({ _id: seller._id }, { $set: { role: 'buyer' } });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelector('#storeActionStatus').textContent.includes('Only sellers can add stores')`, 'open form rejected after role change');
  assert.equal(await evaluate(`document.querySelectorAll('#addStoreBtn, [data-store-add], #storeForm').length`), 0);
  await navigate('login.html');
  await navigate('store.html');
  await waitFor(`document.querySelector('#storeResults')?.textContent.includes('0')`, 'directory for demoted account');
  assert.equal(await evaluate(`document.querySelectorAll('.store-contribute, #addStoreBtn, [data-store-add]').length`), 0,
    'An account changed to buyer must lose Add a store even with an active seller login');
  results.push({ check: 'A role change to buyer removes store creation controls and API access', passed: true });

  await User.updateOne({ _id: seller._id }, { $set: { role: 'seller' } });
  await navigate(sellerStores);
  await waitFor(`Boolean(document.querySelector('#addStoreBtn'))`, 'restored seller store creation control');
  await User.updateOne({ _id: seller._id }, { $set: { role: 'buyer' } });
  await click('#addStoreBtn');
  await waitFor(`!document.querySelector('.store-contribute, [data-store-add], #storeForm')`, 'click rechecks permissions before opening the form');
  results.push({ check: 'A stale launch control cannot open the form after demotion', passed: true });

  await User.updateOne({ _id: seller._id }, { $set: { role: 'seller' } });
  await navigate(sellerStores);
  await waitFor(`Boolean(document.querySelector('#addStoreBtn'))`, 'seller store creation control before focus check');
  await openAddForm();
  await User.updateOne({ _id: seller._id }, { $set: { role: 'buyer' } });
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor(`!document.querySelector('.store-contribute, [data-store-add], #storeForm')`, 'focused directory hides store creation after demotion');
  assert.equal(await evaluate('document.activeElement.id'), 'storeSearch');
  results.push({ check: 'Returning to an open directory removes a buyer’s stale store creation controls and draft', passed: true });
  await logout();
  await User.updateOne({ _id: seller._id }, { $set: { role: 'seller' } });

  await navigate('store.html');
  await waitFor(`document.querySelector('#storeResults')?.textContent.includes('0')`, 'empty saved directory');
  assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), 0);
  assert.equal(await evaluate(`document.body.textContent.includes('Mecha Corner Baguio') || document.body.textContent.includes('Runner Gate Hobby') || document.body.textContent.includes('North Build Station') || document.body.textContent.includes('Baguio Gundams Hobby Shop')`), false);
  assert.equal((await api('/stores')).data.length, 0);
  results.push({ check: 'Public directory starts empty without hardcoded example shops', passed: true });

  await login(buyer);
  await navigate('store.html');
  await waitFor(`document.querySelector('#storeResults')?.textContent.includes('0')`, 'empty directory for buyer');
  assert.equal(await evaluate(`document.querySelectorAll('.store-contribute, #addStoreBtn, [data-store-add]').length`), 0);
  assert.equal((await api('/stores', buyer.token, 'POST', { name: 'Buyer Shop', location: 'Test Road', city: 'Baguio City' })).status, 403);
  results.push({ check: 'Buyers can browse the directory and cannot add stores through the page or API', passed: true });

  await User.updateOne({ _id: buyer._id }, { $set: { role: 'seller' } });
  try {
    await call('Page.navigate', { url: `${base}/store.html` });
    await waitFor(sellerDashboard, 'promoted account sent to seller dashboard with its existing token');
    await navigate(sellerStores);
    await waitFor(`document.querySelector('#stores').getAttribute('aria-busy') === 'false'`, 'listings loaded for promoted account');
    await evaluate(`document.querySelector('#addStoreBtn')?.click()`);
    assert.equal(await evaluate(`document.querySelector('#storeEditorTitle')?.textContent ?? null`), null,
      'The signed-in buyer interface must never open the Add a store form');
    assert.equal(await evaluate(`document.querySelectorAll('.store-contribute, #addStoreBtn, [data-store-add]').length`), 0);
  } finally {
    await User.updateOne({ _id: buyer._id }, { $set: { role: 'buyer' } });
  }
  results.push({ check: 'A buyer session cannot open store creation after the account role changes', passed: true });

  await Store.create({ name: 'Existing Buyer Shop', location: '1 Test Road', city: 'Baguio City', ownerId: buyer._id });
  await navigate('store.html');
  await waitFor(`Boolean(document.querySelector('.store-edit-btn'))`, 'existing buyer listing');
  await click('.store-edit-btn');
  await click('#cancelStoreEditor');
  assert.equal(await evaluate('document.activeElement.id'), 'storeSearch');
  await click('.store-edit-btn');
  await fill({ name: 'Updated Buyer Shop' });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelector('.store-card h3')?.textContent === 'Updated Buyer Shop'`, 'updated buyer listing');
  await click('.store-delete-btn');
  await click('.store-delete-yes');
  await waitFor(`document.querySelector('#storeResults')?.textContent.includes('0')`, 'deleted buyer listing');
  results.push({ check: 'Buyers can still edit and remove their existing store listings', passed: true });
  await logout();

  await login(seller);
  await navigate(sellerStores);
  await waitFor(`Boolean(document.querySelector('[data-store-add]'))`, 'seller first-store creation control');
  await openAddForm('[data-store-add]');
  const pressMapKey = async (key, windowsVirtualKeyCode) => {
    assert.equal(await evaluate('document.activeElement.id'), 'storeMap');
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
    }
  };
  const draftCoordinates = () => evaluate(`['latitude', 'longitude'].map(name => document.querySelector('#storeForm').elements[name].value)`);
  await click('#pickStoreLocation');
  await pressMapKey('Enter', 13);
  await waitFor(`document.activeElement === document.querySelector('#storeForm').elements.latitude`, 'focus returns to the selected latitude');
  const picked = await draftCoordinates();
  // The empty directory opens at Baguio. Allow for Leaflet rounding to map pixels.
  assert.ok(Math.abs(Number(picked[0]) - 16.412) < 0.0002 && Math.abs(Number(picked[1]) - 120.596) < 0.0002, 'Enter selects the map center');
  await click('#pickStoreLocation');
  await pressMapKey('Escape', 27);
  await waitFor(`document.activeElement.id === 'pickStoreLocation' && !document.querySelector('#storeMap.is-picking')`, 'Escape returns to the pin picker');
  assert.deepEqual(await draftCoordinates(), picked, 'Escape keeps the previous pin');
  await click('#clearStoreLocation');
  assert.deepEqual(await draftCoordinates(), ['', ''], 'Clear the draft before testing pointer placement');
  results.push({ check: 'Enter selects the map center and Escape preserves the draft pin and restores keyboard focus', passed: true });

  await click('#pickStoreLocation');
  const point = await evaluate(`(() => { const rect=document.querySelector('#storeMap').getBoundingClientRect(); return {x:rect.left+rect.width*.6,y:rect.top+rect.height*.5}; })()`);
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await waitFor(`Boolean(document.querySelector('#storeForm').elements.latitude.value && document.querySelector('#storeForm').elements.longitude.value)`, 'map pointer populates coordinate fields');
  await click('#clearStoreLocation');
  assert.equal(await evaluate(`document.querySelector('#storeForm').elements.latitude.value + document.querySelector('#storeForm').elements.longitude.value`), '');
  results.push({ check: 'Map picker writes paired coordinates and Clear pin removes the draft location', passed: true });
  const details = {
    name: 'Browser Hobby Shop', location: 'Stall 12, Test Arcade, Session Road', barangay: 'Session', city: 'Baguio City',
    description: '<img src=x onerror="window.storeXss=true"> Kits & supplies for local builders.',
    specialties: 'Gunpla, Tools', contactPhone: '+63 917 123 4567', contactEmail: 'shop@test.invalid',
    website: 'https://example.com/hobby', hours: 'Monday–Saturday, 10 AM–7 PM',
    latitude: '16.412', longitude: '120.596'
  };
  await fill({ ...details, longitude: '' });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  assert.equal((await api('/stores')).data.length, 0);
  assert.equal(await evaluate(`document.querySelector('#storeForm').elements.latitude.validity.valid`), false);
  await fill({ longitude: details.longitude });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelectorAll('.store-card').length === 1 && document.querySelector('.store-card h3')?.textContent === 'Browser Hobby Shop'`, 'saved store card');
  let saved = (await api('/stores')).data[0];
  assert.equal(saved.ownerId, String(seller._id));
  for (const key of ['name', 'location', 'city', 'barangay', 'description', 'contactPhone', 'contactEmail', 'website', 'hours']) assert.equal(saved[key], details[key], `Persisted ${key}`);
  assert.deepEqual(saved.specialties, ['Gunpla', 'Tools']);
  assert.deepEqual(saved.coordinates, [16.412, 120.596]);
  assert.equal(await evaluate(`Boolean(window.storeXss || document.querySelector('.store-card img'))`), false);
  assert.ok(await evaluate(`document.querySelector('.store-card').textContent.includes('<img src=x')`));
  assert.equal(await evaluate(`document.querySelectorAll('#storeMap .leaflet-marker-icon').length`), 1);
  results.push({ check: 'Seller form persists full store details and pin; submitted HTML renders as text', passed: true });

  await navigate(sellerStores);
  await waitFor(`document.querySelector('.store-card h3')?.textContent === 'Browser Hobby Shop'`, 'store survives page reload');
  await evaluate(`document.querySelector('#storeSearch').value='no-match'; document.querySelector('#storeSearch').dispatchEvent(new Event('input',{bubbles:true}))`);
  assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll('#storeMap .leaflet-marker-icon').length`), 0);
  await evaluate(`document.querySelector('#storeSearch').value='tools'; document.querySelector('#storeSearch').dispatchEvent(new Event('input',{bubbles:true}))`);
  assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll('#storeMap .leaflet-marker-icon').length`), 1);
  await click('#showAllStores');
  results.push({ check: 'Saved listing survives reload and search filters cards and map pins together', passed: true });

  await click('.store-edit-btn');
  assert.equal(await evaluate(`document.querySelector('#storeForm').elements.name.value`), details.name);
  await fill({ name: 'Updated Hobby Shop', contactPhone: '+63 917 555 1234' });
  for (const width of [1440, 390, 320]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
    assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1`), false, `Store editor overflow at ${width}px`);
    await evaluate(`document.querySelector('#storeEditor').scrollIntoView({block:'start'})`);
    await screenshot(`editor-${width}`);
    results.push({ check: `Populated store editor fits ${width}px`, passed: true });
  }
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelector('.store-card h3')?.textContent === 'Updated Hobby Shop'`, 'updated listing');
  saved = (await api('/stores')).data[0];
  assert.equal(saved.contactPhone, '+63 917 555 1234');
  assert.equal(saved.revision, 1);
  results.push({ check: 'Owner edits existing listing with persisted revision', passed: true });

  await openAddForm();
  await fill({ name: 'Address Only Shop', location: '42 Test Road', city: 'La Trinidad' });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelectorAll('.store-card').length === 2`, 'address-only listing');
  const listings = (await api('/stores')).data;
  const addressOnly = listings.find(store => store.name === 'Address Only Shop');
  assert.ok(!addressOnly.coordinates || addressOnly.coordinates.length === 0);
  assert.equal(await evaluate(`document.querySelectorAll('#storeMap .leaflet-marker-icon').length`), 1);
  assert.ok(await evaluate(`Array.from(document.querySelectorAll('.store-card')).find(card=>card.textContent.includes('Address Only Shop')).querySelector('a[href*="google.com/maps"]')?.href.includes('42%20Test%20Road')`));
  for (const width of [1440, 390, 320]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
    assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1`), false, `Store cards overflow at ${width}px`);
    await evaluate(`document.querySelector('#stores').scrollIntoView({block:'start'})`);
    await screenshot(`cards-${width}`);
    results.push({ check: `Saved store cards fit ${width}px`, passed: true });
  }
  results.push({ check: 'Address-only store saves without fake coordinates and provides navigation', passed: true });

  const buyerListing = await Store.create({ name: 'Other Account Shop', location: '2 Test Road', city: 'Baguio City', ownerId: buyer._id });
  await navigate(sellerStores);
  await waitFor(`document.querySelector('#stores')?.getAttribute('aria-busy') === 'false'`, 'only owned listings loaded');
  assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), 2);
  assert.equal(await evaluate(`document.querySelector('#stores').textContent.includes('Other Account Shop')`), false);
  await Store.deleteOne({ _id: buyerListing._id });
  results.push({ check: 'The seller workspace lists only its own stores', passed: true });

  await logout();
  await login(buyer);
  await navigate('store.html');
  await waitFor(`document.querySelectorAll('.store-card').length === 2`, 'public listings for other buyer');
  assert.equal(await evaluate(`document.querySelectorAll('.store-edit-btn,.store-delete-btn').length`), 0);
  assert.equal((await api(`/stores/${saved.id}`, buyer.token, 'DELETE', { expectedRevision: saved.revision })).status, 403);
  results.push({ check: 'Buyers see listings but cannot edit or delete another account’s stores', passed: true });

  await evaluate(`document.querySelector('#storeSearch').value='tools'; document.querySelector('#storeSearch').dispatchEvent(new Event('input'))`);
  await waitFor(`document.querySelector('#retryStoreMap')?.offsetWidth > 0 && document.querySelector('#storeMapStatus').textContent.includes('could not load')`, 'map fallback with blocked tiles');
  assert.ok(await evaluate(`document.querySelector('.store-address').textContent.includes('Session Road') && document.querySelector('.store-card a[href*="google.com/maps/dir/"]') !== null`));
  // Use a local tile stand-in on retry to test recovery without contacting OpenStreetMap.
  await evaluate(`L.TileLayer.prototype.getTileUrl = () => 'vendor/leaflet/images/layers.png'; document.querySelector('#retryStoreMap').focus()`);
  await click('#retryStoreMap');
  await waitFor(`document.querySelector('#storeMap .leaflet-tile-loaded') && document.querySelector('#retryStoreMap').hidden && document.querySelector('#storeMapStatus').textContent.includes('Drag to explore')`, 'map retry loads replacement tiles');
  assert.equal(await evaluate('document.activeElement.id'), 'storeMap');
  assert.equal(await evaluate(`document.querySelector('#storeSearch').value`), 'tools');
  assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll('#storeMap .leaflet-marker-icon').length`), 1);
  results.push({ check: 'Blocked map tiles preserve directions and retry restores imagery without losing the search or pin', passed: true });

  await logout();
  await login(seller);
  await navigate(sellerStores);
  await waitFor(`document.querySelectorAll('.store-delete-btn').length === 2`, 'owner deletion controls');
  for (let remaining = 2; remaining > 0; remaining--) {
    await click('.store-delete-btn');
    await click('.store-delete-no');
    assert.equal(await evaluate(`document.querySelectorAll('.store-card').length`), remaining);
    await click('.store-delete-btn');
    await click('.store-delete-yes');
    await waitFor(`document.querySelectorAll('.store-card').length === ${remaining - 1}`, 'confirmed deletion');
  }
  assert.deepEqual((await api('/stores')).data, []);
  results.push({ check: 'Owner can cancel removal, then confirm deletion; directory returns to empty', passed: true });

  const delayedReadScript = await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const originalFetch = window.fetch;
    let held = false;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (!held && String(args[0]).endsWith('/api/stores/mine') && (!args[1]?.method || args[1].method === 'GET')) {
        held = true;
        const snapshot = await response.text();
        await new Promise(resolve => { window.releaseInitialStoreRead = resolve; });
        window.initialStoreReadReturned = true;
        return new Response(snapshot, { status: response.status, headers: { 'Content-Type': 'application/json' } });
      }
      return response;
    };
  })();` });
  await navigate(sellerStores);
  await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: delayedReadScript.identifier });
  await waitFor(`typeof window.releaseInitialStoreRead === 'function' && Boolean(document.querySelector('#addStoreBtn'))`, 'captured initial empty store response and verified seller');
  await openAddForm();
  await fill({ name: 'Saved During Initial Load', location: '5 Race Test Road', city: 'Baguio City' });
  await evaluate(`document.querySelector('#storeForm').requestSubmit()`);
  await waitFor(`document.querySelector('.store-card h3')?.textContent === 'Saved During Initial Load'`, 'store saved while initial load is pending');
  await evaluate(`window.releaseInitialStoreRead(); new Promise(resolve=>setTimeout(resolve,50))`);
  assert.equal(await evaluate(`window.initialStoreReadReturned && document.querySelector('.store-card h3')?.textContent === 'Saved During Initial Load'`), true);
  await click('.store-delete-btn');
  await click('.store-delete-yes');
  await waitFor(`document.querySelectorAll('.store-card').length === 0`, 'race regression listing cleanup');
  assert.deepEqual((await api('/stores')).data, []);
  results.push({ check: 'A delayed initial empty response cannot overwrite a store saved while loading', passed: true });
  assert.deepEqual(exceptions, []);
  results.push({ check: 'No uncaught browser JavaScript errors', passed: true });
  console.log(JSON.stringify({ passed: results.length, output, results }, null, 2));
}

main().catch(async error => {
  console.error(error);
  results.push({ check: 'Store browser workflow', passed: false, error: error.message });
  if (call && socket?.readyState === WebSocket.OPEN) {
    const screenshot = await call('Page.captureScreenshot', { format: 'png' }).catch(() => null);
    if (screenshot) fs.writeFileSync(path.join(output, 'failure.png'), Buffer.from(screenshot.data, 'base64'));
  }
  process.exitCode = 1;
}).finally(async () => {
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
  if (call && socket?.readyState === WebSocket.OPEN) {
    call('Browser.close').catch(() => {});
    await pause(250);
    socket.close();
  }
  if (browser?.exitCode === null) browser.kill();
  if (server) await new Promise(resolve => server.close(resolve));
  if (mongoose.connection.readyState === 1 && /^gunpla_store_browser_test_/.test(mongoose.connection.name)) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (database) await database.stop();
});

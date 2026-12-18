const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../../..');
const output = path.join(root, '.tmp/browser-workflows', String(Date.now()));
fs.mkdirSync(output, { recursive: true });
const results = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let replica, server, browser, socket, call;

async function main() {
  process.env.NODE_ENV = 'test';
  delete process.env.GUNPLA_API_URL;
  process.env.JWT_SECRET = 'isolated-browser-workflow-test-secret';
  process.env.EMAIL_MODE = 'file';
  process.env.EMAIL_OUTBOX_DIR = path.join(output, 'email-outbox');
  replica = await MongoMemoryReplSet.create({
    binary: {
      version: process.env.MONGOMS_VERSION || '7.0.24',
      downloadDir: path.join(root, '.tmp/mongodb-binaries'),
      ...(process.env.MONGOMS_SYSTEM_BINARY ? { systemBinary: process.env.MONGOMS_SYSTEM_BINARY } : {})
    },
    replSet: { count: 1, storageEngine: 'wiredTiger' }
  });
  await mongoose.connect(replica.getUri(), { dbName: `gunpla_browser_test_${Date.now()}_${process.pid}` });
  await Promise.all(['User', 'Product', 'Sale', 'Reservation', 'BuyerReceipt', 'LoyaltyWallet', 'PointClaim', 'StoreReward', 'RewardRedemption', 'Event']
    .map(name => require(`../../models/${name}`).init()));
  server = require('../../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.BACKEND_URL = base;
  process.env.FRONTEND_URL = base;
  const password = 'Browser-workflow-password!';
  const api = async (route, token, method = 'GET', body) => {
    const response = await fetch(`${base}/api${route}`, {
      method, redirect: 'manual', headers: {
        'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
      }, ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, data };
  };
  const accounts = [
    { username: 'Browser Buyer A', email: 'browser-a@test.invalid', role: 'buyer' },
    { username: 'Browser Buyer B', email: 'browser-b@test.invalid', role: 'buyer' },
    { username: 'Browser Seller', email: 'browser-seller@test.invalid', role: 'seller', storeName: 'Browser Test Store', storeLocation: 'Baguio' },
    { username: 'Second Seller', email: 'second-seller@test.invalid', role: 'seller', storeName: 'Browser Test Store', storeLocation: 'Baguio' }
  ];
  for (const account of accounts) {
    assert.equal((await api('/auth/register', null, 'POST', { ...account, password })).status, 201);
    const messages = fs.readdirSync(process.env.EMAIL_OUTBOX_DIR).map(file => JSON.parse(fs.readFileSync(path.join(process.env.EMAIL_OUTBOX_DIR, file), 'utf8')));
    const message = messages.find(mail => mail.to === account.email);
    const verification = new URL(message.html.match(/href="([^"]+)"/)[1]);
    assert.equal((await fetch(verification, { redirect: 'manual' })).status, 302);
    const login = await api('/auth/login', null, 'POST', { email: account.email, password });
    assert.equal(login.status, 200);
    account.token = login.data.token;
  }
  const [buyerA, buyerB, seller, secondSeller] = accounts;
  for (const [id, name, price] of [['BROWSER-MG', 'Browser MG Kit', 4000], ['BROWSER-HG', 'Browser HG Kit', 1000]]) {
    assert.equal((await api('/products', seller.token, 'POST', { id, name, grade: 'MG', skill: 'Intermediate', price, stock: 3 })).status, 201);
  }
  results.push({ check: 'Real registration, file email verification, login and seller product creation', passed: true });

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
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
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
  const waitFor = async (expression, description, attempts = 100) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        if (!/context was destroyed|cannot find context/i.test(error.message)) throw error;
      }
      await pause(100);
    }
    throw new Error(`Timed out: ${description}. Page: ${await evaluate('document.body.innerText.slice(-1800)')}`);
  };
  const navigate = async page => {
    await call('Page.navigate', { url: `${base}/${page}` });
    await waitFor(`location.pathname + location.search === ${JSON.stringify('/' + page)} && document.readyState === 'complete' && Boolean(document.querySelector('#app > *'))`, page);
  };
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  // Hold a real successful response until the UI can be inspected, then lose
  // only the response. The server has already committed the original write.
  const interruptWrite = (path, method = 'POST') => evaluate(`(() => {
    const original = window.fetch;
    window.lostResponse = null;
    window.fetch = async (url, options) => {
      if (options?.method !== ${JSON.stringify(method)} || !String(url).endsWith(${JSON.stringify(path)})) return original(url, options);
      window.fetch = original;
      const response = await original(url, options);
      if (!response.ok) return response;
      await new Promise(resolve => { window.lostResponse = resolve; });
      throw new TypeError('Test connection interrupted');
    };
  })()`);
  const loseResponse = async busy => {
    await waitFor(`typeof window.lostResponse === 'function'`, 'successful response held');
    assert.equal(await evaluate(busy), true, 'pending state before response');
    await evaluate('window.lostResponse()');
  };
  const sellerDashboard = `location.pathname === '/seller-dashboard.html' && !location.search && !location.hash && Boolean(document.querySelector('#sellerStock'))`;
  const login = async account => {
    await navigate('login.html');
    await evaluate(`document.querySelector('#loginEmail').value=${JSON.stringify(account.email)}; document.querySelector('#loginPassword').value=${JSON.stringify(password)}; document.querySelector('#loginForm').requestSubmit();`);
    await waitFor(account.role === 'seller' ? sellerDashboard : `document.querySelector('#modalBody')?.textContent.toLowerCase().includes('login successful')`, 'successful browser login');
  };
  const logout = async () => {
    await click('#logoutBtn');
    await waitFor(`!localStorage.getItem('token') && !localStorage.getItem('gunpla.account.v1') && Boolean(document.querySelector('.login-chip[href="login.html"]'))`, 'logout');
  };
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (sessionStorage.getItem('watchSellerRoutes') && location.pathname !== '/seller-dashboard.html') {
      new MutationObserver(() => {
        if (document.querySelector('#app > *, .sidebar')) sessionStorage.setItem('sellerRouteRendered', location.pathname);
      }).observe(document, { childList: true, subtree: true });
    }
  ` });
  await call('Network.setBlockedURLs', { urls: ['*://*.tile.openstreetmap.org/*'] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  const setMotion = value => call('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-reduced-motion', value }, { name: 'forced-colors', value: 'none' }
  ] });
  await setMotion('reduce');
  await navigate('index.html');
  assert.equal(await evaluate(`(() => {
    const wordmark = document.querySelector('.brand b');
    const bolt = getComputedStyle(wordmark, '::before');
    const animations = wordmark.getAnimations({ subtree: true });
    return bolt.content !== 'none' && bolt.backgroundImage !== 'none' && Number(bolt.opacity) > 0 &&
      animations.length === 1 && animations[0].animationName === 'brand-glow' &&
      getComputedStyle(wordmark.querySelector('.brand-sparks')).display === 'none';
  })()`), true);
  await setMotion('no-preference');
  // Sample two cycles without pausing the test suite for the quiet interval.
  assert.deepEqual(await evaluate(`(() => {
    const strike = document.querySelector('.brand-strike');
    const pulse = strike.getAnimations()[0];
    const { duration, iterations } = pulse.effect.getTiming();
    const automatic = pulse.playState === 'running' && iterations === Infinity &&
      strike.querySelector('path').getAnimations().some(a => a.animationName === 'brand-arc');
    pulse.pause();
    const visibility = [600, duration / 2, duration + 600].map(time => {
      pulse.currentTime = time;
      return Number(getComputedStyle(strike).opacity) > 0;
    });
    return [automatic, duration, visibility, getComputedStyle(strike).pointerEvents,
      document.querySelectorAll('.brand-strike').length, document.querySelectorAll('.brand-replay, .brand-group').length];
  })()`), [true, 12000, [true, false, true], 'none', 1, 0]);
  await call('Emulation.setEmulatedMedia', { features: [] });
  results.push({ check: 'Logo lightning repeats automatically with a quiet interval and a stationary glow for reduced motion', passed: true });
  assert.equal(await evaluate(`Boolean(document.querySelector('.feature-grid [href="login.html?register=seller"]')) &&
    !document.querySelector('#buyerOverview, .feature-grid [href="seller-dashboard.html"]')`), true);
  await click('.feature-grid [href="login.html?register=seller"]');
  await waitFor(`document.querySelector('#registerRole')?.value === 'seller' && document.querySelector('#registerStoreName')?.required`, 'guest seller signup');
  await navigate('beginner-guide.html');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.guide-scale-column strong span')].map(el => el.innerText)`), ['1/144', '1/100', '1/60']);
  await click('.guide-grade-choice[data-grade="MG"]');
  await click('#guideGradeDetail a');
  await waitFor(`document.querySelector('#grade')?.value === 'MG' && document.querySelectorAll('.view-kit').length === 2`, 'selected grade in guest discovery');
  assert.equal(await evaluate(`!document.querySelector('.reserve-btn, #moderationLinks')`), true);
  await evaluate(`document.querySelector('#sort').value = 'low'; document.querySelector('#sort').dispatchEvent(new Event('input', { bubbles: true }));`);
  assert.equal(await evaluate(`document.querySelector('.product-title').textContent`), 'Browser HG Kit');
  await waitFor(`!document.querySelector('#publicStockRefresh').disabled`, 'initial stock check');
  assert.equal((await api('/products/BROWSER-HG', seller.token, 'PUT', { description: 'New panel details' })).status, 200);
  await evaluate(`document.querySelector('.view-kit').focus(); document.querySelector('#publicStockRefresh').click()`);
  await waitFor(`!document.querySelector('#publicStockRefresh').disabled && window.GUNPLA_DATA.products.find(p => p.id === 'BROWSER-HG').description === 'New panel details'`, 'updated details on the same SKU');
  assert.equal(await evaluate(`document.activeElement.matches('.view-kit')`), true);
  await click('.view-kit');
  assert.equal(await evaluate(`document.querySelector('.kit-preview .product-description').textContent`), 'New panel details');
  assert.equal(await evaluate(`document.querySelector('.kit-sku').textContent`), 'BROWSER-HG');
  results.push({ check: 'A detail-only seller edit refreshes the same product and preserves the focused catalog action', passed: true });
  await click('.kit-preview a[href^="login.html?kit="]');
  await waitFor(`location.pathname === '/login.html' && document.querySelector('#loginEmail')`, 'guest kit sign-in');
  await evaluate(`document.querySelector('#loginEmail').value=${JSON.stringify(buyerA.email)}; document.querySelector('#loginPassword').value=${JSON.stringify(password)}; document.querySelector('#loginForm').requestSubmit();`);
  await waitFor(`document.querySelector('#modalBody a[href^="discover.html?kit="]')`, 'buyer return to selected kit');
  await click('#modalBody a');
  await waitFor(`document.querySelector('.kit-preview .reserve-btn')?.dataset.id === 'BROWSER-HG'`, 'same kit, awaiting buyer action');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.reservations.length, 0);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(`document.querySelector('#modal')?.open === false`, 'Escape closes kit preview');
  results.push({ check: 'Guest grade selection, seller signup and sign-in return to a kit without automatic reservation', passed: true });
  await call('Page.navigate', { url: base + '/admin-dashboard.html' });
  await waitFor(`location.pathname === '/index.html' && document.querySelector('#buyerOverview .buyer-overview-grid')`, 'buyer returns to personal hub');
  assert.equal(await evaluate(`!document.querySelector('#moderationLinks, #databaseMonitor, .seller-command')`), true);
  results.push({ check: 'Buyer hub opens instead of admin tools when a buyer enters the admin URL', passed: true });
  await logout();

  await login(buyerA);
  assert.equal(await evaluate('window.GUNPLA_SESSION.api'), `${base}/api`, 'the deployed page uses its own API without an injected override');
  await navigate('discover.html');
  await waitFor(`Boolean(document.querySelector('.reserve-btn[data-id="BROWSER-MG"]'))`, 'live catalog');
  await interruptWrite('/buyer/reservations');
  await click('.reserve-btn[data-id="BROWSER-MG"]');
  await loseResponse(`Boolean(document.querySelector('.reserve-btn[data-id="BROWSER-MG"][aria-busy="true"]:disabled'))`);
  await waitFor(`document.querySelector('#modalBody [data-feedback="warning"]')?.textContent.includes('Check your reservations')`, 'unconfirmed hold offers reservation history');
  const originalHold = (await api('/buyer/summary', buyerA.token)).data.reservations[0];
  await navigate('discover.html');
  await waitFor(`document.querySelector('.reserve-btn[data-id="BROWSER-MG"]')?.textContent.includes('Retry same reservation')`, 'same hold after reload');
  await click('.reserve-btn[data-id="BROWSER-MG"]');
  await waitFor(`document.querySelector('#modalBody h2')?.textContent.includes('Reservation confirmed')`, 'reservation confirmation');
  assert.equal(await evaluate(`document.querySelector('#modalBody .transaction-summary').textContent.includes('${originalHold.id.slice(-8).toUpperCase()}')`), true);
  let summary = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(summary.reservations.length, 1);
  assert.equal(summary.reservations[0].id, originalHold.id);
  assert.equal((await mongoose.model('Product').findOne({ id: 'BROWSER-MG' })).stock, 2);
  results.push({ check: 'Retry after a lost reservation response and reload returns the original hold and deducts stock once', passed: true });
  assert.equal(summary.receipts.length, 0);
  assert.equal(summary.balance, 0);
  results.push({ check: 'Browser reservation holds stock without creating receipt or points', passed: true });
  await click('#modalClose');
  await click('.reserve-btn[data-id="BROWSER-HG"]');
  await waitFor(`document.querySelector('.modal.show .transaction-summary')?.textContent.includes('Browser HG Kit')`, 'normal reservation summary');
  await navigate('receipts.html');
  const extraHold = (await api('/buyer/summary', buyerA.token)).data.reservations.find(item => item.productId === 'BROWSER-HG');
  const cancelButton = `.cancel-reservation[data-id="${extraHold.id}"]`;
  await waitFor(`Boolean(document.querySelector('${cancelButton}'))`, 'cancel action');
  await click(cancelButton);
  await click('#keepReservation');
  assert.equal((await mongoose.model('Reservation').findOne({ id: extraHold.id })).status, 'Reserved');
  await click(cancelButton);
  await interruptWrite('/buyer/reservations/' + extraHold.id, 'PATCH');
  await click('#confirmCancelReservation');
  await loseResponse(`document.querySelector('#reservationUpdateError').dataset.feedback === 'pending' && document.querySelector('#confirmCancelReservation').disabled`);
  await waitFor(`document.querySelector('#receiptResult[data-feedback="success"]')?.textContent.includes('Browser HG Kit') && !document.querySelector('${cancelButton}') && document.querySelector('#activeHoldCount')?.textContent === '1'`, 'server confirms cancelled hold');
  assert.equal((await mongoose.model('Product').findOne({ id: 'BROWSER-HG' })).stock, 3);
  results.push({ check: 'Buyer can keep a hold or see a verified cancellation after a lost response and one stock return', passed: true });
  await navigate('index.html');
  await waitFor(`document.querySelector('#buyerOverview .next-pickup')?.textContent.includes('Browser MG Kit')`, 'next buyer pickup');
  assert.equal(await evaluate(`document.querySelector('#buyerOverview .next-pickup').getAttribute('href')`), 'receipts.html');
  results.push({ check: 'Buyer hub shows the next pickup and links to reservations', passed: true });
  await logout();
  await navigate('index.html?history=back');
  await navigate('discover.html?history=forward');
  await login(seller);
  await evaluate(`sessionStorage.setItem('watchSellerRoutes', 'true')`);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('#app a')).every(link => link.pathname === '/seller-dashboard.html')`), true);
  assert.equal(await evaluate(`document.querySelector('.brand').pathname`), '/seller-dashboard.html');
  results.push({ check: 'Seller login opens a dashboard with seller-only links', passed: true });

  const { entries } = await call('Page.getNavigationHistory');
  for (const suffix of ['index.html?history=back', 'discover.html?history=forward']) {
    const entry = entries.find(item => item.url === `${base}/${suffix}`);
    const previousDocument = await evaluate('performance.timeOrigin');
    await call('Page.navigateToHistoryEntry', { entryId: entry.id });
    await waitFor(`performance.timeOrigin !== ${previousDocument} && ${sellerDashboard}`, `seller blocked from history entry ${suffix}`);
  }
  for (const page of ['', 'index.html', 'discover.html', 'beginner-guide.html', 'store.html', 'events.html', 'receipts.html', 'scanqr.html', 'points.html', 'rewards.html', 'login.html', 'admin-dashboard.html', 'video-review.html']) {
    const previousDocument = await evaluate('performance.timeOrigin');
    await call('Page.navigate', { url: `${base}/${page}` });
    await waitFor(`performance.timeOrigin !== ${previousDocument} && ${sellerDashboard}`, `seller blocked from /${page}`);
  }
  const previousDocument = await evaluate('performance.timeOrigin');
  await evaluate(`history.pushState({}, '', '/discover.html');`);
  await waitFor(`performance.timeOrigin !== ${previousDocument} && ${sellerDashboard}`, 'same-document navigation sent seller back to dashboard');
  assert.equal(await evaluate(`sessionStorage.getItem('sellerRouteRendered')`), null);
  await evaluate(`sessionStorage.removeItem('watchSellerRoutes')`);
  results.push({ check: 'Seller URLs and browser history are intercepted before customer UI mounts', passed: true });
  await click('#refreshPickups');
  await waitFor(`document.querySelector('#pickupQueueStatus')?.textContent.includes('updated')`, 'refresh seller pickups');
  assert.equal(await evaluate(`document.querySelector('#pickupQueue').textContent.includes('Browser MG Kit')`), true);
  await click('[data-restock]');
  assert.equal(await evaluate(`document.activeElement.name === 'stock' && Boolean(document.activeElement.closest('.seller-stock-form'))`), true);
  results.push({ check: 'Seller can refresh pickups and jump to the stock editor from restock priorities', passed: true });
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate(`document.querySelector('#predictionSource').value = 'demo';
    document.querySelector('#predictionHorizon').value = '30';
    document.querySelector('#predictionHorizon').dispatchEvent(new Event('change'));`);
  await click('.prediction-daily summary');
  assert.equal(await evaluate(`document.querySelectorAll('.prediction-daily dd').length`), 7);
  assert.equal(await evaluate(`document.querySelector('.prediction-table caption').innerText.includes('Demo stock plan for the next 30 days') &&
    document.querySelector('.prediction-table').getBoundingClientRect().right <= innerWidth &&
    document.documentElement.scrollWidth <= innerWidth + 1`), true);
  await call('Emulation.clearDeviceMetricsOverride');
  results.push({ check: 'The 30-day seller demo exposes daily totals and a labeled stock plan at 320px', passed: true });

  await click('#navLinks a[href$="?view=products"]');
  await waitFor(`location.search === '?view=products' && document.querySelector('#addProductBtn')?.disabled === false`, 'seller catalog inside dashboard');
  assert.equal(await evaluate(`Boolean(document.querySelector('#databaseMonitor'))`), false);
  assert.equal(await evaluate(`[...document.querySelectorAll('.sidebar a')].every(link => link.pathname === '/seller-dashboard.html')`), true);
  await click('#addProductBtn');
  await evaluate(`
    document.querySelector('#productName').value = 'Seller Dashboard Test Kit';
    document.querySelector('#productSku').value = 'SELLER-DASHBOARD-TEST';
    document.querySelector('#productGrade').value = 'HG';
    document.querySelector('#productPrice').value = 450;
    document.querySelector('#productStock').value = 2;
    document.querySelector('#productStatus').value = 'Restock Soon';
    document.querySelector('#productForm').requestSubmit();
  `);
  await waitFor(`document.querySelector('#toast')?.textContent.includes('added successfully')`, 'seller product saved');
  await click('#addProductBtn');
  await interruptWrite('/products');
  await evaluate(`
    document.querySelector('#productName').value = 'Lost response kit';
    document.querySelector('#productGrade').value = 'HG';
    document.querySelector('#productPrice').value = 100;
    document.querySelector('#productStock').value = 8;
    document.querySelector('#productForm').requestSubmit();
  `);
  await loseResponse(`document.querySelector('#saveProduct').disabled && document.querySelector('#productStock').disabled`);
  await waitFor(`document.querySelector('#formError')?.dataset.feedback === 'warning' && document.querySelector('#saveProduct')?.textContent === 'Check save'`, 'read-only product recovery');
  const generatedSku = await evaluate(`document.querySelector('#productSku').value`);
  assert.match(generatedSku, /^GH-[A-F0-9]{8}$/);
  await click('#saveProduct');
  await waitFor(`document.querySelector('#toast')?.textContent.includes('Listing confirmed') && document.querySelector('#toast').textContent.includes('${generatedSku}')`, 'product save verified');
  assert.equal(await mongoose.model('Product').countDocuments({ name: 'Lost response kit' }), 1);
  results.push({ check: 'Checking an interrupted catalog save recovers the generated SKU without duplicating the listing', passed: true });
  await click('.brand');
  await waitFor(`Boolean(document.querySelector('.seller-reservation-action[data-status="Completed"]'))`, 'seller pickup queue');
  results.push({ check: 'Seller manages products inside the dashboard and the logo returns to its overview', passed: true });
  const stockEditor = '.seller-stock-form[data-id="SELLER-DASHBOARD-TEST"]';
  await evaluate(`(() => {
    const form = document.querySelector('${stockEditor}');
    form.elements.stock.value = 7;
    form.elements.stock.dispatchEvent(new Event('input', { bubbles: true }));
    form.requestSubmit();
  })()`);
  await waitFor(`document.querySelector('${stockEditor}')?.dataset.currentStock === '7'`, 'quantity changed in seller quick editor');
  assert.equal(await evaluate(`document.querySelector('#sellerStockFeedback[data-feedback="success"]').textContent.includes('2 → 7')`), true);
  assert.equal(await evaluate(`document.querySelector('${stockEditor} .seller-product-status').textContent`), 'Restock Soon');
  results.push({ check: 'Seller quantity edits keep manual availability until the seller explicitly changes it', passed: true });
  const rewardStatus = text => waitFor(`document.querySelector('#sellerRewardStatus')?.textContent.includes(${JSON.stringify(text)})`, text);
  const panelCard = '.seller-reward-card[data-id="reward-panel"]';
  await waitFor(`Boolean(document.querySelector('${panelCard} .reward-toggle'))`, 'seller reward choices');
  assert.equal(await evaluate(`document.querySelectorAll('.seller-reward-card[data-enabled="true"]').length`), 0);
  await click(`${panelCard} .reward-toggle`);
  await rewardStatus('Reward enabled');
  assert.equal((await api('/buyer/rewards', buyerA.token)).data.rewards.length, 1);
  results.push({ check: 'Seller chooses the reward offered at their store', passed: true });

  await click('#addStoreReward');
  await evaluate(`
    document.querySelector('#rewardTitle').value = 'Limited decal sheet';
    document.querySelector('#rewardDescription').value = 'One sheet per pickup';
    document.querySelector('#rewardCost').value = '125';
    document.querySelector('#rewardMode').value = 'limited';
    document.querySelector('#rewardMode').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#rewardStock').value = '0';
    document.querySelector('#rewardEnabled').checked = true;
  `);
  await click('#saveStoreReward');
  await rewardStatus('Reward created');
  const limited = (await api('/buyer/rewards', buyerA.token)).data.rewards.find(item => item.title === 'Limited decal sheet');
  assert.ok(limited);
  assert.equal(limited.cost, 125);
  assert.equal(limited.stock, 0);
  const limitedCard = `.seller-reward-card[data-id="${limited.id}"]`;
  await click(`${limitedCard} .reward-toggle`);
  await rewardStatus('Reward paused');
  assert.equal((await api('/buyer/rewards', buyerA.token)).data.rewards.some(item => item.id === limited.id), false);
  await click(`${limitedCard} .reward-edit`);
  await evaluate(`
    document.querySelector('#rewardCost').value = '60';
    document.querySelector('#rewardStock').value = '1';
  `);
  await click('#saveStoreReward');
  await rewardStatus('Reward updated');
  await click(`${limitedCard} .reward-toggle`);
  await rewardStatus('Reward enabled');
  const beforeReload = await evaluate('performance.timeOrigin');
  await call('Page.reload');
  await waitFor(`performance.timeOrigin !== ${beforeReload} && document.querySelector('${limitedCard}')?.dataset.enabled === 'true'`, 'restocked reward after reload');
  await click(`${limitedCard} .reward-edit`);
  assert.equal(await evaluate(`document.querySelector('#rewardCost').valueAsNumber`), 60);
  assert.equal(await evaluate(`document.querySelector('#rewardStock').valueAsNumber`), 1);
  await click('#cancelStoreReward');
  results.push({ check: 'Seller creates, pauses, reprices, restocks and resumes a limited reward across reloads', passed: true });
  await click('.seller-reservation-action[data-status="Completed"]');
  assert.equal(await evaluate(`document.querySelector('#modalBody .transaction-summary').textContent.includes('Browser Buyer A')`), true);
  await interruptWrite('/buyer/reservations/' + originalHold.id, 'PATCH');
  await click('#confirmReservationUpdate');
  await loseResponse(`document.querySelector('#pickupQueue').inert && document.querySelector('#confirmReservationUpdate').disabled`);
  await waitFor(`!document.querySelector('#confirmReservationUpdate') && !document.querySelector('.seller-reservation-action[data-status="Completed"]')`, 'seller completion');
  await waitFor(`document.querySelector('${panelCard}')?.dataset.enabled === 'true'`, 'saved seller reward selection');
  assert.equal(await evaluate(`document.querySelector('#sellerSavedNotice[data-feedback="success"]').textContent.includes('Pickup completed')`), true);
  summary = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(summary.receipts.length, 1);
  assert.equal(summary.receipts[0].points, 400);
  assert.equal(summary.receipts[0].qrToken, undefined);
  assert.equal(summary.balance, 400);
  assert.equal(await evaluate(`document.querySelector('#sellerRewards').innerText.includes('${summary.wallets[0].storeId.slice(-6).toUpperCase()}')`), true);
  assert.equal(summary.receipts[0].claimed, true);
  assert.equal(summary.transactions.length, 1);
  results.push({ check: 'Confirmed pickup immediately credits 400 points before the buyer signs in again', passed: true });
  const saleProduct = await mongoose.model('Product').findOne({ id: generatedSku });
  await evaluate(`(() => {
    const product = document.querySelector('#saleProduct');
    product.value = '${saleProduct._id}';
    product.dispatchEvent(new Event('change'));
    const quantity = document.querySelector('#saleQuantity');
    quantity.value = 9;
    quantity.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await evaluate(`document.querySelector('#sellerSaleForm button[type=submit]').disabled && document.querySelector('#saleStockHint').dataset.feedback === 'warning'`), true);
  await interruptWrite('/sales');
  await evaluate(`(() => {
    const quantity = document.querySelector('#saleQuantity');
    quantity.value = 8;
    quantity.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#sellerSaleForm').requestSubmit();
    document.querySelector('#sellerSaleForm').requestSubmit();
  })()`);
  await loseResponse(`document.querySelector('#sellerSaleStatus').dataset.feedback === 'pending' && document.querySelector('#saleQuantity').disabled`);
  await waitFor(`document.querySelector('#sellerSaleStatus')?.dataset.feedback === 'warning' && document.querySelector('#sellerSaleForm button:enabled')?.textContent === 'Retry same sale'`, 'sale retry after lost response');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/admin/dashboard')) return original(url, options);
      window.fetch = original;
      return Promise.reject(new TypeError('Dashboard refresh unavailable'));
    };
  })()`);
  await click('#sellerSaleForm button[type=submit]');
  await waitFor(`document.querySelector('#sellerSavedNotice[data-feedback="success"]')?.textContent.includes('800.00') && document.querySelector('#retryDashboard')`, 'sale receipt survives dashboard failure');
  await setMotion('no-preference');
  await click('#retryDashboard');
  await waitFor(`document.querySelector('#sellerSavedNotice')?.textContent.includes('800.00') && document.querySelector('#sellerSaleForm')`, 'confirmed sale amount after retry');
  assert.equal(await evaluate(`document.querySelector('.brand-strike').getAnimations()[0].effect.getTiming().delay`),
    12000, 'A sale refresh waits a full cycle before the next strike');
  await call('Emulation.setEmulatedMedia', { features: [] });
  results.push({ check: 'A failed dashboard refresh keeps the confirmed sale amount visible and only retries loading', passed: true });
  assert.equal(await mongoose.model('Sale').countDocuments({ 'lineItems.productId': generatedSku }), 1);
  assert.equal((await mongoose.model('Product').findById(saleProduct._id)).stock, 0);
  results.push({ check: 'Sale preview blocks overdraw and an interrupted sale of the last units retries once with the same receipt', passed: true });
  await logout();
  await navigate('discover.html');
  assert.equal(await evaluate(`Boolean(document.querySelector('.brand[href="index.html"]'))`), true);
  results.push({ check: 'Seller sign-out restores guest storefront access', passed: true });
  await login(buyerA);
  await navigate('receipts.html');
  await waitFor(`Boolean(document.querySelector('.view-receipt'))`, 'receipt');
  assert.equal(await evaluate(`document.querySelector('.receipt-balance strong').textContent`), '400 pts');
  assert.equal(await evaluate(`document.querySelector('#receipts .pill').textContent`), '+400 pts credited');
  assert.equal(await evaluate(`Boolean(document.querySelector('#navLinks [href="scanqr.html"], #receiptFilter'))`), false);
  await click('.view-receipt');
  assert.equal(await evaluate(`Boolean(document.querySelector('#receiptQr, #saveReceiptQr'))`), false);
  await click('.receipt-details a[href^="points.html?store="]');
  await waitFor(`document.querySelector('.wallet h2')?.textContent === '400 pts'`, 'automatic pickup wallet');
  assert.equal(await evaluate(`document.querySelector('.history-list b').textContent`), '+400 pts');
  results.push({ check: 'Buyer sees the earned points on the receipt and wallet without scanning', passed: true });

  await require('../../models/BuyerReceipt').create({
    id: 'RCP-legacy', reservationId: 'RSV-legacy', saleId: 'GH-legacy', buyerId: summary.accountId,
    storeId: summary.receipts[0].storeId, store: 'Older store', date: '2026-01-01', amount: 100, points: 10,
    items: 'Older pickup', qrNonce: require('node:crypto').randomBytes(32).toString('base64url')
  });
  await navigate('receipts.html');
  await waitFor(`Boolean(document.querySelector('.view-receipt[data-id="RCP-legacy"]'))`, 'older unclaimed receipt');
  await click('.view-receipt[data-id="RCP-legacy"]');
  await waitFor(`Boolean(document.querySelector('.receipt-qr img')?.naturalWidth)`, 'real QR image');
  assert.equal(await evaluate(`Boolean(document.querySelector('#modalClaim, .receipt-token'))`), false);
  for (const width of [1440, 390, 320]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
    assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1 || document.querySelector('.modal-card').scrollWidth > document.querySelector('.modal-card').clientWidth + 1`), false, `Populated receipt or QR modal overflow at ${width}px`);
    results.push({ check: `Populated receipt and QR fit ${width}px`, passed: true });
    if (width === 320) {
      const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(path.join(output, 'receipt-mobile.png'), Buffer.from(screenshot.data, 'base64'));
    }
  }
  const imageUrl = await evaluate(`document.querySelector('#saveReceiptQr').href`);
  assert.ok(imageUrl.startsWith('data:image/png;base64,'), 'The receipt offers a downloadable PNG');
  const qrFile = path.join(output, 'receipt-qr.png');
  fs.writeFileSync(qrFile, Buffer.from(imageUrl.split(',')[1], 'base64'));
  const unrelated = require('qrcode-generator')(0, 'M');
  unrelated.addData('https://example.test/');
  unrelated.make();
  const unrelatedFile = path.join(output, 'unrelated-qr.svg');
  fs.writeFileSync(unrelatedFile, unrelated.createSvgTag({ cellSize: 8 }));

  await click('.receipt-qr-actions a[href="scanqr.html"]');
  await waitFor(`location.pathname === '/scanqr.html' && Boolean(document.querySelector('#scanFile'))`, 'receipt link to scanner');
  assert.equal(await evaluate(`Boolean(document.querySelector('#scanToken, #scanTokenForm'))`), false);
  assert.equal(await evaluate(`document.querySelector('#scanBtn').disabled`), true);
  await click('#scanBtn');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 400);
  await evaluate('navigator.mediaDevices.getUserMedia = undefined');
  await click('#cameraStart');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('Upload a saved QR image from Receipts')`, 'camera API missing');
  assert.equal(await evaluate(`document.querySelector('#cameraPreview').hidden && !document.querySelector('#scanFile').disabled`), true);
  const document = await call('DOM.getDocument');
  const input = await call('DOM.querySelector', { nodeId: document.root.nodeId, selector: '#scanFile' });
  await call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [unrelatedFile] });
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('not a Gunpla Hub receipt')`, 'unrelated QR rejected');
  assert.equal(await evaluate(`document.querySelector('#scanBtn').disabled`), true);
  await call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [qrFile] });
  await waitFor(`!document.querySelector('#scanBtn').disabled`, 'saved QR image decodes');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 400);
  await click('#scanBtn');
  await waitFor(`document.querySelector('#scanStatus')?.innerText.includes('10 points added')`, 'older QR claim');
  results.push({ check: 'Without a camera API, an uploaded older receipt QR adds 10 points to the existing balance', passed: true });

  await evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    throw new DOMException('Camera permission denied for this test', 'NotAllowedError');
  }; true`);
  await click('#cameraStart');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('site or device settings')`, 'permission failure guidance');
  assert.equal(await evaluate(`document.querySelector('#cameraStart').hidden || document.querySelector('#cameraStart').disabled || document.querySelector('#scanFile').disabled`), false);
  const simulateCamera = source => evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    const image = new Image();
    image.src = ${JSON.stringify(source)};
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 1280; canvas.height = 720;
    const context = canvas.getContext('2d');
    const stream = canvas.captureStream(10);
    window.testCameraTrack = stream.getVideoTracks()[0];
    const timer = setInterval(() => {
      if (window.testCameraTrack.readyState === 'ended') { clearInterval(timer); return; }
      context.fillStyle = 'white';
      context.fillRect(0, 0, 1280, 720);
      context.drawImage(image, 440, 160, 400, 400);
    }, 100);
    return stream;
  }; true`);
  await simulateCamera(imageUrl);
  await click('#cameraStart');
  await waitFor(`!document.querySelector('#scanBtn').disabled && window.testCameraTrack?.readyState === 'ended'`, 'camera decodes the receipt and releases its track');
  await click('#scanBtn');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('already claimed')`, 'repeat scan status');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 410);
  results.push({ check: 'Scanner handles denied permission and reads a camera stream; a repeat scan awards no extra points', passed: true });

  const pickup = await api('/buyer/reservations', buyerA.token, 'POST', {
    productId: 'BROWSER-HG', quantity: 1, requestId: crypto.randomUUID()
  });
  assert.equal(pickup.status, 201);
  await navigate('points.html');
  await waitFor(`document.querySelector('.wallet h2')?.textContent === '410 pts'`, 'persisted wallet');
  assert.equal((await api(`/buyer/reservations/${pickup.data.id}`, seller.token, 'PATCH', { status: 'Completed' })).status, 200);
  await waitFor(`document.querySelector('.wallet h2')?.textContent === '510 pts'`, 'wallet refresh after pickup', 250);
  results.push({ check: 'Open wallet updates after the store confirms another pickup', passed: true });
  assert.equal((await api('/buyer/store/rewards', secondSeller.token, 'PUT', { rewardIds: ['reward-panel'] })).status, 200);
  assert.equal((await api('/products', secondSeller.token, 'POST', {
    id: 'SECOND-HG', name: 'Second HG Kit', grade: 'HG', skill: 'Beginner', price: 1000, stock: 2
  })).status, 201);
  const secondPickup = await api('/buyer/reservations', buyerA.token, 'POST', {
    productId: 'SECOND-HG', quantity: 1, requestId: crypto.randomUUID()
  });
  assert.equal(secondPickup.status, 201);
  assert.equal((await api(`/buyer/reservations/${secondPickup.data.id}`, secondSeller.token, 'PATCH', { status: 'Completed' })).status, 200);
  await navigate('points.html');
  await waitFor(`document.querySelectorAll('.wallet').length === 2`, 'two store wallets');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.wallet h2')].map(h => h.textContent)`), ['510 pts', '100 pts']);
  assert.equal(await evaluate(`new Set([...document.querySelectorAll('.wallet h3')].map(h => h.textContent)).size`), 2);
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1`), false, 'multiple store wallets fit at 320px');
  await click(`.wallet[data-store-id="${secondPickup.data.storeId}"] a`);
  await waitFor(`Boolean(document.querySelector('.redeem-btn[data-id="reward-panel"][data-store-id="${secondPickup.data.storeId}"]:disabled'))`, 'only the second store reward');
  assert.equal(await evaluate(`document.querySelectorAll('.redeem-btn').length`), 1);
  assert.equal(await evaluate(`document.body.innerText.includes('Earn 250 more points here')`), true);
  await navigate('rewards.html');
  await waitFor(`Boolean(document.querySelector('.redeem-btn[data-id="reward-panel"]:not(:disabled)'))`, 'available reward');
  assert.equal(await evaluate(`new Set([...document.querySelectorAll('.redeem-btn[data-id="reward-panel"]')].map(el => el.getAttribute('aria-label'))).size`), 2, 'reward actions announce the issuing store');
  assert.equal(await evaluate(`document.querySelector('.redeem-btn[data-id="reward-panel"]:disabled').dataset.storeId`), secondPickup.data.storeId);
  assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1`), false, 'multiple store rewards fit at 320px');
  await call('Emulation.clearDeviceMetricsOverride');
  results.push({ check: 'Same-name stores show distinct balances and cannot combine points for an identical reward', passed: true });
  await click('.redeem-btn[data-id="reward-panel"]:not(:disabled)');
  assert.equal(await evaluate(`document.querySelector('#modalBody').innerText.includes('160 points left')`), true);
  await click('#confirmRedeem');
  await waitFor(`document.querySelector('#modalBody')?.textContent.toLowerCase().includes('reward redeemed')`, 'redemption');
  const afterRedemption = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(afterRedemption.wallets.find(w => w.storeId === pickup.data.storeId).balance, 160);
  assert.equal(afterRedemption.wallets.find(w => w.storeId === secondPickup.data.storeId).balance, 100);
  results.push({ check: 'A 350 point reward leaves 160 at the chosen store and the other 100 untouched', passed: true });

  await click('#modalClose');
  const redeemLimited = `.redeem-btn[data-id="${limited.id}"][data-store-id="${pickup.data.storeId}"]`;
  await click(`${redeemLimited}:enabled`);
  assert.ok(await evaluate(`document.querySelector('#modalBody').innerText.includes('within 7 days')`));
  await click('#confirmRedeem');
  await waitFor(`document.querySelector('#pickupQrImage')?.naturalWidth > 0`, 'waiting reward QR');
  const abandoned = (await api('/buyer/summary', buyerA.token)).data.redemptions.find(row => row.rewardId === limited.id);
  assert.equal(await evaluate(`document.querySelector('.pickup-pass time').dateTime`), abandoned.collectBy);
  // Move just this pickup's deadline in the disposable database while the buyer has its QR open.
  await mongoose.model('RewardRedemption').updateOne({ id: abandoned.id }, { collectBy: new Date(Date.now() - 1000) });
  await waitFor(`!document.querySelector('#pickupQrImage') && document.querySelector('.history-list')?.textContent.includes('points returned to your wallet')`, 'automatic pickup refund');
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-pickup-id="${abandoned.id}"] .show-pickup-qr'))`), false);
  assert.deepEqual((await api('/buyer/summary', buyerA.token)).data.wallets, afterRedemption.wallets);
  await navigate('points.html');
  await waitFor(`document.querySelector('.history-list')?.textContent.includes('Pickup refund')`, 'refund activity');
  await navigate('rewards.html');
  await waitFor(`Boolean(document.querySelector('${redeemLimited}:enabled'))`, 'returned final unit available');
  results.push({ check: 'Buyer sees the seven-day deadline, automatic refund and stock return after pickup expiry', passed: true });
  await click(`${redeemLimited}:enabled`);
  assert.equal(await evaluate(`document.querySelector('#modalBody').innerText.includes('60 points')`), true);
  await click('#confirmRedeem');
  await waitFor(`document.querySelector('#modalBody')?.textContent.toLowerCase().includes('reward redeemed')`, 'custom reward redemption');
  await waitFor(`document.querySelector('${redeemLimited}:disabled')?.closest('.info-card').textContent.includes('Sold out')`, 'sold out with enough points for another redemption');
  const afterLimited = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(afterLimited.wallets.find(w => w.storeId === pickup.data.storeId).balance, 100);
  assert.equal(afterLimited.wallets.find(w => w.storeId === secondPickup.data.storeId).balance, 100);
  assert.equal(afterLimited.redemptions.find(row => row.rewardId === limited.id).cost, 60);
  const depleted = (await api('/buyer/store/rewards', seller.token)).data.rewards.find(item => item.id === limited.id);
  assert.equal(depleted.stock, 0);
  assert.equal(depleted.redeemed, 1);
  results.push({ check: 'Buyer pays the updated 60 points and the final reward unit sells out at that store', passed: true });

  await click('#modalClose');
  const panelPickup = afterLimited.redemptions.find(row => row.rewardId === 'reward-panel');
  const panelQrButton = `.show-pickup-qr[data-id="${panelPickup.id}"]`;
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 920, deviceScaleFactor: 1, mobile: true });
  await click(panelQrButton);
  await waitFor(`document.querySelector('#pickupQrImage')?.naturalWidth > 0`, 'buyer reward QR image');
  assert.equal(await evaluate(`document.querySelector('#pickupQrImage').src.startsWith('data:image/svg+xml;base64,')`), true);
  assert.equal(await evaluate(`document.querySelector('.modal-card').scrollWidth > document.querySelector('.modal-card').clientWidth + 1`), false, 'buyer pickup QR fits 320px');
  const pickupImage = await evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 720;
    canvas.getContext('2d').drawImage(document.querySelector('#pickupQrImage'), 0, 0, 720, 720);
    return canvas.toDataURL('image/png');
  })()`);
  const pickupFile = path.join(output, 'reward-pickup-qr.png');
  fs.writeFileSync(pickupFile, Buffer.from(pickupImage.split(',')[1], 'base64'));
  await click('#modalClose');
  await call('Emulation.clearDeviceMetricsOverride');
  results.push({ check: 'Buyers can reopen a scannable reward pickup QR from history on a phone', passed: true });

  await logout();
  await login(seller);
  const uploadPickup = async file => {
    const { root } = await call('DOM.getDocument');
    const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '#rewardScanFile' });
    await call('DOM.setFileInputFiles', { nodeId, files: [file] });
  };
  await uploadPickup(qrFile);
  await waitFor(`document.querySelector('#rewardScanStatus')?.textContent.includes('not a Gunpla Hub reward QR')`, 'receipt rejected at reward pickup');
  assert.equal(await evaluate(`Boolean(document.querySelector('#confirmRewardPickup'))`), false);
  await simulateCamera(pickupImage);
  await click('#rewardCameraStart');
  await waitFor(`Boolean(document.querySelector('#confirmRewardPickup')) && window.testCameraTrack?.readyState === 'ended'`, 'reward camera verifies and stops');
  assert.equal(await evaluate(`document.querySelector('#rewardPickupResult').textContent.includes(${JSON.stringify(panelPickup.title)})`), true);
  const panelStatus = async () => (await api('/buyer/summary', buyerA.token)).data.redemptions.find(row => row.id === panelPickup.id);
  assert.equal((await panelStatus()).status, 'Ready for pickup');
  results.push({ check: 'Seller camera rejects receipt codes and verifies the reward without collecting it', passed: true });
  await click('#confirmRewardPickup');
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('Pickup confirmed')`, 'QR pickup confirmation');
  await uploadPickup(pickupFile);
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('already collected')`, 'repeat reward QR blocked');
  assert.equal(await evaluate(`Boolean(document.querySelector('#confirmRewardPickup'))`), false);
  const collected = await panelStatus();
  assert.equal(collected.status, 'Collected');
  assert.ok(collected.collectedAt);
  assert.deepEqual((await api('/buyer/summary', buyerA.token)).data.wallets, afterLimited.wallets);
  results.push({ check: 'Seller confirms a QR pickup once and a repeat upload cannot issue another reward or spend points', passed: true });

  await evaluate(`document.querySelector('#rewardPickupCode').value = '${abandoned.code}'; document.querySelector('#rewardPickupForm').requestSubmit();`);
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('points refunded')`, 'seller sees expired reward');
  assert.equal(await evaluate(`Boolean(document.querySelector('#confirmRewardPickup'))`), false);
  results.push({ check: 'Seller sees the refund and cannot confirm an expired manual pickup code', passed: true });
  await evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    throw new DOMException('Camera busy for this test', 'NotReadableError');
  }; true`);
  await click('#rewardCameraStart');
  await waitFor(`document.querySelector('#rewardScanStatus')?.textContent.includes('Close other apps') &&
    document.querySelector('#rewardScanStatus').textContent.includes('manual pickup code')`, 'camera busy guidance');
  assert.equal(await evaluate(`document.querySelector('#rewardCameraPreview').hidden && !document.querySelector('#rewardPickupCode').disabled`), true);
  const pickupCode = afterLimited.redemptions.find(row => row.rewardId === limited.id && row.status === 'Ready for pickup').code;
  const submitPickup = () => evaluate(`document.querySelector('#rewardPickupCode').value = '${pickupCode}'; document.querySelector('#rewardPickupForm').requestSubmit();`);
  await submitPickup();
  await waitFor(`Boolean(document.querySelector('#confirmRewardPickup'))`, 'verified reward pickup');
  assert.equal(await evaluate(`document.querySelector('#rewardPickupResult').textContent.includes('Limited decal sheet')`), true);
  results.push({ check: 'A busy camera leaves manual pickup verification available to the seller', passed: true });
  await interruptWrite('/buyer/store/redemptions/verify');
  await click('#confirmRewardPickup');
  await loseResponse(`document.querySelector('#rewardPickupCode').disabled && Boolean(document.querySelector('#rewardPickupResult [data-feedback="pending"]'))`);
  await waitFor(`Boolean(document.querySelector('#checkRewardPickup')) && !document.querySelector('#confirmRewardPickup')`, 'status check on interrupted pickup');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith('/buyer/store/redemptions/verify')) {
        window.verificationOnly = JSON.parse(options.body).confirm === false;
        window.fetch = original;
      }
      return original(url, options);
    };
  })()`);
  await click('#checkRewardPickup');
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('already collected')`, 'lost pickup confirmation verified');
  assert.equal(await evaluate('window.verificationOnly'), true);
  results.push({ check: 'An interrupted reward confirmation only checks the code and never repeats the handoff', passed: true });
  await submitPickup();
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('already collected')`, 'used code');
  assert.equal(await evaluate(`Boolean(document.querySelector('#confirmRewardPickup'))`), false);
  results.push({ check: 'Store verifies a pickup code once and sees a warning on repeat presentation', passed: true });
  await waitFor(`document.querySelector('${limitedCard}')?.innerText.includes('Sold out')`, 'depleted seller stock');
  await click(`${limitedCard} .reward-edit`);
  await evaluate(`document.querySelector('#rewardStock').value = '5'`);
  assert.equal((await api('/buyer/store/rewards/' + limited.id, seller.token, 'PATCH', {
    version: depleted.version, stock: 3
  })).status, 200);
  await click('#sellerStockRefresh');
  await waitFor(`document.querySelector('#sellerStockSync').parentElement.dataset.state === 'live'`, 'stock check while editing');
  assert.equal(await evaluate(`document.querySelector('#rewardStock').valueAsNumber`), 5);
  await click('#saveStoreReward');
  await waitFor(`document.querySelector('#sellerRewardError')?.innerText.includes('changed')`, 'stale restock rejected');
  await click('#cancelStoreReward');
  await click('#sellerStockRefresh');
  await waitFor(`document.querySelector('${limitedCard}')?.innerText.includes('3 left')`, 'restock synced after editing');
  results.push({ check: 'Stock checks preserve a reward draft and sync another session’s restock after a stale edit', passed: true });
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 920, deviceScaleFactor: 1, mobile: true });
  await click('#addStoreReward');
  await evaluate(`document.querySelector('#rewardMode').value='product'; document.querySelector('#rewardMode').dispatchEvent(new Event('change'));`);
  assert.equal(await evaluate(`document.querySelector('#rewardProduct').disabled`), false);
  assert.equal(await evaluate(`document.querySelector('#rewardStock').disabled`), true);
  assert.equal(await evaluate(`document.querySelector('#sellerRewards').scrollWidth <= document.querySelector('#sellerRewards').clientWidth + 1`), true);
  await click('#cancelStoreReward');
  await call('Emulation.clearDeviceMetricsOverride');
  results.push({ check: 'Mobile reward form offers shared product inventory without a second stock count', passed: true });
  await logout();
  await login(buyerA);
  await navigate('rewards.html');
  await waitFor(`document.querySelector('.history-list')?.textContent.includes('Collected')`, 'collected status in buyer reward history');
  assert.equal(await evaluate(`Boolean(document.querySelector('${panelQrButton}'))`), false);
  assert.equal(await evaluate(`document.querySelectorAll('.show-pickup-qr').length`), 0);
  results.push({ check: 'After pickup, buyer history no longer offers either collected reward QR', passed: true });
  await click(`${redeemLimited}:enabled`);
  await click('#confirmRedeem');
  await waitFor(`document.querySelector('#pickupQrImage')?.naturalWidth > 0`, 'QR displayed immediately after redemption');
  const originalImage = await evaluate(`document.querySelector('#pickupQrImage').src`);
  const openPass = (await api('/buyer/summary', buyerA.token)).data;
  const pendingPass = openPass.redemptions.find(row => row.status === 'Ready for pickup');
  assert.equal(pendingPass.rewardId, limited.id);
  // Advance the isolated browser clock only. The backend still checks real expiry.
  await evaluate(`window.testRealNow = Date.now; Date.now = () => window.testRealNow() + 301000; true`);
  await waitFor(`document.querySelector('#pickupQrImage')?.hidden && !document.querySelector('#refreshPickupQr')?.hidden`, 'expired image hidden');
  await evaluate(`Date.now = window.testRealNow; true`);
  await click('#refreshPickupQr');
  await waitFor(`document.querySelector('#pickupQrImage')?.naturalWidth > 0`, 'renewed pickup QR');
  assert.notEqual(await evaluate(`document.querySelector('#pickupQrImage').src`), originalImage);
  const renewedPass = (await api('/buyer/summary', buyerA.token)).data;
  assert.deepEqual(renewedPass.wallets, openPass.wallets);
  assert.equal(renewedPass.redemptions.length, openPass.redemptions.length);
  results.push({ check: 'Expired QR disappears and refreshes without a second redemption or point charge', passed: true });
  const handedOver = await api('/buyer/store/redemptions/verify', seller.token, 'POST', { code: pendingPass.code, confirm: true });
  assert.equal(handedOver.status, 200);
  await waitFor(`document.querySelector('.modal.show #modalBody h2')?.textContent === 'Pickup confirmed' && !document.querySelector('#pickupQrImage')`, 'buyer sees handoff confirmation without refresh');
  assert.equal(await evaluate(`document.querySelectorAll('.show-pickup-qr').length`), 0);
  assert.equal(await evaluate(`document.querySelector('.history-list').textContent.includes('Manual code')`), true);
  results.push({ check: 'An open QR closes after manual fulfillment and buyer history reflects the handoff', passed: true });

  // Give duplicate attempts enough points and stock to succeed if recovery fails.
  const recoveryOffer = { title: 'Recovery decal', description: 'One decal', cost: 5, stock: 10, enabled: true };
  const created = await api('/buyer/store/rewards', secondSeller.token, 'POST', recoveryOffer);
  assert.equal(created.status, 201);
  const recoveryId = created.data.rewards.find(item => item.title === recoveryOffer.title).id;
  const recoveryButton = `.redeem-btn[data-id="${recoveryId}"]:enabled`;
  const recoveryStore = secondPickup.data.storeId;
  const walletBalance = snapshot => snapshot.wallets.find(w => w.storeId === recoveryStore).balance;
  const pickupRequests = [];
  const recordRequest = req => {
    if (req.url === '/api/buyer/redemptions' || req.url.startsWith('/api/buyer/redemptions/by-request/')) {
      pickupRequests.push(`${req.method} ${req.url}`);
    }
  };
  server.prependListener('request', recordRequest);
  await navigate(`rewards.html?store=${recoveryStore}`);
  for (const mode of ['same dialog', 'closed dialog', 'page reload', 'before send']) {
    await waitFor(`Boolean(document.querySelector('${recoveryButton}'))`, 'available recovery reward');
    const before = (await api('/buyer/summary', buyerA.token)).data;
    const beforeSend = mode === 'before send';
    pickupRequests.length = 0;
    // Drop only the first response after the real API commits, or interrupt before sending.
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = async (url, options) => {
        if (options?.method !== 'POST' || !String(url).endsWith('/buyer/redemptions')) return original(url, options);
        window.fetch = original;
        window.testRequestId = JSON.parse(options.body).requestId;
        if (!${beforeSend}) {
          const response = await original(url, options);
          if (response.status !== 201) return response;
        }
        throw new TypeError('Test connection interrupted');
      };
    })()`);
    await click(recoveryButton);
    await waitFor(`Boolean(document.querySelector('.modal.show #confirmRedeem:enabled'))`, 'new redemption confirmation');
    await click('#confirmRedeem');
    await waitFor(`document.querySelector('#redeemError[data-feedback="warning"]')?.textContent.includes('Redemption unconfirmed') &&
      document.querySelector('#confirmRedeem:enabled')?.textContent === 'Check status'`, mode);
    const key = await evaluate('window.testRequestId');
    assert.ok(key);
    const check = 'GET /api/buyer/redemptions/by-request/' + key;
    const post = 'POST /api/buyer/redemptions';
    if (mode === 'closed dialog') {
      await click('#modalClose');
      await waitFor(`Boolean(document.querySelector('#checkPendingRedemption:enabled'))`, 'pending after close');
      await click('#checkPendingRedemption');
    } else if (mode === 'page reload') {
      await call('Page.reload');
    } else {
      await click('#confirmRedeem');
      if (beforeSend) {
        await waitFor(`document.querySelector('#confirmRedeem:enabled')?.textContent === 'Retry redemption'`, 'explicit retry');
        assert.deepEqual(pickupRequests, [check], 'checking a missing request must not spend points');
        await click('#confirmRedeem');
      }
    }
    await waitFor(`document.querySelector('#pickupQrImage')?.naturalWidth > 0`, 'recovered pickup after ' + mode);
    assert.deepEqual(pickupRequests, beforeSend ? [check, check, post] : [post, check], mode);
    const after = (await api('/buyer/summary', buyerA.token)).data;
    const newPickups = after.redemptions.filter(r => !before.redemptions.some(old => old.id === r.id));
    assert.equal(newPickups.length, 1);
    assert.equal(newPickups[0].rewardId, recoveryId);
    assert.equal((await mongoose.model('RewardRedemption').findOne({ id: newPickups[0].id })).requestId, key);
    assert.equal(await evaluate(`document.querySelector('.pickup-pass details strong').textContent`), newPickups[0].code);
    assert.equal(walletBalance(before) - walletBalance(after), recoveryOffer.cost);
    const current = (await api('/buyer/store/rewards', secondSeller.token)).data.rewards.find(r => r.id === recoveryId);
    assert.equal(current.stock, recoveryOffer.stock - after.redemptions.filter(r => r.rewardId === recoveryId).length);
    await click('#modalClose');
    results.push({ check: `Interrupted redemption (${mode}) recovers the original request with one debit and one pickup`, passed: true });
  }
  server.removeListener('request', recordRequest);
  await logout();
  await evaluate(`localStorage.setItem('gunpla.receipts.v1',JSON.stringify([{id:'POISON-RECEIPT',points:999999}]));localStorage.setItem('gunpla.transactions.v1',JSON.stringify([{receiptId:'POISON-RECEIPT',points:999999}]));localStorage.setItem('gunpla.redemptions.v1',JSON.stringify([{title:'POISON-REWARD'}]));`);
  await login(buyerB);
  await navigate('points.html');
  await waitFor(`document.querySelector('.wallet h2')?.textContent === '0 pts'`, 'isolated buyer wallet');
  assert.equal(await evaluate(`document.body.innerText.includes('POISON-')`), false);
  await navigate('receipts.html');
  await waitFor(`!document.querySelector('#buyerLoading')`, 'second buyer receipts');
  assert.equal(await evaluate(`document.querySelectorAll('.receipt-card,.reservation-card').length`), 0);
  const other = (await api('/buyer/summary', buyerB.token)).data;
  assert.equal(other.balance, 0);
  assert.equal(other.receipts.length, 0);
  assert.equal(other.redemptions.length, 0);
  results.push({ check: 'Buyer switch clears prior receipts/points/rewards and ignores legacy browser data', passed: true });
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: true });
  await navigate('index.html');
  await waitFor(`document.querySelector('#buyerOverview .buyer-overview-grid strong')?.textContent === '0' && document.querySelector('#featuredProducts .reserve-btn:enabled')`, 'first reservation from an empty hub');
  assert.ok(await evaluate(`document.querySelector('.brand').offsetHeight >= 44`));
  await click('#menuBtn');
  await evaluate(`document.querySelector('.nav-menu-trigger').focus()`);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
  assert.equal(await evaluate(`document.activeElement.pathname`), '/receipts.html');
  await evaluate(`document.querySelector('#logoutBtn').focus()`);
  assert.equal(await evaluate(`document.querySelector('#menuBtn').getAttribute('aria-expanded')`), 'false');
  results.push({ check: 'Mobile navigation supports keyboard shortcuts and collapses when focus leaves', passed: true });
  await click('#featuredProducts .reserve-btn:enabled');
  await waitFor(`document.querySelector('.modal.show .transaction-summary')`, 'first hold summary');
  await click('#modalClose');
  await waitFor(`document.querySelector('#buyerOverview .buyer-overview-grid strong')?.textContent === '1' && document.querySelector('#buyerOverview .next-pickup')`, 'hub shows new pickup without navigation');
  const firstHold = (await api('/buyer/summary', buyerB.token)).data.reservations[0];
  assert.equal((await api('/buyer/reservations/' + firstHold.id, buyerB.token, 'PATCH', { status: 'Cancelled' })).status, 200);
  results.push({ check: 'The first reservation updates the buyer hub immediately and shows the pickup deadline', passed: true });
  await mongoose.connection.collection('loyaltywallets').insertOne({
    buyerId: other.accountId, balance: 75, lifetimeEarned: 75, lifetimeSpent: 0
  });
  await navigate('points.html');
  await waitFor(`document.querySelector('.wallet-review')?.textContent.includes('75 pts')`, 'old balance review notice');
  assert.equal(await evaluate(`document.querySelector('.wallet h2').textContent`), '0 pts');
  results.push({ check: 'Unmatched previous points are shown for review and kept out of spendable balances', passed: true });
  for (const width of [1440, 390, 320]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
    for (const page of ['login.html', 'receipts.html', 'scanqr.html', 'points.html', 'rewards.html']) {
      await navigate(page);
      await waitFor(`!document.querySelector('#buyerLoading')`, 'loaded buyer page');
      assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth + 1`), false, `${page} overflow at ${width}px`);
      results.push({ check: `${page} fits ${width}px`, passed: true });
    }
  }
  await logout();
  const newSeller = { role: 'seller', email: 'new-browser-seller@test.invalid' };
  await click('[data-auth-tab="register"]');
  await evaluate(`
    document.querySelector('#registerRole').value = 'seller';
    document.querySelector('#registerRole').dispatchEvent(new Event('change'));
    document.querySelector('#registerUsername').value = 'New Browser Seller';
    document.querySelector('#registerEmail').value = ${JSON.stringify(newSeller.email)};
    document.querySelector('#registerPassword').value = ${JSON.stringify(password)};
    document.querySelector('#registerStoreName').value = 'New Browser Shop';
    document.querySelector('#registerStoreLocation').value = 'Baguio';
    document.querySelector('#registerForm').requestSubmit();
  `);
  await waitFor(`location.pathname === '/seller-dashboard.html' && location.search === '?registration=pending' &&
    document.querySelector('#verificationEmail')?.value === ${JSON.stringify(newSeller.email)}`, 'new seller sent to dashboard verification');
  assert.equal(await evaluate(`Boolean(localStorage.getItem('token') || document.querySelector('#sellerStock'))`), false);
  assert.equal((await api('/auth/login', null, 'POST', { email: newSeller.email, password })).status, 403);
  const newSellerMail = fs.readdirSync(process.env.EMAIL_OUTBOX_DIR)
    .map(file => JSON.parse(fs.readFileSync(path.join(process.env.EMAIL_OUTBOX_DIR, file), 'utf8')))
    .find(mail => mail.to === newSeller.email);
  const verificationUrl = newSellerMail.html.match(/href="([^"]+)"/)[1];
  await call('Page.navigate', { url: verificationUrl });
  await waitFor(`document.querySelector('#authStatus')?.textContent.includes('Email verified')`, 'seller verification link');
  await login(newSeller);
  await click('#menuBtn');
  assert.equal(await evaluate(`[...document.querySelectorAll('#navLinks a')].every(link => link.pathname === '/seller-dashboard.html')`), true);
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth + 1'), false);
  results.push({ check: 'New seller registration lands on the dashboard, preserves verification and signs in on mobile', passed: true });
  const otherEvent = await api('/events', seller.token, 'POST', {
    title: 'Other seller event', description: 'Separate seller account.', type: 'Workshop', status: 'sample'
  });
  assert.equal(otherEvent.status, 201);
  await click('#navLinks a[href$="?view=events"]');
  await waitFor(`location.pathname === '/seller-dashboard.html' && Boolean(document.querySelector('#eventForm'))`, 'seller event form');
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth + 1'), false);
  await evaluate(`(() => {
    const form = document.querySelector('#eventForm');
    const fields = { title: 'Seller workshop', description: 'Build together.', type: 'Workshop',
      date: '2035-08-10', startTime: '11:00', endTime: '14:00', venue: 'Test venue',
      address: 'Test road', fee: 0, capacity: 12 };
    for (const [name, value] of Object.entries(fields)) form.elements.namedItem(name).value = value;
    form.requestSubmit();
  })()`);
  await waitFor(`document.querySelector('#sellerEventStatus')?.textContent.includes('Seller workshop published') && document.querySelector('.event-edit')`, 'seller event published');
  const workshop = (await api('/events')).data.events.find(item => item.title === 'Seller workshop');
  assert.ok(workshop.rsvpOpen);
  assert.equal(await evaluate(`document.querySelectorAll('.seller-event').length`), 1);
  assert.equal(await evaluate(`document.querySelector('.seller-event h2').textContent`), workshop.title);
  assert.equal(await evaluate(`Boolean(document.querySelector('.event-attendees, .event-rsvp'))`), false);
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth + 1'), false);
  results.push({ check: 'Seller publishes a public workshop from the mobile dashboard', passed: true });
  assert.equal((await api(`/events/${workshop.id}/rsvp`, buyerA.token, 'PUT')).status, 200);
  await click('.event-edit');
  assert.equal(await evaluate(`document.querySelector('#eventForm [name="venue"]').value`), 'Test venue');
  await evaluate(`document.querySelector('#eventForm [name="venue"]').value = 'Corrected venue';
    document.querySelector('#eventForm').requestSubmit()`);
  await waitFor(`document.querySelector('.seller-event')?.textContent.includes('Corrected venue')`, 'seller event corrected');
  await navigate('seller-dashboard.html?view=events');
  await waitFor(`document.querySelector('.seller-event')?.textContent.includes('Corrected venue')`, 'seller edits survive reload');
  assert.equal(await evaluate(`document.querySelector('.seller-event .event-status').textContent`), '1 going');
  results.push({ check: 'My events shows only the creator’s events and edits keep existing RSVPs', passed: true });

  const confirmCancel = async accept => {
    const handleDialog = event => {
      if (JSON.parse(event.data).method === 'Page.javascriptDialogOpening') {
        call('Page.handleJavaScriptDialog', { accept });
      }
    };
    socket.addEventListener('message', handleDialog);
    try { await click('.event-cancel'); }
    finally { socket.removeEventListener('message', handleDialog); }
  };
  await confirmCancel(false);
  assert.equal(await evaluate(`document.querySelector('.seller-event .pill').textContent`), 'Confirmed');
  await confirmCancel(true);
  await waitFor(`document.querySelector('.seller-event .pill')?.textContent === 'Cancelled'`, 'seller cancellation');
  assert.equal(await evaluate(`Boolean(document.querySelector('.event-cancel'))`), false);
  assert.equal((await api(`/events/${workshop.id}/rsvp`, buyerB.token, 'PUT')).status, 409);
  await logout();
  await navigate('events.html');
  await waitFor(`Array.from(document.querySelectorAll('.event-card')).some(card =>
    card.textContent.includes('Seller workshop') && card.textContent.includes('Corrected venue') &&
    card.querySelector('.event-status')?.textContent === 'Cancelled' && card.querySelector('.event-rsvp')?.disabled)`, 'cancelled event in public listings');
  results.push({ check: 'Seller can back out of cancellation or confirm it to close public RSVPs', passed: true });
  const rsvpEvent = await api('/events', seller.token, 'POST', {
    title: 'Filter during RSVP', type: 'Workshop', description: 'A test listing only.', status: 'confirmed',
    date: '2035-09-04', startTime: '13:00', endTime: '16:00', venue: 'Test venue', address: 'Test address',
    organizer: 'Test organizer', fee: 0, capacity: 3
  });
  assert.equal(rsvpEvent.status, 201);
  await login(buyerB);
  await navigate('events.html');
  await waitFor(`Boolean(document.querySelector('.event-rsvp:enabled'))`, 'workshop open for RSVP');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = async (url, options) => {
      if (!url.endsWith('/rsvp')) return original(url, options);
      window.fetch = original;
      const response = await original(url, options);
      await new Promise(resolve => { window.releaseRsvp = resolve; });
      return response;
    };
    const search = document.querySelector('#eventSearch');
    search.value = 'Filter during RSVP';
    search.dispatchEvent(new Event('input'));
  })()`);
  await click('.event-rsvp:enabled');
  await waitFor(`Boolean(window.releaseRsvp)`, 'RSVP pending');
  await click('[data-scope="open"]');
  assert.equal(await evaluate(`document.querySelector('.event-rsvp').disabled && document.querySelector('#reloadEvents').disabled`), true);
  await evaluate('window.releaseRsvp()');
  await waitFor(`document.querySelector('.event-action-status[data-feedback="success"]')?.textContent.includes('RSVP confirmed') &&
    document.querySelector('.event-rsvp:enabled')?.textContent === 'Cancel RSVP'`, 'updated card after filtering');
  await click('[data-scope="going"]');
  await click('.event-rsvp');
  await waitFor(`document.querySelector('#eventCount').textContent.includes('RSVP cancelled') && !document.querySelector('.event-rsvp')`, 'cancel in My RSVPs');
  results.push({ check: 'Filtering while an RSVP saves keeps the live action disabled and updates the current card', passed: true });
  await logout();
  const admin = { username: 'Review Admin', email: 'review-admin@test.invalid', role: 'admin' };
  await require('../../models/User').create({ ...admin, isVerified: true, password: await require('bcryptjs').hash(password, 4) });
  await login(admin);
  await navigate('discover.html');
  await waitFor(`Boolean(document.querySelector('.product-body a[href^="admin-dashboard.html?product="]'))`, 'admin moderation link');
  for (const width of [361, 380, 381, 320]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: true });
    assert.ok(await evaluate(`document.fonts.ready.then(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      return rect('.brand b').right <= rect('#menuBtn').left && rect('#menuBtn').right <= rect('#logoutBtn').left;
    })`), `Brand, menu and logout are separate at ${width}px`);
  }
  results.push({ check: 'Mobile admin header keeps the logo, menu and logout separate', passed: true });
  assert.equal(await evaluate(`!document.querySelector('.reserve-btn, .view-kit')`), true);
  const reviewedTitle = await evaluate(`document.querySelector('.product-title').textContent`);
  await click('.product-body a[href^="admin-dashboard.html?product="]');
  await waitFor(`document.querySelector('#productDialog')?.open`, 'admin listing review');
  assert.equal(await evaluate(`document.querySelector('#productName').value`), reviewedTitle);
  await click('#closeEditor');
  await waitFor(`document.querySelector('#reviewCount')?.textContent.includes('awaiting review')`, 'live video review count');
  assert.equal(await evaluate(`document.querySelectorAll('#moderationLinks a').length`), 3);
  await click('#reviewRestock');
  assert.equal(await evaluate(`document.querySelector('#statusFilter').value`), 'restock');
  await click('#clearFiltersBtn');
  assert.equal(await evaluate(`document.querySelector('#statusFilter').value`), '');
  results.push({ check: 'Admin can moderate storefront listings and filter low inventory without buyer controls', passed: true });
  await navigate('admin-dashboard.html');
  await waitFor(`Boolean(document.querySelector('#databaseMonitor'))`, 'administrator database checks');
  await click('#databaseMonitor summary');
  await waitFor(`document.querySelector('#databaseReport')?.textContent.includes('Overdue reservations')`, 'live health metrics');
  assert.equal(await evaluate(`document.querySelector('#databaseHealth').textContent`), 'Needs attention');
  results.push({ check: 'Only administrators see the monitor and missing worker heartbeats are visible', passed: true });
  const pickups = mongoose.connection.db.collection('rewardredemptions');
  const cleanup = await pickups.createIndex({ collectBy: 1 }, { name: 'legacy_cleanup', expireAfterSeconds: 315360000 });
  try {
    await click('#refreshDatabase');
    await waitFor(`document.querySelector('#databaseReport [role="alert"]')?.textContent.includes('redemptions are paused')`, 'TTL warning');
  } finally { await pickups.dropIndex(cleanup); }
  await click('#refreshDatabase');
  await waitFor(`document.querySelector('#databaseReport')?.textContent.includes('Unsafe reward TTL indexes') &&
    !document.querySelector('#databaseReport [role="alert"]')`, 'TTL warning cleared');
  results.push({ check: 'Admin monitor flags a legacy reward TTL index and clears the warning after removal', passed: true });
  const reconciliation = require('../../utils/reconciliation');
  const reviewDraft = '[data-review-issue="inventory:browser-draft"] textarea[name="note"]';
  await reconciliation.report('inventory', 'browser-draft');
  await click('#refreshDatabase');
  await waitFor(`Boolean(document.querySelector('${reviewDraft}'))`, 'inventory review form');
  await evaluate(`(() => {
    const field = document.querySelector('${reviewDraft}');
    field.value = 'Checked the stock ledger';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).includes('/admin/database?')) return original(url, options);
      window.fetch = original;
      window.testDatabaseFailure = true;
      return Promise.reject(new TypeError('Database checks offline'));
    };
  })()`);
  await click('#refreshDatabase');
  await waitFor(`window.testDatabaseFailure && !document.querySelector('#refreshDatabase').disabled`, 'failed database refresh');
  assert.equal(await evaluate(`document.querySelector('${reviewDraft}')?.value`), 'Checked the stock ledger');
  await reconciliation.report('inventory', 'browser-other');
  await click('#refreshDatabase');
  await waitFor(`document.querySelector('[data-review-issue="inventory:browser-other"] textarea')?.value === ''`, 'fresh report with a second review');
  assert.equal(await evaluate(`document.querySelector('${reviewDraft}')?.value`), 'Checked the stock ledger');
  results.push({ check: 'Admin review draft stays with its issue through failed and successful refreshes', passed: true });
  assert.deepEqual(exceptions, []);
  results.push({ check: 'No uncaught browser JavaScript errors', passed: true });
  console.log(JSON.stringify({ passed: results.length, output, results }, null, 2));
}

main().catch(async error => {
  console.error(error);
  results.push({ check: 'Browser workflow', passed: false, error: error.message });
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
  if (mongoose.connection.readyState === 1 && /^gunpla_browser_test_/.test(mongoose.connection.name)) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (replica) await replica.stop();
});

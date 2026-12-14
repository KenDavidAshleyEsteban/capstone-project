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

  await login(buyerA);
  assert.equal(await evaluate('window.GUNPLA_SESSION.api'), `${base}/api`, 'the deployed page uses its own API without an injected override');
  await navigate('discover.html');
  await waitFor(`Boolean(document.querySelector('.reserve-btn[data-id="BROWSER-MG"]'))`, 'live catalog');
  await click('.reserve-btn[data-id="BROWSER-MG"]');
  await waitFor(`document.querySelector('#modalBody')?.textContent.toLowerCase().includes('reservation')`, 'reservation confirmation');
  let summary = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(summary.reservations.length, 1);
  assert.equal(summary.receipts.length, 0);
  assert.equal(summary.balance, 0);
  results.push({ check: 'Browser reservation holds stock without creating receipt or points', passed: true });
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

  await click('#navLinks a[href$="?view=products"]');
  await waitFor(`location.search === '?view=products' && document.querySelector('#addProductBtn')?.disabled === false`, 'seller catalog inside dashboard');
  assert.equal(await evaluate(`[...document.querySelectorAll('.sidebar a')].every(link => link.pathname === '/seller-dashboard.html')`), true);
  await click('#addProductBtn');
  await evaluate(`
    document.querySelector('#productName').value = 'Seller Dashboard Test Kit';
    document.querySelector('#productSku').value = 'SELLER-DASHBOARD-TEST';
    document.querySelector('#productGrade').value = 'HG';
    document.querySelector('#productPrice').value = 450;
    document.querySelector('#productStock').value = 2;
    document.querySelector('#productForm').requestSubmit();
  `);
  await waitFor(`document.querySelector('#toast')?.textContent.includes('added successfully')`, 'seller product saved');
  await click('.brand');
  await waitFor(`Boolean(document.querySelector('.seller-reservation-action[data-status="Completed"]'))`, 'seller pickup queue');
  results.push({ check: 'Seller manages products inside the dashboard and the logo returns to its overview', passed: true });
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
  await click('#confirmReservationUpdate');
  await waitFor(`!document.querySelector('#confirmReservationUpdate') && !document.querySelector('.seller-reservation-action[data-status="Completed"]')`, 'seller completion');
  await waitFor(`document.querySelector('${panelCard}')?.dataset.enabled === 'true'`, 'saved seller reward selection');
  summary = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(summary.receipts.length, 1);
  assert.equal(summary.receipts[0].points, 400);
  assert.equal(summary.receipts[0].qrToken, undefined);
  assert.equal(summary.balance, 400);
  assert.equal(await evaluate(`document.querySelector('#sellerRewards').innerText.includes('${summary.wallets[0].storeId.slice(-6).toUpperCase()}')`), true);
  assert.equal(summary.receipts[0].claimed, true);
  assert.equal(summary.transactions.length, 1);
  results.push({ check: 'Confirmed pickup immediately credits 400 points before the buyer signs in again', passed: true });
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
  results.push({ check: 'An older receipt QR adds 10 points to the existing balance', passed: true });

  await evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    throw new DOMException('Camera permission denied for this test', 'NotAllowedError');
  }; true`);
  await click('#cameraStart');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('Camera access failed')`, 'permission failure guidance');
  assert.equal(await evaluate(`document.querySelector('#cameraStart').disabled || document.querySelector('#scanFile').disabled`), false);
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

  const pickupCode = afterLimited.redemptions.find(row => row.rewardId === limited.id).code;
  const submitPickup = () => evaluate(`document.querySelector('#rewardPickupCode').value = '${pickupCode}'; document.querySelector('#rewardPickupForm').requestSubmit();`);
  await submitPickup();
  await waitFor(`Boolean(document.querySelector('#confirmRewardPickup'))`, 'verified reward pickup');
  assert.equal(await evaluate(`document.querySelector('#rewardPickupResult').textContent.includes('Limited decal sheet')`), true);
  await click('#confirmRewardPickup');
  await waitFor(`document.querySelector('#rewardPickupResult').textContent.includes('Pickup confirmed')`, 'pickup confirmation');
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

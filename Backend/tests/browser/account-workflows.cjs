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
  await Promise.all(['User', 'Product', 'Sale', 'Reservation', 'BuyerReceipt', 'LoyaltyWallet', 'PointClaim', 'RewardRedemption', 'Event']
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
    { username: 'Browser Seller', email: 'browser-seller@test.invalid', role: 'seller', storeName: 'Browser Test Store', storeLocation: 'Baguio' }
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
  const [buyerA, buyerB, seller] = accounts;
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
  const waitFor = async (expression, description) => {
    for (let attempt = 0; attempt < 100; attempt++) {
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
    window.GUNPLA_API_URL = location.origin + '/api';
    if (sessionStorage.getItem('watchSellerRoutes') && location.pathname !== '/seller-dashboard.html') {
      new MutationObserver(() => {
        if (document.querySelector('#app > *, .sidebar')) sessionStorage.setItem('sellerRouteRendered', location.pathname);
      }).observe(document, { childList: true, subtree: true });
    }
  ` });
  await call('Network.setBlockedURLs', { urls: ['*://*.tile.openstreetmap.org/*'] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  await login(buyerA);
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
  await click('.seller-reservation-action[data-status="Completed"]');
  await click('#confirmReservationUpdate');
  await waitFor(`!document.querySelector('#confirmReservationUpdate') && !document.querySelector('.seller-reservation-action[data-status="Completed"]')`, 'seller completion');
  summary = (await api('/buyer/summary', buyerA.token)).data;
  assert.equal(summary.receipts.length, 1);
  assert.equal(summary.receipts[0].points, 400);
  assert.equal(summary.receipts[0].qrToken, undefined);
  assert.equal(summary.balance, 0);
  results.push({ check: 'Seller completes pickup and creates a private QR receipt worth 400 points', passed: true });
  await logout();
  await navigate('discover.html');
  assert.equal(await evaluate(`Boolean(document.querySelector('.brand[href="index.html"]'))`), true);
  results.push({ check: 'Seller sign-out restores guest storefront access', passed: true });
  await login(buyerA);
  await navigate('receipts.html');
  await waitFor(`Boolean(document.querySelector('.view-receipt'))`, 'receipt');
  assert.equal(await evaluate(`Boolean(document.querySelector('.claim-receipt'))`), false, 'Receipts must require a QR scan to claim points');
  await click('.view-receipt');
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
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 0);
  const document = await call('DOM.getDocument');
  const input = await call('DOM.querySelector', { nodeId: document.root.nodeId, selector: '#scanFile' });
  await call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [unrelatedFile] });
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('not a Gunpla Hub receipt')`, 'unrelated QR rejected');
  assert.equal(await evaluate(`document.querySelector('#scanBtn').disabled`), true);
  await call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [qrFile] });
  await waitFor(`!document.querySelector('#scanBtn').disabled`, 'saved QR image decodes');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 0);
  await click('#scanBtn');
  await waitFor(`document.querySelector('#scanStatus')?.innerText.includes('400 points added')`, 'QR claim');
  results.push({ check: 'Only a receipt QR enables Claim; a downloaded QR image awards 400 points', passed: true });

  await evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    throw new DOMException('Camera permission denied for this test', 'NotAllowedError');
  }; true`);
  await click('#cameraStart');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('Camera access failed')`, 'permission failure guidance');
  assert.equal(await evaluate(`document.querySelector('#cameraStart').disabled || document.querySelector('#scanFile').disabled`), false);
  await evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    const image = new Image();
    image.src = ${JSON.stringify(imageUrl)};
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
  await click('#cameraStart');
  await waitFor(`!document.querySelector('#scanBtn').disabled && window.testCameraTrack?.readyState === 'ended'`, 'camera decodes the receipt and releases its track');
  await click('#scanBtn');
  await waitFor(`document.querySelector('#scanStatus')?.textContent.includes('already claimed')`, 'repeat scan status');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 400);
  results.push({ check: 'Scanner handles denied permission and reads a camera stream; a repeat scan awards no extra points', passed: true });

  await navigate('points.html');
  await waitFor(`document.querySelector('.wallet h2')?.textContent === '400 pts'`, 'persisted wallet');
  await navigate('rewards.html');
  await waitFor(`Boolean(document.querySelector('.redeem-btn[data-id="reward-panel"]:not(:disabled)'))`, 'available reward');
  await click('.redeem-btn[data-id="reward-panel"]');
  await click('#confirmRedeem');
  await waitFor(`document.querySelector('#modalBody')?.textContent.toLowerCase().includes('reward redeemed')`, 'redemption');
  assert.equal((await api('/buyer/summary', buyerA.token)).data.balance, 50);
  results.push({ check: 'A 350 point reward leaves 50 points in the wallet', passed: true });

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

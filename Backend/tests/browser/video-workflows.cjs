const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../../..');
const output = path.join(root, '.tmp/video-browser-workflows', String(Date.now()));
fs.mkdirSync(output, { recursive: true });
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let database, server, browser, socket;

async function main() {
  process.env.NODE_ENV = 'test';
  delete process.env.GUNPLA_API_URL;
  process.env.JWT_SECRET = 'disposable-video-browser-test-secret';
  process.env.EMAIL_MODE = 'file';
  database = await MongoMemoryServer.create({ binary: {
    version: process.env.MONGOMS_VERSION || '7.0.24', downloadDir: path.join(root, '.tmp/mongodb-binaries'),
    ...(process.env.MONGOMS_SYSTEM_BINARY ? { systemBinary: process.env.MONGOMS_SYSTEM_BINARY } : {})
  } });
  await mongoose.connect(database.getUri(), { dbName: 'gunpla_video_browser_test' });
  const User = require('../../models/User');
  const Video = require('../../models/BuildVideo');
  const [buyer, admin] = await Promise.all(['buyer', 'admin'].map(role => User.create({
    username: `Video Test ${role}`, email: `${role}@test.invalid`, password: 'fixture-hash', role, isVerified: true
  })));
  const account = user => ({ id: String(user._id), username: user.username, role: user.role,
    token: jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' }) });

  server = require('../../app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executable = process.env.BROWSER_PATH || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'
  ].find(file => fs.existsSync(file));
  assert.ok(executable, 'A Chromium-family browser is required');
  browser = spawn(executable, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${output}`, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' });
  const portFile = path.join(output, 'DevToolsActivePort');
  for (let attempt = 0; !fs.existsSync(portFile) && attempt < 100; attempt++) await delay(100);
  const debugPort = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const failures = [];
  const videoRequests = [];
  const partialMediaResponses = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (pending.has(message.id)) {
      const reply = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(reply.timer);
      message.error ? reply.reject(new Error(message.error.message)) : reply.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown' || message.method === 'Inspector.targetCrashed') {
      failures.push(message.params?.exceptionDetails?.exception?.description || message.method);
    } else if (message.method === 'Network.requestWillBeSent' && message.params.request.url.includes('/api/build-videos')) {
      videoRequests.push(new URL(message.params.request.url));
    } else if (message.method === 'Network.responseReceived' && message.params.type === 'Media') {
      const { status, headers, url } = message.params.response;
      if (status === 206 && /\/build-videos\/[^/]+\/content/.test(url) && (headers['Content-Range'] || headers['content-range'])) {
        partialMediaResponses.push(url);
      }
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Browser command timed out: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result.value;
  };
  const until = async (expression, description) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw new Error(`Timed out: ${description}. ${await evaluate('document.body.innerText.slice(-1000)')}`);
  };
  const navigate = async (file, user) => {
    const role = user?.role || 'guest';
    const url = `${origin}/${file}?browserTest=${role}`;
    const script = await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      if (location.origin !== ${JSON.stringify(origin)}) return;
      const account = ${JSON.stringify(user ? account(user) : null)};
      if (account) localStorage.setItem('gunpla.account.v1', JSON.stringify(account));
      else localStorage.removeItem('gunpla.account.v1');
      localStorage.removeItem('token');
      const original = URL.createObjectURL;
      const revoke = URL.revokeObjectURL;
      window.videoBlobs = new Map();
      URL.createObjectURL = blob => {
        const url = original.call(URL, blob);
        if (blob instanceof Blob && blob.type.startsWith('video/')) window.videoBlobs.set(url, blob.size);
        return url;
      };
      URL.revokeObjectURL = url => {
        window.videoBlobs.delete(url);
        return revoke.call(URL, url);
      };
    })()` });
    await call('Page.navigate', { url });
    await until(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, file);
    await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });
  };
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const playTwice = async (selector, label) => {
    const result = await evaluate(`(async () => {
      const video = document.querySelector(${JSON.stringify(selector)});
      video.muted = true;
      window.videoTestDocument = true;
      let ends = 0;
      for (let play = 0; play < 2; play++) {
        await new Promise((resolve, reject) => {
          const listeners = new AbortController();
          const finish = error => {
            clearTimeout(timer);
            listeners.abort();
            if (error) reject(error);
            else { ends++; resolve(); }
          };
          const timer = setTimeout(() => finish(new Error('Playback never ended at ' + video.currentTime)), 8000);
          video.addEventListener('ended', () => finish(), { signal: listeners.signal });
          video.addEventListener('error', () => finish(new Error(video.error?.message || 'Media error')), { signal: listeners.signal });
          video.play().catch(finish);
        });
      }
      return { ends, mediaError: video.error?.code || null, stillPresent: video.isConnected };
    })()`);
    assert.equal(result.ends, 2);
    assert.equal(result.mediaError, null);
    assert.equal(result.stillPresent, true);
    assert.equal(await evaluate('window.videoTestDocument'), true, 'Playback must keep the same page open');
    console.log(`${label} reached the end twice and stayed on the same page`);
  };
  const clickMedia = async selector => {
    const point = await evaluate(`(() => {
      const video = document.querySelector(${JSON.stringify(selector)});
      video.scrollIntoView({ block: 'center' });
      const { left, top, width, height } = video.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  for (const domain of ['Runtime', 'Page', 'Network', 'Inspector']) await call(`${domain}.enable`);

  await navigate('beginner-guide.html', buyer);
  await until(`Boolean(document.querySelector('#guideVideoForm'))`, 'buyer upload form');
  const bytes = await evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const context = canvas.getContext('2d');
    const stream = canvas.captureStream(25);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const parts = [];
    const stopped = new Promise((resolve, reject) => {
      recorder.ondataavailable = event => parts.push(event.data);
      recorder.onstop = resolve;
      recorder.onerror = reject;
    });
    recorder.start();
    for (let frame = 0; frame < 16; frame++) {
      context.fillStyle = frame % 2 ? '#aa3311' : '#112277';
      context.fillRect(0, 0, 160, 120);
      context.fillStyle = '#fff';
      context.fillRect(frame * 9, 20, 12, 60);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    const file = new File(parts, 'browser-build.webm', { type: 'video/webm' });
    window.submitVideoFixture = title => {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      document.querySelector('#guideVideoTitle').value = title;
      document.querySelector('#guideVideoFile').files = transfer.files;
      document.querySelector('#guideVideoForm').requestSubmit();
    };
    submitVideoFixture('Browser Gunpla playback check');
    return file.size;
  })()`);
  await until(`document.querySelector('#guideUploadStatus').textContent.startsWith('Upload saved') && Boolean(document.querySelector('#guideMyUploads .video-preview-btn'))`, 'upload saved and private preview available');
  const video = await Video.findOne({ title: 'Browser Gunpla playback check' });
  assert.equal(video?.size, bytes);
  assert.equal(video?.status, 'pending');
  assert.equal((await fetch(`${origin}/api/build-videos/${video._id}/content`)).status, 404);
  console.log(`Guide upload persisted a real ${bytes}-byte WebM awaiting review`);

  await evaluate(`document.querySelector('#guideMyUploads .video-preview-btn').focus()`);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(`Boolean(document.querySelector('#guideMyUploads video'))`, 'owner preview player');
  await until(`document.activeElement === document.querySelector('#guideMyUploads video')`, 'keyboard focus moves to the owner preview controls');
  await playTwice('#guideMyUploads video', 'Owner preview');
  await click('#guideMyUploads .guide-video-card h3');
  assert.equal(await evaluate('Boolean(document.querySelector("#guideMyUploads video")?.ended)'), true);
  await evaluate(`submitVideoFixture('Second browser video')`);
  await until(`document.querySelector('#guideMyUploads').textContent.includes('Second browser video')`, 'upload refreshes the owner list');
  assert.equal(await evaluate('videoBlobs.size'), 0, 'Refreshing the owner list releases the removed previews');

  await navigate('video-review.html', admin);
  const reviewCard = `#videoReviewList [data-video-id="${video._id}"]`;
  await until(`Boolean(document.querySelector(${JSON.stringify(`${reviewCard} .video-preview-btn`)}))`, 'admin review preview button');
  await click(`${reviewCard} .video-preview-btn`);
  await until(`Boolean(document.querySelector(${JSON.stringify(`${reviewCard} video`)}))`, 'admin preview player');
  await playTwice(`${reviewCard} video`, 'Admin preview');
  await click(`${reviewCard} button[value=approved]`);
  await until(`document.querySelector('#videoReviewStatus').textContent.includes('1 approved')`, 'admin approval');
  assert.equal((await Video.findById(video._id)).status, 'approved');
  assert.equal(await evaluate('videoBlobs.size'), 0, 'Refreshing the review queue releases the removed previews');

  const publicPlayer = '#guideVideoGallery video';
  const playbackRetry = '#guideVideoGallery .video-playback-retry';
  await call('Network.setBlockedURLs', { urls: [`${origin}/api/build-videos/${video._id}/content`] });
  await navigate('beginner-guide.html', null);
  await until(`document.querySelector('${playbackRetry}')?.hidden === false`, 'retry appears for a failed public video request');
  await call('Network.setBlockedURLs', { urls: [] });
  await click(playbackRetry);
  await until(`document.querySelector('${publicPlayer}')?.readyState >= 1`, 'public gallery player');
  assert.equal(await evaluate(`document.querySelector('${playbackRetry}').hidden`), true);
  await clickMedia(publicPlayer);
  await playTwice(publicPlayer, 'Public gallery');
  await click('#guideVideoGallery .guide-video-card h3');
  assert.equal(await evaluate(`Boolean(document.querySelector('${publicPlayer}')?.ended)`), true);
  assert.ok(partialMediaResponses.length >= 1, 'Public playback receives a partial media response');
  const invalidPages = videoRequests.filter(url => url.searchParams.has('page') && !/^[1-9]\d*$/.test(url.searchParams.get('page')));
  assert.deepEqual(invalidPages.map(url => url.pathname + url.search), [], 'Ordinary clicks must not request invalid video pages');
  assert.deepEqual(failures, [], 'No uncaught browser errors or renderer crashes');
  console.log('Public byte-range playback, private preview cleanup, and video page navigation passed');
  await call('Browser.close').catch(() => {});
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  socket?.close();
  if (browser?.exitCode === null) browser.kill();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (database) await database.stop();
});

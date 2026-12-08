// Run against a fresh synthetic deck. CDP_URL can target a disposable Chromium profile.
import assert from 'node:assert/strict';

const base = process.argv[2] ?? 'http://127.0.0.1:18979';
const { webSocketDebuggerUrl } = await (await fetch(process.env.CDP_URL || 'http://localhost:9222/json/version')).json();
const socket = new WebSocket(webSocketDebuggerUrl);
await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
let id = 0;
const pending = new Map();
socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  pending.set(++id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params, sessionId }));
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function device(mobile = false) {
  const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception.description);
    return result.result.value;
  };
  const wait = async (expression, label) => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await delay(100);
    }
    throw new Error(label + ': ' + await evaluate('document.body.innerText').catch(() => 'page unavailable'));
  };
  if (mobile) {
    await call('Emulation.setDeviceMetricsOverride', { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true });
  }
  await call('Network.enable');
  await call('Page.navigate', { url: base + '/swipe/' });
  await wait("document.querySelector('.card h2')?.textContent === 'First choice?' && !!navigator.serviceWorker.controller", 'cold load and SW');
  return {
    evaluate, wait, call,
    offline: (offline) => call('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    click: (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`),
    close: () => send('Target.disposeBrowserContext', { browserContextId }),
  };
}

try {
  const [laptop, phone] = await Promise.all([device(), device(true)]);
  assert.equal(await phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  assert.equal(await phone.evaluate("document.querySelector('.card strong').textContent"), 'Some notes');
  assert.equal(await phone.evaluate("document.querySelectorAll('.card script,.card a[href^=javascript]').length"), 0);
  await Promise.all([phone.offline(true), laptop.offline(true)]);
  await phone.evaluate("document.querySelector('[aria-label=Decisions] details').open = false");
  const { x, y } = await phone.evaluate("(() => {const b=document.querySelector('.card h2').getBoundingClientRect(); return {x:b.x + 140,y:b.y+9}})()");
  const touch = (type, touchPoints) => phone.call('Input.dispatchTouchEvent', { type, touchPoints });
  await touch('touchStart', [{ x, y }]);
  for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: x + i * 13, y }]);
  await touch('touchEnd', []);
  await phone.wait("document.querySelector('.card h2')?.textContent === 'First choice?' && document.body.innerText.includes('A reveal.')", 'phone swipe and reveal');
  await laptop.evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowLeft',bubbles:true}))");
  await laptop.wait("document.body.innerText.includes('A reveal.')", 'laptop offline vote');
  await phone.click('.card button');
  await phone.wait("document.querySelector('.card h2')?.textContent === 'Second choice?'", 'next after reveal');
  await phone.evaluate("[...document.querySelectorAll('.actions button')].find(b=>b.textContent.startsWith('Skip')).click()");
  await phone.wait("document.querySelector('.card h2')?.textContent === 'Third choice?'", 'skip to end');
  await phone.evaluate("[...document.querySelectorAll('.actions button')].find(b=>b.textContent.startsWith('Comment')).click()");
  await phone.evaluate("document.querySelector('textarea').value='Dictation-ready comment'; document.querySelector('[value=save]').click()");
  await phone.wait("document.querySelector('#feedback').textContent === 'Comment saved'", 'comment only');
  await phone.call('Page.reload');
  await phone.wait("document.querySelector('.card h2')?.textContent === 'Third choice?'", 'offline launch with queue retained');
  await phone.click('#undo');
  await phone.wait("document.querySelector('#feedback').textContent === 'Undone'", 'undo across reload');
  await phone.evaluate("[...document.querySelectorAll('.actions button')].find(b=>b.textContent.startsWith('Equal')).click()");
  await phone.wait("document.querySelector('.card h2')?.textContent === 'Second choice?'", 'equal advances');
  await Promise.all([phone.offline(false), laptop.offline(false)]);
  await Promise.all([phone.evaluate("window.dispatchEvent(new Event('online'))"), laptop.evaluate("window.dispatchEvent(new Event('online'))")]);
  await Promise.all([phone.wait("document.querySelector('#status').textContent.includes('Synced')", 'phone reconnect'),
    laptop.wait("document.querySelector('#status').textContent.includes('Synced')", 'laptop reconnect')]);
  await laptop.click('#sync');
  await laptop.wait("document.querySelector('#status').textContent.includes('Synced')", 'pull concurrent events');
  await laptop.click('#history-tab');
  await laptop.evaluate("document.querySelectorAll('.history-entry').forEach(e=>e.open=true)");
  await laptop.wait("document.body.innerText.includes('Concurrent edits') && document.body.innerText.includes('Alpha') && document.body.innerText.includes('Beta')", 'both offline answers retained');
  assert.equal(await laptop.evaluate("document.body.innerText.includes('Dictation-ready comment')"), false);
  await Promise.all([laptop.close(), phone.close()]);
  console.log('Swipe Edge E2E passed: offline launch, touch and keyboard vote, reveal, skip, comment, undo, equal, sync and conflict history');
} finally {
  socket.close();
}

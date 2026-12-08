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
  const question = (device, text) => device.wait(
    "document.querySelector('.card h2')?.textContent === " + JSON.stringify(text), text);
  const key = (device, name) => device.evaluate(
    "document.body.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:" + JSON.stringify(name) + "}))");
  const action = (device, name, within = '.card') => device.evaluate(
    "[...document.querySelectorAll(" + JSON.stringify(within + " button") + ")].find(b=>b.textContent.trim().startsWith(" +
    JSON.stringify(name) + ")).click()");
  const selected = (device, option) => device.wait(
    "document.querySelector('.option[aria-pressed=true]')?.textContent === " + JSON.stringify(option), 'selected ' + option);

  assert.equal(await phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  assert.equal(await phone.evaluate("document.querySelector('.card strong').textContent"), 'Some notes');
  assert.equal(await phone.evaluate("document.querySelectorAll('.card script,.card a[href^=javascript]').length"), 0);
  assert.equal(await phone.evaluate("new Set([...document.querySelectorAll('.option')].map(e=>getComputedStyle(e).backgroundColor)).size"), 1);
  await Promise.all([phone.offline(true), laptop.offline(true)]);
  await phone.evaluate("document.querySelector('.card details').open = false");
  const { x, y } = await phone.evaluate("(() => {const b=document.querySelector('.option').getBoundingClientRect(); return {x:b.x+22,y:b.y+14}})()");
  const touch = (type, touchPoints) => phone.call('Input.dispatchTouchEvent', { type, touchPoints });
  await touch('touchStart', [{ x, y }]);
  for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: x + i * 13, y }]);
  await touch('touchEnd', []);
  await question(phone, 'Second choice?');
  assert.equal(await phone.evaluate("document.querySelectorAll('.option[aria-pressed=true]').length"), 0);
  await key(phone, 'ArrowLeft');
  await question(phone, 'First choice?');
  await phone.click('.option:last-child');
  await selected(phone, 'Beta');
  await laptop.click('.option:first-child');
  await selected(laptop, 'Alpha');
  await question(laptop, 'First choice?');
  await key(laptop, 'ArrowRight');
  await question(laptop, 'Second choice?');
  await action(laptop, 'Equal');
  await laptop.wait("document.querySelector('button[aria-pressed=true]') && [...document.querySelectorAll('.card button[aria-pressed=true]')].some(b=>b.textContent === 'Equal')", 'Equal selected');
  await key(laptop, 'ArrowRight');
  await question(laptop, 'Third choice?');
  await laptop.click('#pending-only');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Third choice?');
  await laptop.click('#pending-only');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Second choice?');
  await laptop.click('.option:last-child');
  await selected(laptop, 'Delta');
  await action(laptop, 'Undecide');
  await laptop.wait("document.querySelector('#feedback').textContent === 'Choice cleared'", 'undecide on card');
  await key(laptop, 'ArrowRight');
  await laptop.click('#pending-only');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Second choice?');
  await key(laptop, 'a');
  await question(laptop, 'Third choice?');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Third choice?');

  await laptop.click('#history-tab');
  await laptop.evaluate("document.querySelectorAll('.history-entry').forEach(entry=>entry.open=true)");
  await laptop.wait("document.body.innerText.includes('Archived')", 'archive in history');
  await action(laptop, 'Unarchive', '.history-entry[open]');
  await laptop.wait("!document.body.innerText.includes('Archived')", 'unarchive in history');
  await laptop.click('#queue-tab');
  await question(laptop, 'Third choice?');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Second choice?');
  await action(laptop, 'Comment');
  await laptop.evaluate("document.querySelector('textarea').value='Offline comment'; document.querySelector('[value=save]').click()");
  await laptop.wait("document.querySelector('#feedback').textContent === 'Comment saved'", 'comment saved offline');
  await laptop.call('Page.reload');
  await laptop.wait("!!document.querySelector('.card')", 'offline launch with journal');
  await laptop.click('#undo');
  await laptop.wait("document.querySelector('#feedback').textContent === 'Undone'", 'undo across reload');

  await Promise.all([phone.offline(false), laptop.offline(false)]);
  await Promise.all([phone.evaluate("window.dispatchEvent(new Event('online'))"), laptop.evaluate("window.dispatchEvent(new Event('online'))")]);
  await Promise.all([phone.wait("document.querySelector('#status').textContent.includes('Synced')", 'phone reconnect'),
    laptop.wait("document.querySelector('#status').textContent.includes('Synced')", 'laptop reconnect')]);
  await laptop.click('#sync');
  await laptop.wait("document.querySelector('#status').textContent.includes('Synced')", 'pull concurrent events');
  await laptop.click('#history-tab');
  await laptop.evaluate("document.querySelectorAll('.history-entry').forEach(entry=>entry.open=true)");
  await laptop.wait("document.body.innerText.includes('Concurrent edits') && document.body.innerText.includes('Alpha') && document.body.innerText.includes('Beta')", 'both offline answers retained');
  assert.equal(await laptop.evaluate("document.body.innerText.includes('Offline comment')"), false);
  await action(laptop, 'Undecide', '.history-entry[open]:has(summary):has(.option[aria-pressed=true])');
  await laptop.wait("document.body.innerText.includes('Undecided') && !document.body.innerText.includes('Concurrent edits')", 'undecide in history');
  if (process.env.RESET_TEST_FILE) {
    assert.equal(new URL(base).hostname, '127.0.0.1', 'Only reset a local fixture');
    const { writeFileSync, renameSync } = await import('node:fs');
    const path = process.env.RESET_TEST_FILE;
    await laptop.wait("document.querySelector('#status').textContent.includes('Synced')", 'last action acknowledged');
    await phone.wait("document.querySelector('#status').textContent.includes('Synced')", 'phone has no earlier queued votes');
    // CDP's offline setting applies to the page. Background Sync can still reach the server.
    await phone.evaluate("if (typeof SyncManager !== 'undefined') SyncManager.prototype.register = async () => undefined");
    await phone.offline(true);
    await key(phone, 'ArrowRight');
    await question(phone, 'Second choice?');
    await phone.click('.option:first-child');
    await selected(phone, 'Gamma');
    await phone.wait("import('/swipe/sync.js').then(m=>m.db()).then(s=>s.pending.some(e=>e.answer==='Gamma' && !e.acked))",
      'vote held in the offline outbox');

    writeFileSync(path + '.reset-test', '');
    renameSync(path + '.reset-test', path);
    await laptop.click('#sync');
    await laptop.wait("!document.querySelector('.history-entry')", 'cleared journal replaces synchronized history');
    await phone.offline(false);
    await phone.evaluate("window.dispatchEvent(new Event('online'))");
    await phone.wait("fetch('/swipe/api/events').then(r=>r.json()).then(result=>result.events.some(e=>e.answer==='Gamma'))",
      'offline choice uploaded after reset');
    const reply = await (await fetch(base + '/swipe/api/events')).json();
    assert.deepEqual(reply.events.map((event) => event.answer), ['Gamma']);
    console.log('Journal reset rebuilt History and kept only the previously unsent choice');
  }
  await Promise.all([laptop.close(), phone.close()]);
  console.log('Swipe Edge E2E passed: browse by swipe/arrow, highlight/revise, Pending boundaries, archive/unarchive, undecide, offline reload and concurrent sync');
} finally {
  socket.close();
}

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
  // Skip the first-visit "Name this device" prompt, which would cover the card.
  await call('Network.setCookie', { name: 'personal-apps-device-prompt', value: 'later', url: base + '/' });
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
  const press = (device, name, within = '.card') => device.evaluate(
    "[...document.querySelectorAll(" + JSON.stringify(within + " button") + ")].find(b=>b.textContent.trim().startsWith(" +
    JSON.stringify(name) + ")).click()");
  const selected = (device, option, within = '.card') => device.wait(
    "document.querySelector(" + JSON.stringify(within + " .option[aria-pressed=true]") + ")?.textContent === " + JSON.stringify(option),
    'selected ' + option);
  const toast = (device, text) => device.wait("document.querySelector('#toast span').textContent === " + JSON.stringify(text), text);
  const count = (device, filter) => device.evaluate(`+document.querySelector('[data-filter=${filter}] b').textContent`);
  const outbox = (device) => device.evaluate("import('/swipe/sync.js').then(m=>m.db()).then(s=>s.pending.filter(e=>!e.acked).length)");
  const synced = (device, label) => device.wait("/Synced/.test(document.querySelector('#sync-status').ariaLabel)", label);

  // Layout: no sideways scroll, context visible without a click, unselected options look alike.
  assert.equal(await phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  assert.equal(await phone.evaluate("document.querySelector('.card .context strong').textContent"), 'Some notes');
  assert.equal(await phone.evaluate("!!document.querySelector('.card .context').checkVisibility()"), true);
  assert.equal(await phone.evaluate("document.querySelectorAll('.card script,.card a[href^=javascript]').length"), 0);
  assert.equal(await phone.evaluate("new Set([...document.querySelectorAll('.option')].map(e=>getComputedStyle(e).backgroundColor)).size"), 1);
  assert.equal(await phone.evaluate("document.querySelector('.card h2').textContent"), 'First choice?');
  assert.equal(await phone.evaluate("document.querySelector('.meta').textContent.includes('1 of 3')"), true);
  // The card's header keeps to one line on a phone: just the category and position.
  assert.equal(await phone.evaluate("document.querySelector('.meta').getBoundingClientRect().height < 40"), true, 'card header wraps');
  // A link to a file Plutonium lacks is marked as such, not linked to a 404.
  assert.equal(await phone.evaluate("document.querySelector('.card .sources .missing')?.textContent"), 'x.md');
  // Equal sits between the two options, and the navigation bar's buttons stay on one row.
  assert.deepEqual(await phone.evaluate("[...document.querySelector('.choices').children].map(b=>b.className)"), ['option', 'equal', 'option']);
  assert.equal(await phone.evaluate("new Set([...document.querySelectorAll('#action-bar button')].map(b=>Math.round(b.getBoundingClientRect().top))).size"), 1);
  const bar = () => phone.evaluate("JSON.stringify([...document.querySelectorAll('#previous,#next')].map(b=>b.getBoundingClientRect().top))");
  const barBefore = await bar();

  await Promise.all([phone.offline(true), laptop.offline(true)]);
  // A drag that starts on an option moves to the next card and does not vote.
  const { x, y } = await phone.evaluate("(() => {const b=document.querySelector('.option').getBoundingClientRect(); return {x:b.x+22,y:b.y+14}})()");
  const touch = (type, touchPoints) => phone.call('Input.dispatchTouchEvent', { type, touchPoints });
  await touch('touchStart', [{ x, y }]);
  for (let i = 1; i <= 10; i++) await touch('touchMove', [{ x: x + i * 15, y }]);
  await touch('touchEnd', []);
  await question(phone, 'Second choice?');
  assert.equal(await bar(), barBefore, 'Previous and Next stay in place');
  assert.equal(await outbox(phone), 0);
  await delay(400);
  // Quick taps offline: every one is recorded, the last one shows.
  await phone.evaluate("(() => { const [a, b] = document.querySelectorAll('.card .option'); a.click(); b.click(); a.click(); })()");
  await selected(phone, 'Gamma');
  await phone.wait("document.querySelector('.card .when').textContent.endsWith('Changes: Gamma → Delta → Gamma')", 'three taps stored');
  await key(phone, 'ArrowLeft');
  await question(phone, 'First choice?');
  await phone.click('.card .option:last-child');
  await selected(phone, 'Beta');
  await delay(20);
  await laptop.click('.card .option:first-child');
  await selected(laptop, 'Alpha');

  await key(laptop, 'ArrowRight');
  await question(laptop, 'Second choice?');
  await key(laptop, '=');
  await laptop.wait("document.querySelector('.card .equal[aria-pressed=true]')", 'Equal selected');
  await key(laptop, 'ArrowRight');
  await question(laptop, 'Third choice?');
  assert.equal(await count(laptop, 'pending'), 1);
  assert.equal(await count(laptop, 'recent'), 2);
  await laptop.click('[data-filter=pending]');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Third choice?');
  assert.equal(await laptop.evaluate("document.querySelector('#next-pending').disabled"), true);
  // A filter that excludes the current card moves to the next card it includes (wrapping around).
  await laptop.click('[data-filter=recent]');
  await question(laptop, 'First choice?');
  await key(laptop, 'ArrowRight');
  await question(laptop, 'Second choice?');
  await laptop.click('.card .option:last-child');
  await selected(laptop, 'Delta');
  await press(laptop, 'Undecide');
  await toast(laptop, 'Back to pending');
  await laptop.click('#next-pending');
  await question(laptop, 'Third choice?');
  await laptop.click('[data-filter=all]');
  await key(laptop, 'ArrowLeft');
  await question(laptop, 'Second choice?');
  assert.equal(await laptop.evaluate("document.querySelector('[data-filter=flagged]')"), null, 'no Flag filter');
  // Skip sets a card aside (out of Pending, sunken), and again returns it.
  const pendingBefore = await count(laptop, 'pending');
  await key(laptop, 's');
  await toast(laptop, 'Skipped');
  await laptop.wait("document.querySelector('.card').dataset.status === 'skipped'", 'skipped status');
  assert.equal(await count(laptop, 'pending'), pendingBefore - 1);
  await laptop.wait("document.querySelector('.card .skip').hidden", 'Skip hides while skipped');
  await key(laptop, 's');
  await toast(laptop, 'Back to pending');
  assert.equal(await count(laptop, 'pending'), pendingBefore);
  // The Skip button sits under the choices, not in the card's header.
  assert.equal(await laptop.evaluate("!!document.querySelector('.card .below .skip') && !document.querySelector('.card .meta button')"), true);
  await laptop.click('.card .skip');
  await toast(laptop, 'Skipped');
  await press(laptop, 'Undecide');
  await toast(laptop, 'Back to pending');
  await key(laptop, '?');
  await laptop.wait("document.querySelector('#help').open", 'help dialog');
  await laptop.evaluate("document.querySelector('#help').close()");
  // Comments are typed in place and save when you pause or leave the box.
  await laptop.evaluate("(() => { const t = document.querySelector('.card textarea'); t.focus(); t.value = 'Offline comment'; t.dispatchEvent(new Event('input')); t.blur(); })()");
  await laptop.wait("document.querySelector('.card .saved').textContent === 'Saved'", 'comment saved in the box');
  await laptop.call('Page.reload');
  await question(laptop, 'Second choice?');
  await laptop.wait("document.querySelector('.card textarea').value === 'Offline comment'", 'comment after offline reload');
  await key(laptop, 'u');
  await toast(laptop, 'Undone');
  await laptop.wait("document.querySelector('.card textarea').value === ''", 'undo comment across reload');
  await laptop.click('#history-tab');
  // A History row opens its card.
  await laptop.wait("[...document.querySelectorAll('.history .row')].some((row) => row.textContent.includes('Second choice?'))", 'Second in history');
  await laptop.evaluate("[...document.querySelectorAll('.history .row')].find((row) => row.textContent.includes('Second choice?')).click()");
  await question(laptop, 'Second choice?');
  // A filter with no cards says so (nothing in "Other" was decided), and offers to show all.
  const category = (name) => laptop.evaluate(`(() => { const s = document.querySelector('#category'); s.value = '${name}'; s.dispatchEvent(new Event('change')); })()`);
  await category('Other');
  await laptop.click('[data-filter=recent]');
  await laptop.wait("document.querySelector('.empty')?.textContent.startsWith('Nothing decided or skipped in Other')", 'empty filter says so');
  await laptop.click('.empty button');
  await question(laptop, 'Third choice?');
  await category('');
  await laptop.click('#history-tab');

  await Promise.all([phone.offline(false), laptop.offline(false)]);
  await Promise.all([phone.evaluate("window.dispatchEvent(new Event('online'))"), laptop.evaluate("window.dispatchEvent(new Event('online'))")]);
  await Promise.all([synced(phone, 'phone reconnect'), synced(laptop, 'laptop reconnect')]);
  await laptop.click('#sync-status');
  await laptop.wait("document.querySelectorAll('.history .row').length === 2", 'both devices in history');
  // The latest choice wins across devices; the earlier one stays in the record.
  await laptop.wait("[...document.querySelectorAll('.history .row')].some(e=>e.querySelector('.question').textContent.endsWith('First choice?') && e.querySelector('.answer').textContent==='Alpha' && e.textContent.includes('Beta → Alpha'))", 'latest wins, change recorded');
  await phone.click('#sync-status');
  await question(phone, 'First choice?');
  await selected(phone, 'Alpha');
  if (process.env.RESET_TEST_FILE) {
    assert.equal(new URL(base).hostname, '127.0.0.1', 'Only reset a local fixture');
    const { writeFileSync, renameSync } = await import('node:fs');
    const path = process.env.RESET_TEST_FILE;
    await synced(laptop, 'last action acknowledged');
    await synced(phone, 'phone has no earlier queued votes');
    // CDP's offline setting applies to the page. Background Sync can still reach the server.
    await phone.evaluate("if (typeof SyncManager !== 'undefined') SyncManager.prototype.register = async () => undefined");
    await phone.offline(true);
    await key(phone, 'ArrowRight');
    await question(phone, 'Second choice?');
    await phone.click('.card .option:last-child');
    await selected(phone, 'Delta');
    await phone.wait("import('/swipe/sync.js').then(m=>m.db()).then(s=>s.pending.some(e=>e.answer==='Delta' && !e.acked))",
      'vote held in the offline outbox');

    writeFileSync(path + '.reset-test', '');
    renameSync(path + '.reset-test', path);
    await laptop.click('#sync-status');
    await laptop.wait("!document.querySelector('.history .row')", 'cleared journal replaces synchronized history');
    await phone.offline(false);
    await phone.evaluate("window.dispatchEvent(new Event('online'))");
    await phone.wait("fetch('/swipe/api/events').then(r=>r.json()).then(result=>result.events.some(e=>e.answer==='Delta'))",
      'offline choice uploaded after reset');
    const reply = await (await fetch(base + '/swipe/api/events')).json();
    assert.deepEqual(reply.events.map((event) => event.answer), ['Delta']);
    console.log('Journal reset rebuilt History and kept only the previously unsent choice');
  }
  await Promise.all([laptop.close(), phone.close()]);
  console.log('Swipe E2E passed: swipe/arrow browsing, fixed nav, quick offline taps, filters, next pending, undecide, skip, help, inline comments, offline reload, latest-wins sync');
} finally {
  socket.close();
}

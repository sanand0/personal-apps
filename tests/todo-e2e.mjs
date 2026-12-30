// TODO browser tests against a server whose todo.file is a COPY (never the real @todo.md).
// Usage: node tests/todo-e2e.mjs http://127.0.0.1:8799 /path/to/copy/@todo.md [screenshot-dir]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const base = process.argv[2] ?? 'http://127.0.0.1:8799';
const file = process.argv[3];
const shots = process.argv[4];
assert(file && !file.includes('Dropbox/notes/@todo.md'), 'pass a copy of @todo.md, not the real file');
const read = () => readFileSync(file, 'utf8');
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
const strip = (t) => t.replace(/ <!-- id:[a-z0-9]+ -->/g, '');
// The file is the truth: poll it rather than trusting the sync indicator's timing.
async function fileUntil(check, label, ms = 15000) {
  for (let t = 0; t < ms; t += 100) { if (check(read())) return; await delay(100); }
  throw new Error(label);
}
const results = [];
const step = async (name, fn) => {
  const t = Date.now();
  try { await fn(); results.push(`ok   ${name} (${Date.now() - t} ms)`); }
  catch (error) { results.push(`FAIL ${name}: ${error.message.slice(0, 400)}`); throw error; }
};

async function device(kind) {
  const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = async (expression, label, tries = 150) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await delay(100);
    }
    throw new Error(label + ': ' + (await evaluate('document.body.innerText').catch(() => 'page unavailable')).slice(0, 300));
  };
  if (kind === 'phone') {
    await call('Emulation.setDeviceMetricsOverride', { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } else {
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  await call('Network.enable');
  await call('Page.enable');
  const go = async (hash = '#/queue') => {
    await call('Page.navigate', { url: base + '/todo/' + hash });
    await wait("document.querySelector('#content').children.length > 0 && !document.querySelector('#content').textContent.startsWith('Opening')", 'view renders');
    await evaluate("document.querySelectorAll('dialog[open]').forEach((d) => d.close())");
  };
  await call('Network.setCookie', { name: 'personal-apps-device-prompt', value: 'later', url: base + '/' });
  await go();
  await wait('!!navigator.serviceWorker.controller', 'service worker controls the page');
  const key = async (key, extra = {}) => {
    const text = key.length === 1 ? key : undefined;
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, text, ...extra });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, ...extra });
  };
  // Real touches, so the browser makes the pointer, mouse, focus and click events a phone would.
  const centre = async (selector) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
    return evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  };
  const tap = async (selector) => {
    const { x, y } = await centre(selector);
    await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await delay(50);
    await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await delay(250);
  };
  const swipe = async (selector, dx) => {
    const { x, y } = await centre(selector);
    await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) { await call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 10, y }] }); await delay(16); }
    await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await delay(250);
  };
  return {
    evaluate, wait, call, go, key, tap, swipe,
    offline: async (offline) => {
      const cond = { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
      await call('Network.emulateNetworkConditions', cond);
      const { targetInfos } = await send('Target.getTargets');
      for (const t of targetInfos.filter((t) => t.browserContextId === browserContextId && t.type === 'service_worker')) {
        const sw = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => null);
        if (sw) await send('Network.enable', {}, sw.sessionId).then(() => send('Network.emulateNetworkConditions', cond, sw.sessionId)).catch(() => {});
      }
    },
    reload: async () => { await call('Page.reload', {}); await wait("document.querySelectorAll('.task').length > 0", 'reload'); await delay(400); await evaluate("document.querySelectorAll('dialog[open]').forEach((d) => d.close())"); },
    shot: async (name) => {
      if (!shots) return;
      const { data } = await call('Page.captureScreenshot', { format: 'png' });
      writeFileSync(`${shots}/${name}.png`, Buffer.from(data, 'base64'));
    },
    synced: () => wait("!document.getElementById('sync-status').textContent && !document.getElementById('sync-status').className.includes('waiting')", 'synced'),
    close: () => send('Target.disposeBrowserContext', { browserContextId }),
  };
}

const firstTask = `document.querySelector('#content .task:not(.ghost)')`;
let laptop, phone;
try {
  await step('cold load: Queue renders real tasks, service worker installed', async () => {
    [laptop, phone] = await Promise.all([device('laptop'), device('phone')]);
    const n = await laptop.evaluate(`document.querySelectorAll('#content .task').length`);
    assert(n >= 5, `only ${n} tasks`);
    await laptop.shot('laptop-queue-light');
    await phone.shot('phone-queue-light');
  });

  await step('complete strikes in place, list does not jump; file gets [x] in today\'s log; uncheck restores', async () => {
    const before = read();
    const info = await phone.evaluate(`(() => { const r = ${firstTask}; return { key: r.dataset.key, text: r.querySelector('.text').textContent, top: r.getBoundingClientRect().top, count: document.querySelectorAll('#content .task').length }; })()`);
    await phone.evaluate(`${firstTask}.querySelector('.box').click()`);
    await phone.wait(`document.querySelector('.task.ghost')`, 'ghost row');
    const after = await phone.evaluate(`(() => { const r = document.querySelector('.task.ghost'); return { top: r.getBoundingClientRect().top, count: document.querySelectorAll('#content .task').length, checked: r.querySelector('.box').getAttribute('aria-checked') }; })()`);
    assert.equal(after.top, info.top, 'row moved');
    assert.equal(after.count, info.count, 'list length changed');
    assert.equal(after.checked, 'true');
    await phone.shot('phone-completed-ghost');
    await fileUntil((t) => t.split('\n').some((l) => l.includes('- [x] ') && l.includes(info.text.slice(0, 15))), 'completed line not found in file');
    await phone.evaluate(`document.querySelector('.task.ghost .box').click()`);
    await fileUntil((t) => strip(t) === strip(before), 'uncheck did not restore the file');
  });

  await step('a state change reversed within 5 s syncs at once yet leaves no trace in the file or history', async () => {
    await phone.reload();
    await phone.synced();
    await delay(500);
    const before = read();
    const text = await phone.evaluate(`${firstTask}.querySelector('.text').textContent`);
    await phone.evaluate(`${firstTask}.querySelector('.box').click()`);
    await phone.wait(`document.querySelector('.task.ghost')`, 'ghost row');
    // No delay: the completion reaches the file straight away.
    await fileUntil((t) => t.split('\n').some((l) => l.includes('- [x] ') && l.includes(text.slice(0, 15))), 'completion not sent at once', 4000);
    const id = await phone.evaluate(`document.querySelector('.task.ghost').dataset.key`);
    await phone.evaluate(`document.querySelector('.task.ghost .box').click()`);
    await fileUntil((t) => strip(t) === strip(before), 'reversal did not restore the file');
    assert.equal(await phone.evaluate(`${firstTask}.querySelector('.text').textContent`), text, 'row moved');
    let history;
    for (let i = 0; i < 30; i++) {  // the journal entry lands just after the file write
      history = (await (await fetch(`${base}/todo/api/history?task=${id}`)).json()).history;
      if (!history.length) break;
      await delay(100);
    }
    assert.deepEqual(history, [], 'history shows the reversed change');
  });

  await step('any row reorders: Top moves a just-started task in the file; a done row moves on screen and reopens there', async () => {
    await laptop.reload();
    await laptop.synced();
    const rows = `[...document.querySelector('#content ul.tasks').querySelectorAll('.task:not(.subtask)')]`;
    const textAt = (i) => laptop.evaluate(`${rows}[${i}].querySelector('.text').textContent`);
    const lineOf = (t, box, text) => t.split('\n').findIndex((l) => l.includes(`- [${box}] `) && l.includes(text.slice(0, 15)));
    // Start the third task: it stays where it was, yet keeps its handle, and T (Top) moves it.
    const started = await textAt(2);
    await laptop.evaluate(`${rows}[2].focus()`);
    await laptop.key('>');
    await laptop.wait(`${rows}[2].dataset.state === '>'`, 'started in place');
    assert(await laptop.evaluate(`!!${rows}[2].querySelector('.handle')`), 'a started row has a handle');
    await laptop.key('t');
    await laptop.wait(`${rows}[0].querySelector('.text').textContent === ${JSON.stringify(started)}`, 'started task on top');
    const first = await textAt(1);
    await fileUntil((t) => lineOf(t, '>', started) >= 0 && lineOf(t, '>', started) < lineOf(t, ' ', first), 'Top did not reach the file');
    // Finish the row below it: a done ghost with a handle. Alt+↑ moves it on screen only.
    await laptop.evaluate(`${rows}[1].focus()`);
    await laptop.key('x');
    await laptop.wait(`${rows}[1].classList.contains('ghost')`, 'done row stays as a ghost');
    assert(await laptop.evaluate(`!!${rows}[1].querySelector('.handle')`), 'a done row has a handle');
    await fileUntil((t) => lineOf(t, 'x', first) >= 0, 'completion not in the file');
    const before = read();
    await laptop.key('ArrowUp', { modifiers: 1 });
    await laptop.wait(`${rows}[0].classList.contains('ghost')`, 'done row moved to the top on screen');
    await delay(800);
    assert.equal(read(), before, 'moving a done row on screen left the file alone');
    // Reopening puts it where it now sits: above the started task.
    await laptop.evaluate(`${rows}[0].querySelector('.box').click()`);
    await fileUntil((t) => lineOf(t, ' ', first) >= 0 && lineOf(t, ' ', first) < lineOf(t, '>', started), 'reopened task not where it was dropped');
    await laptop.synced();
  });

  await step('add opens a new task at the top of the list: Enter is a new line, Ctrl+Enter or Add saves and collapses it', async () => {
    const newBox = `document.querySelector('#content ul.tasks > .task:first-child[data-key=new] textarea.edit')`;
    const add = async (text, how) => {
      await laptop.evaluate(`document.getElementById('add').click()`);
      await laptop.wait(`document.activeElement === ${newBox}`, 'new task opens focused at the top');
      await laptop.call('Input.insertText', { text });
      if (how === 'ctrl') await laptop.key('Enter', { modifiers: 2 });
      else await laptop.evaluate(`document.querySelector('.task[data-key=new] .edit-actions .primary').click()`);
      await laptop.wait(`!document.querySelector('.task[data-key=new]') && !document.querySelector('.task.open')`, 'added and collapsed');
    };
    const before = read();
    await laptop.evaluate(`document.getElementById('add').click()`);
    await laptop.wait(`document.activeElement === ${newBox}`, 'new task opens focused');
    await laptop.call('Input.insertText', { text: 'E2E line one' });
    await laptop.key('Enter', { text: '\r' });
    assert.equal(await laptop.evaluate(`${newBox}.value`), 'E2E line one\n', 'Enter did not add a line');
    await laptop.shot('laptop-new-task');
    await laptop.key('Escape');
    await laptop.wait(`!document.querySelector('.task[data-key=new]')`, 'Esc discards the new task');
    await delay(500);
    assert.equal(read(), before, 'Esc added something');
    await add('E2E first quick task', 'ctrl');
    await add('E2E pasted two', 'button');
    await add('E2E pasted one\n- detail A', 'ctrl');
    await fileUntil((t) => /- \[ \] \d\d \w{3} \d{4}\. E2E pasted one <!-- id:[a-z0-9]+ -->\n {4}- detail A\n/.test(t) && t.includes('E2E first quick task'), 'added tasks in file');
    const text = read();
    assert(text.indexOf('E2E pasted one') < text.indexOf('E2E pasted two') && text.indexOf('E2E pasted two') < text.indexOf('E2E first quick task'), 'order');
  });

  await step('a new task takes its state, date, priority and @tag before it is added, in one line', async () => {
    const pick = (label) => `[...document.querySelectorAll('.task[data-key=new] button')].find((b) => b.textContent === '${label}').click()`;
    await laptop.evaluate(`document.getElementById('add').click()`);
    await laptop.call('Input.insertText', { text: 'E2E with options' });
    for (const label of ['P1', 'Due', 'Started']) await laptop.evaluate(pick(label));
    await laptop.evaluate(`document.querySelector('.task[data-key=new] [data-field=mention]').focus()`);
    await laptop.call('Input.insertText', { text: 'Codex' });
    await laptop.key('Enter', { text: '\r' });
    assert.equal(await laptop.evaluate(`document.querySelector('.task[data-key=new] textarea.edit').value`), '@Codex E2E with options');
    assert.equal(read().includes('E2E with options'), false, 'setting a field added the task early');
    await laptop.shot('laptop-new-task-options');
    await laptop.evaluate(pick('Add'));
    await fileUntil((t) => /- \[>\] P1: By \d\d \w{3} \d{4}\. @Codex E2E with options <!-- id:/.test(t), 'new task with its options in the file');
  });

  await step('phone: Delete works while editing; swipes step through states; Save and Close buttons', async () => {
    await phone.reload();
    await phone.synced();
    // Add with taps: the keyboard's Enter is a new line; Add saves.
    await phone.tap('#add');
    await phone.wait(`document.activeElement?.matches('.task[data-key=new] textarea.edit')`, 'new task focused');
    await phone.call('Input.insertText', { text: 'E2E phone add' });
    await phone.key('Enter', { text: '\r' });
    await phone.call('Input.insertText', { text: '- a detail' });
    await phone.tap('.task[data-key=new] .edit-actions .primary');
    await fileUntil((t) => /E2E phone add <!-- id:[a-z0-9]+ -->\n {4}- a detail\n/.test(t), 'phone add with a detail');
    const key = await phone.evaluate(`[...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('E2E phone add')).dataset.key`);
    const row = `.task[data-key="${key}"]`;
    await phone.tap(`${row} .text`);
    await phone.wait(`document.querySelector('${row}.open')`, 'tap opens the added task');
    const box = (b) => (t) => t.split('\n').some((l) => l.includes(`- [${b}] `) && l.includes('E2E phone add'));
    // Save: edit the title, tap Save.
    await phone.tap(`${row} .title`);
    await phone.wait(`document.activeElement?.matches('${row} textarea.edit')`, 'editing');
    await phone.call('Input.insertText', { text: ' now' });
    await phone.shot('phone-editing');
    await phone.tap(`${row} .edit-actions .primary`);
    await phone.wait(`!document.querySelector('${row} textarea.edit') && document.querySelector('${row}.open')`, 'Save leaves the task open');
    await fileUntil((t) => /E2E phone add now <!-- id:/.test(t), 'Save did not reach the file');
    // Collapse (beside the title) collapses it.
    await phone.tap(`${row} .close-panel`);
    await phone.wait(`!document.querySelector('.task.open')`, 'Close collapses');
    // Swipe right: To do → Started → Partly done; left: back to Started, then To do.
    await phone.swipe(`${row} .main`, 160);
    await fileUntil(box('>'), 'swipe right → Started');
    await phone.swipe(`${row} .main`, 160);
    await fileUntil(box('.'), 'swipe right → Partly done');
    await phone.swipe(`${row} .main`, -160);
    await fileUntil(box('>'), 'swipe left → Started');
    await phone.swipe(`${row} .main`, -160);
    await fileUntil(box(' '), 'swipe left → To do');
    assert.equal(await phone.evaluate(`!!document.querySelector('.task.open')`), false, 'a swipe opened the task');
    // Delete while the text box has the focus: the tap must not be swallowed by the save on blur.
    await phone.tap(`${row} .main .text`);
    await phone.tap(`${row} .title`);
    await phone.wait(`document.activeElement?.matches('${row} textarea.edit')`, 'editing again');
    await phone.call('Input.insertText', { text: ' x' });
    await phone.tap(`${row} .tool.danger`);
    await phone.wait(`!document.querySelector('${row}')`, 'deleted row still listed');
    await fileUntil((t) => !t.includes('E2E phone add'), 'delete did not reach the file');
  });

  await step('phone: a tap whose click lands at once still opens the text box with the focus', async () => {
    const row = await phone.evaluate(`'.task[data-key="' + ${firstTask}.dataset.key + '"]'`);
    const quick = (selector) => phone.evaluate(`(() => { const e = document.querySelector('${row} ${selector}'); for (const n of ['pointerdown', 'pointerup']) e.dispatchEvent(new PointerEvent(n, { bubbles: true })); e.click(); })()`);
    await quick('.text');
    await phone.wait(`document.querySelector('${row}.open .title')`, 'opened');
    await delay(300);
    await quick('.title');
    await delay(300);
    assert(await phone.evaluate(`!!document.activeElement?.matches('${row} textarea.edit')`), 'the text box has no focus');
    await phone.tap(`${row} .edit-actions .quiet`);
    await phone.tap(`${row} .close-panel`);
  });

  await step('a saved change stays on screen while the new file is still on its way', async () => {
    const before = read();
    await phone.go('#/inbox');
    await phone.reload();
    await phone.synced();
    // The server answers the change at once, but the file it leads to comes back slowly.
    await phone.evaluate(`(() => { const real = window.fetch; window.fetch = async (url, options) => { if (String(url).endsWith('api/state')) await new Promise((r) => setTimeout(r, 2500)); return real(url, options); }; })()`);
    await phone.evaluate(`document.getElementById('add').click()`);
    await phone.wait(`document.activeElement?.matches('.task[data-key=new] textarea.edit')`, 'new task focused');
    await phone.call('Input.insertText', { text: 'E2E slow file' });
    await phone.tap('.task[data-key=new] .edit-actions .primary');
    await fileUntil((t) => t.includes('E2E slow file'), 'added');
    await delay(500);
    const listed = `[...document.querySelectorAll('#content .task')].filter((r) => r.textContent.includes('E2E slow file'))`;
    await phone.evaluate(`${listed}[0].querySelector('.box').click()`);
    await delay(300);
    assert.equal(await phone.evaluate(`${listed}.map((r) => r.dataset.state).join()`), 'x', 'the added task vanished');
    await fileUntil((t) => /- \[x\] .*E2E slow file/.test(t), 'completed');
    await phone.wait(`!document.getElementById('sync-status').textContent`, 'nothing left waiting');
    assert.equal(await phone.evaluate(`${listed}.length`), 1);
    await phone.reload();
    writeFileSync(file, before);
    await delay(1500);
    await phone.go('#/queue');
  });

  await step('phone: a long note grows, swipes scroll the page, and the larger box keeps focus', async () => {
    const size = (height) => phone.call('Emulation.setDeviceMetricsOverride', { width: 393, height, deviceScaleFactor: 2, mobile: true });
    const area = '.task[data-key=new] textarea.edit', toggle = '.task[data-key=new] .tall-toggle', save = '.task[data-key=new] .edit-actions .primary';
    const hit = (selector) => phone.evaluate(`(() => { const e = document.querySelector('${selector}'), b = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); })()`);
    const box = () => phone.evaluate(`(() => { const e = document.querySelector('${area}'), b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: b.height, inner: e.scrollHeight - e.clientHeight, focused: document.activeElement === e, actions: document.querySelector('.edit-actions').getBoundingClientRect().top, y: scrollY, h: innerHeight }; })()`);
    await size(500);  // as with the keyboard open
    try {
      await phone.evaluate('scrollTo(0, 1500)');
      await phone.evaluate(`document.getElementById('add').click()`);
      await phone.wait(`document.activeElement?.matches('${area}')`, 'new task focused');
      await delay(800);
      const small = await box();
      assert(small.top >= 0 && small.bottom < small.actions + 12, `the box opened off screen at ${small.top}`);
      await phone.shot('phone-note-small');
      await phone.tap(toggle);
      const tall = await box();
      await phone.shot('phone-note-tall');
      assert(small.height < 120 && tall.height >= 0.69 * tall.h, `box ${small.height} -> ${tall.height} of ${tall.h}`);
      assert(tall.focused, 'the toggle took the focus');
      assert(await phone.evaluate(`document.querySelector('${area}').offsetWidth > innerWidth - 16`), 'the tall box is not edge to edge');
      assert(await phone.evaluate(`document.querySelector('.edit-actions').offsetHeight < 60`), 'the Save row wraps');
      assert(await hit(save), 'Save is covered in the tall box');
      await phone.tap(toggle);
      const back = await box();
      assert(back.focused && Math.abs(back.height - small.height) < 2, 'the toggle did not shrink the box');
      await phone.call('Input.insertText', { text: 'E2E long note' });
      for (let i = 1; i <= 40; i++) { await phone.key('Enter', { text: '\r' }); await phone.call('Input.insertText', { text: `- bullet ${i}` }); }
      await delay(300);
      const long = await box();
      await phone.shot('phone-note-long');
      assert(long.inner <= 2, `the box scrolls inside by ${long.inner}`);
      assert(long.bottom <= long.actions + 12, `the last line (${long.bottom}) is behind the Save row (${long.actions})`);
      assert(await hit(save), 'Save is covered in a long note');
      // A swipe that starts on the text moves the page, both ways.
      const drag = async (from, to) => {
        await phone.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 150, y: from }] });
        for (let i = 1; i <= 10; i++) { await phone.call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 150, y: from + (to - from) * i / 10 }] }); await delay(16); }
        await phone.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await delay(500);
      };
      await drag(100, 330);
      const up = await box();
      assert(up.y < long.y - 100, `swiping down on the text: ${long.y} -> ${up.y}`);
      assert(await hit(save), 'Save is out of reach mid-note');
      await phone.shot('phone-note-mid');
      await drag(330, 60);
      await drag(330, 60);
      assert((await box()).y > up.y + 100, 'swiping up on the text did not scroll the page');
      await phone.shot('phone-note-options');
      await phone.tap('.task[data-key=new] .edit-actions .quiet');
      await phone.tap('#add');
      assert((await box()).height < 120, 'the next task did not start small');
      await phone.tap('.task[data-key=new] .edit-actions .quiet');
    } finally {
      await size(852);
    }
  });

  await step('phone: unsaved text survives a reload, for an edit and for a new task', async () => {
    const first = `#content ul.tasks > .task:not(.ghost)`;
    const text = await phone.evaluate(`document.querySelector('${first} .text').textContent`);
    await phone.tap(`${first} .main .text`);
    await phone.tap(`.task.open .title`);
    await phone.wait(`document.activeElement?.matches('.task.open textarea.edit')`, 'editing');
    await phone.call('Input.insertText', { text: ' unsaved words' });
    await phone.reload();
    // Either it reopens with the draft, or leaving the page already saved it: never lost.
    await phone.wait(`document.querySelector('.task.open textarea.edit')?.value.includes('unsaved words') || [...document.querySelectorAll('.task .text, .task .title')].some((t) => t.textContent.includes('unsaved words'))`, 'edit lost on reload');
    if (await phone.evaluate(`!!document.querySelector('.task.open textarea.edit')`)) await phone.tap('.task.open .edit-actions .primary');
    await fileUntil((t) => t.includes(text.slice(0, 20)) && t.includes('unsaved words'), 'edit not saved after reload');
    await phone.tap('#add');
    await phone.wait(`document.activeElement?.matches('.task[data-key=new] textarea.edit')`, 'new task focused');
    await phone.call('Input.insertText', { text: 'E2E half typed' });
    await phone.reload();
    await phone.wait(`document.querySelector('.task[data-key=new] textarea.edit')?.value === 'E2E half typed'`, 'new task lost on reload');
    await phone.tap('.task[data-key=new] .edit-actions .quiet');
    await phone.wait(`!document.querySelector('.task[data-key=new]')`, 'Cancel discards');
    await phone.reload();
    assert.equal(await phone.evaluate(`!!document.querySelector('.task[data-key=new], textarea.edit')`), false, 'a discarded draft came back');
    assert(!read().includes('E2E half typed'), 'a half-typed new task was added');
  });

  await step('unsaved text: a change made elsewhere is merged, never overwritten; a refused edit comes back', async () => {
    const before = read();
    writeFileSync(file, before.replace(/^- Queue(\r?\n)/m, (m, nl) => `${m}  - [ ] 11 Dec 2026. E2E draft task <!-- id:e2edft -->${nl}    - detail one${nl}`));
    try {
      const row = `document.querySelector('.task[data-key=e2edft]')`, box = `document.querySelector('.task[data-key=e2edft] textarea.edit')`;
      const type = async (text) => {
        await laptop.wait(row, 'task shows');
        if (!await laptop.evaluate(`!!document.querySelector('.task[data-key=e2edft] .title')`)) await laptop.evaluate(`${row}.querySelector('.text').click()`);
        await laptop.evaluate(`${row}.querySelector('.title').click()`);
        await laptop.wait(`document.activeElement === ${box}`, 'editing');
        await laptop.call('Input.insertText', { text });
      };
      const save = () => laptop.evaluate(`${row}.querySelector('.edit-actions .primary').click()`);
      await laptop.reload();
      await type(' mine');
      writeFileSync(file, read().replace('- detail one', '- detail changed elsewhere'));
      await laptop.wait(`${row}.querySelector('.changed')`, 'a change elsewhere is shown');
      await laptop.reload();
      assert(await laptop.evaluate(`${box}.value.includes('E2E draft task mine')`), 'draft lost on reload');
      await save();
      await fileUntil((t) => t.includes('E2E draft task mine') && t.includes('- detail changed elsewhere'), 'not merged');
      await laptop.synced();
      await type(' again');
      writeFileSync(file, read().replace('E2E draft task mine', 'E2E renamed elsewhere'));
      await laptop.wait(`${row}.querySelector('.changed')`, 'the rename is shown');
      await save();
      await laptop.wait(`document.getElementById('toast').textContent.includes('Your text is kept')`, 'refused edit not reported');
      assert(read().includes('E2E renamed elsewhere') && !read().includes('mine again'), 'the file was overwritten');
      await laptop.wait(`${box}?.value.includes('E2E draft task mine again')`, 'the text came back');
      await laptop.evaluate(`[...${row}.querySelectorAll('.edit-actions button')].find((b) => b.textContent === 'Cancel').click()`);
    } finally {
      writeFileSync(file, before);
    }
  });

  await step('offline: complete, add and reorder survive closing and reopening offline, then sync', async () => {
    await phone.reload();
    await phone.offline(true);
    const target = await phone.evaluate(`${firstTask}.querySelector('.text').textContent`);
    await phone.evaluate(`${firstTask}.querySelector('.box').click()`);
    await phone.evaluate(`document.getElementById('add').click()`);
    await phone.call('Input.insertText', { text: 'E2E offline capture' });
    await phone.key('Enter', { modifiers: 2 });
    await phone.wait(`document.getElementById('sync-status').className.includes('offline')`, 'offline indicator');
    await phone.shot('phone-offline');
    // Close and reopen while offline.
    await phone.call('Page.navigate', { url: base + '/todo/#/queue' });
    await phone.wait(`[...document.querySelectorAll('.task .text')].some((t) => t.textContent.includes('E2E offline capture'))`, 'offline add survives reload');
    assert(!read().includes('E2E offline capture'), 'reached server while offline?');
    await phone.offline(false);
    await phone.evaluate(`document.getElementById('sync-status').click()`);
    await phone.synced();
    const text = read();
    assert(text.includes('E2E offline capture'));
    assert(text.split('\n').some((l) => l.includes('- [x] ') && l.includes(target.slice(0, 15))), 'offline completion synced');
  });

  await step('two devices: laptop edits while phone marks started; both survive', async () => {
    await laptop.reload();
    await phone.reload();
    const key = await laptop.evaluate(`[...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('E2E pasted two')).dataset.key`);
    await phone.offline(true);
    await phone.evaluate(`(() => { const r = [...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('E2E pasted two')); r.querySelector('.text').click(); })()`);
    await phone.wait(`document.querySelector('.task.open .seg')`, 'panel');
    await phone.shot('phone-open-task');
    await phone.evaluate(`[...document.querySelectorAll('.task.open .seg button')].find((b) => b.textContent === 'Started').click()`);
    await laptop.evaluate(`document.querySelector('.task[data-key="${key}"] .text').click()`);
    await laptop.wait(`document.querySelector('.task.open .title')`, 'opens without editing');
    assert.equal(await laptop.evaluate(`!!document.querySelector('.task.open textarea.edit')`), false, 'editable on first click');
    await laptop.evaluate(`document.querySelector('.task.open .title').click()`);
    await laptop.wait(`document.activeElement?.matches('.task.open textarea.edit')`, 'second click edits in place');
    await laptop.shot('laptop-open-task');
    await laptop.evaluate(`(() => { const t = document.querySelector('.task.open textarea.edit'); t.value = t.value + '\\n- added on laptop'; t.dispatchEvent(new Event('input')); })()`);
    // Clicking outside saves the edit and collapses the task.
    await laptop.evaluate(`document.querySelector('h2.section').click()`);
    await laptop.wait(`!document.querySelector('.task.open')`, 'collapses on outside click');
    await laptop.synced();
    await phone.offline(false);
    await phone.evaluate(`document.getElementById('sync-status').click()`);
    await fileUntil((t) => /- \[>\] \d\d \w{3} \d{4}\. E2E pasted two <!-- id:[a-z0-9]+ -->\n {4}- added on laptop\n/.test(t), 'phone state + laptop edit merged');
  });

  await step('keyboard: j/k selection, x completes, u undoes', async () => {
    await laptop.reload();
    await laptop.evaluate(`document.body.focus()`);
    await laptop.key('j');
    await laptop.key('j');
    const sel = await laptop.evaluate(`document.activeElement.dataset.key`);
    assert(sel, 'no selection');
    const before = read();
    await laptop.key('x');
    await laptop.wait(`document.querySelector('.task.ghost')`, 'x completes');
    await fileUntil((t) => strip(t) !== strip(before), 'x did not reach the file');
    await laptop.evaluate(`document.body.focus()`);
    await laptop.key('u');
    await fileUntil((t) => strip(t) === strip(before), 'undo did not restore');
  });

  await step('skip with reason writes #SKIP to today\'s log', async () => {
    await laptop.reload();
    await laptop.evaluate(`document.body.focus()`);
    await laptop.key('j');
    const text = await laptop.evaluate(`document.activeElement.querySelector('.text').textContent`);
    await laptop.key('Enter');
    await laptop.wait(`document.querySelector('.task.open .skip-toggle')`, 'panel');
    await laptop.evaluate(`document.querySelector('.task.open .skip-toggle').click()`);
    await laptop.wait(`document.querySelector('.task.open [data-field=reason]')`, 'reason field');
    await laptop.call('Page.bringToFront');
    await laptop.evaluate(`document.querySelector('.task.open [data-field=reason]').focus()`);
    await laptop.call('Input.insertText', { text: 'e2e rea' });
    // A change from elsewhere re-renders the list mid-typing: the text and the caret must survive.
    await laptop.evaluate(`window.__marker = document.querySelector('.task.open .seg'); window.__box = document.activeElement`);
    writeFileSync(file, read().replace('\n', '\n<!-- re-render -->\n'));
    await laptop.wait(`document.querySelector('.task.open .seg') !== window.__marker`, 're-render while typing');
    assert(await laptop.evaluate(`document.activeElement === window.__box && window.__box.isConnected`), 'the box being typed in was replaced');
    await laptop.call('Input.insertText', { text: 'son' });
    assert.equal(await laptop.evaluate(`document.querySelector('.task.open [data-field=reason]')?.value + ' | ' + (document.activeElement === window.__box)`), 'e2e reason | true');
    writeFileSync(file, read().replace('\n<!-- re-render -->\n', '\n'));
    await laptop.key('Enter');
    await fileUntil((t) => t.split('\n').some((l) => l.includes('#SKIP e2e reason.') && l.includes(text.slice(0, 15))), 'skip line');
  });

  await step('Done on a skipped task completes it', async () => {
    const line = () => read().split('\n').find((l) => l.includes('e2e reason.'));
    const text = line().replace(/^.*?e2e reason\. /, '').replace(/ <!--.*$/, '').replace(/^\d\d \w{3} \d{4}\. /, '').slice(0, 15);
    await laptop.wait(`document.querySelector('.task.open .seg[aria-label=State]')`, 'panel still open');
    await laptop.evaluate(`[...document.querySelectorAll('.task.open .seg[aria-label=State] button')].find((b) => b.textContent === 'Done').click()`);
    await fileUntil((t) => t.split('\n').some((l) => /- \[x\] /.test(l) && l.includes(text) && !l.includes('#SKIP')), 'skipped task not completed');
  });

  await step('Done, with a result: the field marks it done and writes #RESULT', async () => {
    await laptop.reload();
    const text = await laptop.evaluate(`${firstTask}.querySelector('.text').textContent`);
    await laptop.evaluate(`${firstTask}.querySelector('.text').click()`);
    await laptop.wait(`document.querySelector('.task.open [data-field=result]')`, 'result field');
    await laptop.evaluate(`document.querySelector('.task.open [data-field=result]').focus()`);
    await laptop.call('Input.insertText', { text: 'shipped it' });
    await laptop.key('Enter');
    await laptop.wait(`document.querySelector('.task.open')?.dataset.state === 'x'`, 'shown as done');
    await laptop.shot('laptop-done-with-result');
    await fileUntil((t) => t.split('\n').some((l) => /- \[x\] /.test(l) && l.includes(text.slice(0, 15)) && / #RESULT shipped it( <!--|$)/.test(l)), 'done with #RESULT');
    // The title and text box show the task without the result (it has its own field).
    assert.equal(await laptop.evaluate(`document.querySelector('.task.open .title').textContent.includes('#RESULT')`), false, 'result shown twice');
    await laptop.evaluate(`document.querySelector('.task.open .title').click()`);
    assert.equal(await laptop.evaluate(`document.querySelector('.task.open textarea.edit').value.includes('#RESULT')`), false, 'result in the text box');
  });

  await step('one date, priority and @tags are edited in place', async () => {
    await laptop.reload();
    const row = `[...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('E2E first quick task'))`;
    await laptop.evaluate(`${row}.querySelector('.text').click()`);
    await laptop.wait(`document.querySelector('.task.open .seg[aria-label=Date]')`, 'date control');
    await laptop.evaluate(`[...document.querySelectorAll('.task.open .seg[aria-label=Date] button')].find((b) => b.textContent === 'Due').click()`);
    await laptop.wait(`document.querySelector('.task.open label.check input')`, 'estimate checkbox');
    await laptop.evaluate(`document.querySelector('.task.open label.check input').click()`);
    await laptop.evaluate(`[...document.querySelectorAll('.task.open .seg[aria-label=Priority] button')].find((b) => b.textContent === 'P1').click()`);
    await laptop.evaluate(`document.querySelector('.task.open [data-field=mention]').focus()`);
    await laptop.call('Input.insertText', { text: 'Pi' });
    await laptop.key('Enter');
    await laptop.wait(`[...document.querySelectorAll('.task.open .mention-chip')].some((c) => c.textContent.includes('@Pi'))`, 'mention chip');
    await laptop.shot('laptop-due-panel');
    const gap = await laptop.evaluate(`(() => { const l = document.querySelector('.task.open label.check'); const [i, s] = [l.querySelector('input'), l.querySelector('span')].map((e) => e.getBoundingClientRect()); return { dx: s.left - i.right, dy: Math.abs((s.top + s.bottom) / 2 - (i.top + i.bottom) / 2) }; })()`);
    assert(gap.dx >= 0 && gap.dx < 12 && gap.dy < 4, 'estimate checkbox apart from its label: ' + JSON.stringify(gap));
    await fileUntil((t) => /- \[ \] P1: By \d\d \w{3} \d{4}\? @Pi E2E first quick task/.test(t), 'P1: By DATE? @Pi');
  });

  await step('an edit made elsewhere shows up within seconds (long poll)', async () => {
    await laptop.call('Page.bringToFront');
    await laptop.go('#/queue');
    await laptop.wait(`!document.hidden`, 'visible');
    await delay(1500);
    const t0 = Date.now();
    writeFileSync(file, read().replace('E2E first quick task', 'E2E first quick task, edited in VS Code'));
    await laptop.wait(`document.body.textContent.includes('edited in VS Code')`, 'external edit visible', 150);
    const ms = Date.now() - t0;
    assert(ms < 12000, `took ${ms} ms`);
    results.push(`     external edit visible after ${ms} ms`);
  });

  await step('views render in both themes; search finds the archive', async () => {
    for (const view of ['today', 'inbox', 'agents', 'queue?s=completed', 'lists', 'suggested']) {
      await laptop.go('#/' + view);
      await laptop.wait(`document.querySelector('#content').children.length > 0`, view);
    }
    // The Expired state lists the expired ideas (the real file has many), linked from Queue.
    await laptop.go('#/queue?s=expired');
    await laptop.wait(`document.querySelectorAll('#content .task .pill').length && [...document.querySelectorAll('#content .task')].every((r) => r.textContent.includes('Expired'))`, 'expired tasks listed');
    // Today lists tasks under way (earlier steps started some).
    await laptop.go('#/today');
    await laptop.wait(`[...document.querySelectorAll('#content h2')].some((h) => h.textContent.startsWith('In progress'))`, 'In progress section');
    assert(await laptop.evaluate(`[...document.querySelectorAll('#content .task')].some((r) => r.dataset.state === '>' || r.dataset.state === '.')`), 'a started task on Today');
    await laptop.shot('laptop-today-light');
    await laptop.evaluate(`window.theme.set('dark')`);
    await phone.evaluate(`window.theme.set('dark')`);
    await phone.go('#/today');
    await phone.shot('phone-today-dark');
    await phone.go('#/agents');
    await phone.shot('phone-agents-dark');
    await laptop.go('#/queue?s=completed');
    await laptop.shot('laptop-done-dark');
    await laptop.evaluate(`(() => { const s = document.getElementById('search'); s.value = 'datasette'; s.dispatchEvent(new Event('input')); })()`);
    await laptop.wait(`[...document.querySelectorAll('.pill')].some((p) => p.textContent === 'Archive')`, 'archive search');
    await laptop.shot('laptop-search-dark');
    await laptop.evaluate(`window.theme.set('auto')`);
    await phone.evaluate(`window.theme.set('auto')`);
  });

  await step('a future date defers a task until that day; State, #tag and @tag dropdowns filter; the Done tab is gone', async () => {
    const before = read();
    const later = new Date(Date.now() + 3 * 864e5);
    const date = `${later.getDate()} ${later.toLocaleString('en', { month: 'short' })} ${later.getFullYear()}`;
    writeFileSync(file, before.replace(/^- Queue(\r?\n)/m, (m, nl) => `${m}  - [ ] ${date}. #Later @Pat Deferred e2e task${nl}`));
    const sel = (label) => `document.querySelector('#toolbar select[aria-label="${label}"]')`;
    // A mouse opens the native list with a pointerdown whose pointerup the page never sees: the pick must still show at once.
    const pick = (label, value) => laptop.evaluate(`(() => { const s = ${sel(label)}; s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const has = (text) => laptop.evaluate(`[...document.querySelectorAll('#content .task')].some((r) => r.textContent.includes(${JSON.stringify(text)}))`);
    await laptop.go('#/queue');
    await laptop.wait(`[...document.querySelectorAll('#content a')].some((a) => a.getAttribute('href') === '#/queue?s=deferred')`, 'link to deferred tasks');
    assert(!(await has('Deferred e2e task')), 'a deferred task shows in Queue');
    assert.equal(await laptop.evaluate(`document.querySelector('#tabs a[data-view=done]')`), null, 'Done tab');
    const states = await laptop.evaluate(`[...${sel('State')}.options].map((o) => o.value).join()`);
    assert.equal(states, 'open,pending,started,partial,overdue,deferred,expired,skipped,completed');
    await pick('State', 'deferred');
    await laptop.wait(`location.hash === '#/queue?s=deferred'`, 'state in the URL');
    await laptop.wait(`[...document.querySelectorAll('#content .task')].some((r) => r.textContent.includes('Deferred e2e task') && r.textContent.includes('Starts'))`, 'deferred task listed with its start');
    await laptop.shot('laptop-deferred');
    // Start is the plain date: the panel shows the deferred date under Start, and a preset moves it.
    const iso = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, '0')}-${String(later.getDate()).padStart(2, '0')}`;
    await laptop.evaluate(`[...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('Deferred e2e task')).querySelector('.text').click()`);
    await laptop.wait(`document.querySelector('.task.open .seg[aria-label=Date] [aria-checked=true]')?.textContent === 'Start'`, 'Start selected for a plain date');
    assert.equal(await laptop.evaluate(`document.querySelector('.task.open input[aria-label="Starts on"]').value`), iso);
    await laptop.evaluate(`[...document.querySelectorAll('.task.open .presets button')].find((b) => b.textContent === '+1 wk').click()`);
    await fileUntil((t) => t.split('\n').some((l) => /- \[ \] \d{1,2} \w{3} \d{4}\. #Later @Pat Deferred e2e task/.test(l) && !l.includes(date)), 'start date moved a week later');
    await laptop.key('Escape');
    await pick('#tag', 'Later');
    assert(await laptop.evaluate(`[...document.querySelectorAll('#content .task')].every((r) => r.textContent.includes('#Later'))`), '#tag filter');
    await pick('#tag', '');
    await pick('@tag', 'Pat');
    assert(await has('Deferred e2e task'), '@tag filter');
    await laptop.go('#/today');
    assert(!(await has('Deferred e2e task')), 'a deferred task shows on Today');
    await laptop.go('#/queue?s=completed');
    await laptop.wait(`document.querySelector('#content h2')?.textContent.startsWith('Completed') && [...document.querySelectorAll('#content .task:not(.subtask)')].every((r) => r.dataset.state === 'x')`, 'completed tasks by day (their subtasks keep their own state)');
    await laptop.go('#/done?f=expired');
    await laptop.wait(`${sel('State')}?.value === 'expired'`, 'old Done links still work');
    await phone.go('#/queue');
    await phone.shot('phone-queue-filters');
    writeFileSync(file, before);
  });

  await step('search results filter by State, #tag and @tag, and sort; Queue filters come back after', async () => {
    const before = read();
    writeFileSync(file, before.replace(/^- Queue(\r?\n)/m, (m, nl) => m + ['  - [ ] P2: Note on subzorbles', '  - [ ] P3: Zorble one #Zed @Pat', '  - [>] P1: The zorble two #Zed'].map((l) => l + nl).join(''))
      .replace(/^- \d{1,2} \w{3} \d{4}(\r?\n)/m, (m, nl) => `${m}  - [x] Zorble done @Pat${nl}`));
    const sel = (label) => `document.querySelector('#toolbar select[aria-label^="${label}"]')`;
    const pick = (label, value) => laptop.evaluate(`(() => { const s = ${sel(label)}; s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const search = (q, on = laptop) => on.evaluate(`(() => { const s = document.getElementById('search'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input')); })()`);
    const shows = (list, label) => laptop.wait(`[...document.querySelectorAll('#content ul[data-list=current] .task .text')].map((r) => r.textContent.match(/subzorbles|one|two|done/)?.[0]).join() === '${list}'`, label);
    await laptop.go('#/queue');
    await laptop.wait(`document.querySelector('#content').textContent.includes('subzorbles')`, 'fixture');
    await pick('#tag', 'Zed');
    await search('zorble');
    await shows('one,two,done,subzorbles', 'every state, by relevance');
    assert.equal(await laptop.evaluate(`['Sort', 'State', '#tag', '@tag'].map((l) => document.querySelector('#toolbar select[aria-label^="' + l + '"]').value).join('|')`), 'relevance|||');
    await pick('Sort', 'priority');
    await shows('two,done,subzorbles,one', 'by priority');
    await pick('State', 'open');
    await shows('two,subzorbles,one', 'Open');
    assert.equal(await laptop.evaluate('location.hash'), '#/queue', 'a search filter leaves the URL alone');
    await pick('#tag', 'Zed');
    await shows('two,one', '#tag');
    await pick('@tag', 'Pat');
    await shows('one', '@tag');
    await search('zorble o');
    await shows('one', 'filters stay while the query changes');
    await laptop.shot('laptop-search-filters');
    await search('');
    await laptop.wait(`${sel('#tag')}?.value === 'Zed' && ${sel('Sort')}.value === 'manual'`, 'Queue filters are back');
    await search('zorble');
    await shows('one,two,done,subzorbles', 'a new search starts afresh');
    assert.equal(await laptop.evaluate(`[...document.querySelectorAll('#content .task')].filter((r) => [...r.querySelectorAll('.pill')].some((p) => p.textContent.startsWith('Done '))).map((r) => r.dataset.state).join()`), 'x', 'a finished result says when');
    // A task finished in one search does not follow you into the next.
    await laptop.evaluate(`[...document.querySelectorAll('#content .task')].find((r) => r.textContent.includes('two')).querySelector('.box').click()`);
    await laptop.wait(`document.querySelector('#content .task.ghost')`, 'finished in place');
    await search('subzorbles');
    await shows('subzorbles', 'only what matches the new search');
    await laptop.synced();
    await phone.go('#/today');
    await search('zorble', phone);
    await phone.wait(`document.querySelectorAll('#toolbar select').length === 4`, 'controls on the phone');
    assert(await phone.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
    await phone.shot('phone-search-filters');
    writeFileSync(file, before);
    await laptop.wait(`!document.querySelector('#content').textContent.includes('orbles')`, 'the restored file is loaded');
    // Another view clears the search and Queue's filters for the next steps.
    await laptop.go('#/inbox');
    await phone.go('#/inbox');
  });

  await step('subtasks: indented subtasks, finished toggle, interleaved notes, add, reorder, promote and indent in Markdown', async () => {
    const before = read();
    const fixture = [
      '  - [ ] E2E Launch workshop <!-- id:e2ewksp -->',
      '    - Sub bullet 1',
      '    - [x] Book main hall',
      '    - [ ] Draft speaker schedule',
      "      - Sub task's sub bullet",
      '    - [ ] Publish registration page',
      '    - [ ] #SKIP Optional for pilot. Record teaser video.',
      '    - Sub bullet 2',
    ].join('\n');
    writeFileSync(file, before.replace(/^- Queue(\r?\n)/m, (m, nl) => `${m}${fixture}${nl}`));
    try {
      await laptop.go('#/queue');
      await laptop.wait(`[...document.querySelectorAll('#content .task')].some((r) => r.textContent.includes('E2E Launch workshop'))`, 'fixture rendered');
      const pKey = 'e2ewksp';
      const toggleSel = `.task[data-key="${pKey}"] .subtasks-toggle`;
      assert.match(await laptop.evaluate(`document.querySelector(${JSON.stringify(toggleSel)})?.textContent || ''`), /2 finished/);
      const geom = await laptop.evaluate(`(() => {
        const p = document.querySelector('.task[data-key="${pKey}"]');
        const s1 = p.nextElementSibling, s2 = s1?.nextElementSibling, s3 = s2?.nextElementSibling;
        return {
          body: p.querySelector('.body')?.textContent || '',
          s1Sub: s1?.classList.contains('subtask'), s2Sub: s2?.classList.contains('subtask'), s3Sub: s3?.classList.contains('subtask'),
          s1Body: s1?.querySelector('.body')?.textContent || '',
          indentPx: s1.querySelector('.box').getBoundingClientRect().left - p.querySelector('.box').getBoundingClientRect().left,
        };
      })()`);
      assert.equal(geom.s1Sub && geom.s2Sub && !geom.s3Sub, true, 'expected 2 open subtasks under parent: ' + JSON.stringify(geom));
      assert(geom.body.includes('Sub bullet 1') && geom.body.includes('Sub bullet 2'), 'interleaved parent bullets shown: ' + geom.body);
      assert(geom.s1Body.includes("Sub task's sub bullet"), 'subtask detail shown: ' + geom.s1Body);
      assert(geom.indentPx >= 20, `subtask not visually indented (${geom.indentPx}px)`);
      await laptop.shot('laptop-subtasks-collapsed');
      await phone.go('#/queue');
      await phone.wait(`[...document.querySelectorAll('#content .task')].some((r) => r.textContent.includes('E2E Launch workshop'))`, 'phone fixture');
      await phone.shot('phone-subtasks-collapsed');
      // Expanding "2 finished ▾" reveals all 4 subtasks in file order; clicking again hides the finished 2.
      await laptop.evaluate(`document.querySelector(${JSON.stringify(toggleSel)}).click()`);
      const expandedCount = await laptop.evaluate(`(() => {
        let n = 0, r = document.querySelector('.task[data-key="${pKey}"]').nextElementSibling;
        while (r?.classList.contains('subtask')) { n++; r = r.nextElementSibling; }
        return n;
      })()`);
      assert.equal(expandedCount, 4, `expected 4 subtasks expanded, got ${expandedCount}`);
      await laptop.shot('laptop-subtasks-expanded');
      await laptop.evaluate(`document.querySelector(${JSON.stringify(toggleSel)}).click()`);
      // Add a subtask under parent via the panel's Subtask button.
      await laptop.evaluate(`document.querySelector('.task[data-key="${pKey}"] .text').click()`);
      await laptop.wait(`document.querySelector('.task[data-key="${pKey}"].open')`, 'parent open');
      await laptop.evaluate(`[...document.querySelectorAll('.task.open .tool')].find((b) => b.textContent.includes('Subtask')).click()`);
      await laptop.wait(`document.querySelector('.task.subtask[data-key=new] textarea.edit')`, 'new subtask open and indented');
      await laptop.call('Input.insertText', { text: 'E2E Order catering' });
      await laptop.key('Enter', { modifiers: 2 });
      await fileUntil((t) => / {4}- \[ \] E2E Order catering <!-- id:[a-z0-9]+ -->\n/.test(t), 'added subtask in Markdown');
      // Reorder the new subtask down past "Draft speaker schedule" with Alt+ArrowDown.
      const subKey = await laptop.evaluate(`[...document.querySelectorAll('#content .task.subtask')].find((r) => r.textContent.includes('E2E Order catering')).dataset.key`);
      await laptop.evaluate(`document.querySelector('.task[data-key="${subKey}"]').focus()`);
      await laptop.key('ArrowDown', { modifiers: 1 });
      await fileUntil((t) => t.indexOf('Draft speaker schedule') < t.indexOf('E2E Order catering'), 'subtask reordered in Markdown');
      // Promote subtask to main task with Alt+ArrowLeft, then indent it back with Alt+ArrowRight.
      await laptop.evaluate(`document.querySelector('.task[data-key="${subKey}"]').focus()`);
      await laptop.key('ArrowLeft', { modifiers: 1 });
      await fileUntil((t) => /\n {2}- \[ \] E2E Order catering <!-- id:/.test(t), 'promoted to main task (indent 2) in Markdown');
      await laptop.wait(`!document.querySelector('.task[data-key="${subKey}"]').classList.contains('subtask')`, 'rendered unindented');
      await laptop.evaluate(`document.querySelector('.task[data-key="${subKey}"]').focus()`);
      await laptop.key('ArrowRight', { modifiers: 1 });
      await fileUntil((t) => /\n {4}- \[ \] E2E Order catering <!-- id:/.test(t), 're-indented as subtask (indent 4) in Markdown');
      await laptop.wait(`document.querySelector('.task[data-key="${subKey}"]').classList.contains('subtask')`, 'rendered indented again');
      // Completing a subtask updates [x] in place under parent (does not move to Done log).
      await laptop.evaluate(`document.querySelector('.task[data-key="${subKey}"] .box').click()`);
      await fileUntil((t) => /\n {4}- \[x\] E2E Order catering <!-- id:/.test(t) && !t.split('## Dec 2026\n')[1]?.includes('E2E Order catering'), 'completed subtask stays under parent');
    } finally {
      writeFileSync(file, before);
    }
  });

  await step('the first load opens Queue, even at the old start page; reloading Today and the Today shortcut show Today', async () => {
    const load = async (hash, first) => {
      if (first) await laptop.evaluate(`sessionStorage.clear()`);
      await laptop.call('Page.navigate', { url: 'about:blank' });
      await laptop.go(hash);
      return laptop.evaluate(`document.querySelector('#tabs [aria-current=page]').dataset.view`);
    };
    assert.equal(await load('#/today', true), 'queue', 'first load at the old start page');
    assert.equal(await load('', true), 'queue', 'first load');
    assert.equal(await load('#/today?open=1', true), 'today', 'Today shortcut');
    await laptop.go('#/today');
    await laptop.evaluate(`window.old = true`);
    await laptop.call('Page.reload', {});
    await laptop.wait(`!window.old && document.querySelector('#tabs [aria-current=page]')`, 'reload');
    assert.equal(await laptop.evaluate(`document.querySelector('#tabs [aria-current=page]').dataset.view`), 'today', 'reload');
  });

  await step('accessibility basics: every checkbox and button has a name; tabs mark the current view', async () => {
    await laptop.go('#/queue');
    assert.equal(await laptop.evaluate(`document.querySelector('.top h1 a')?.getAttribute('href')`), './');
    const unnamed = await laptop.evaluate(`[...document.querySelectorAll('button')].filter((b) => b.offsetParent && !(b.ariaLabel || b.textContent.trim() || b.title)).length`);
    assert.equal(unnamed, 0);
    assert.equal(await laptop.evaluate(`document.querySelector('#tabs [aria-current=page]').dataset.view`), 'queue');
    assert.equal(await laptop.evaluate(`[...document.querySelectorAll('#tabs a')].map((a) => a.dataset.view).join()`), 'queue,today,inbox,agents');
  });
} finally {
  console.log(results.join('\n'));
  await laptop?.close().catch(() => {});
  await phone?.close().catch(() => {});
  socket.close();
}

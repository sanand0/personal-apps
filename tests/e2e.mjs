// End-to-end checks in a real browser over raw CDP (localhost:9222). No dependencies.
// Usage: node tests/e2e.mjs [base URL]   e.g. https://plutonium.tail87dc61.ts.net:8443 or http://127.0.0.1:8799
// Each "device" is an isolated browser context (separate IndexedDB / service worker / storage).
import { parseConversation } from '../app/parse.js';

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8799').replace(/\/$/, '');
const ONLY = process.env.ONLY?.split(',');
const { webSocketDebuggerUrl } = await (await fetch(process.env.CDP_URL || 'http://localhost:9222/json/version')).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let nextId = 0;
const pending = new Map();
const listeners = new Set();
ws.addEventListener('message', ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) {
    const [resolve, reject] = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`)) : resolve(msg.result);
  } else for (const fn of listeners) fn(msg);
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, [resolve, reject]);
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`); };

async function device(name) {
  const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const d = {
    name, browserContextId, targetId, sessionId,
    send: (m, p) => send(m, p, sessionId),
    async swipe(x, y, dx, dy, { end = 'touchEnd', settle = 450 } = {}) {
      const touch = (type, touchPoints = []) => d.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', [{ x, y }]);
      for (let step = 1; step <= 8; step++) {
        await touch('touchMove', [{ x: x + dx * step / 8, y: y + dy * step / 8 }]);
      }
      await sleep(120); // finish the deliberate gesture without fling momentum
      await touch(end);
      if (settle) await sleep(settle);
    },
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    },
    async go(url) {
      await send('Page.navigate', { url }, sessionId);
      return d.ready();
    },
    async reload() {
      await send('Page.reload', { ignoreCache: false }, sessionId);
      return d.ready();
    },
    async ready() {
      for (let i = 0; i < 200; i++) {
        await sleep(100);
        const ok = await d.eval('!!window.acv && acv.S.entries.length > 0').catch(() => false);
        if (!ok) continue;
        // A new browser is asked for its name; that dialog would swallow every click and touch.
        for (let k = 0; k < 10 && !await d.eval(`(() => { const b = document.querySelector('#device-name-dialog[open] [data-later]'); b?.click(); return !!b; })()`); k++) await sleep(100);
        return true;
      }
      throw new Error(`${name}: app did not become ready`);
    },
    async open(id) {
      return d.eval(`(async () => {
        delete document.body.dataset.switchMs;
        location.hash = '#/c/${id}';
        for (let i = 0; i < 600; i++) {
          await new Promise(r => setTimeout(r, 5));
          if (acv.S.cur?.id === '${id}' && document.body.dataset.switchMs) return +document.body.dataset.switchMs;
        }
        return -1;
      })()`);
    },
    close: () => send('Target.disposeBrowserContext', { browserContextId }),
  };
  await d.send('Page.enable');
  await d.send('Runtime.enable');
  await d.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true });
  return d;
}
const run = (name) => !ONLY || ONLY.includes(name);

console.log("connected; creating device A");
const A = await device("A");
console.log("device A ready");
try {
  await A.go(`${BASE}/chats/`);
  const info = await A.eval(`({ n: acv.S.entries.length, hosts: acv.S.meta.hosts })`);
  check('index loads', info.n > 1000, `${info.n} chats; hosts ${JSON.stringify((info.hosts ?? []).map((h) => [h.name, h.ok]))}`);
  // Pick test conversations from the real index.
  const ids = await A.eval(`(() => {
    const e = acv.S.entries;
    const by = (f) => [...e].sort(f);
    return {
      biggest: by((a, b) => b.size - a.size)[0].id,
      most: by((a, b) => b.n - a.n)[0].id,
      heavy: by((a, b) => b.size - a.size).find(x => x.n >= 40).id,
      recent: by((a, b) => (b.updated || b.mtime) - (a.updated || a.mtime)).slice(0, 6).map(x => x.id),
    };
  })()`);

  if (run('sw')) {
    await A.eval(`navigator.serviceWorker.ready.then(() => true)`); // installed + activated before reloading
    await A.reload();
    const sw = await A.eval(`(async () => { await navigator.serviceWorker.ready; return { controlled: !!navigator.serviceWorker.controller, caches: await caches.keys() }; })()`);
    check('service worker controls the app', sw.controlled, sw.caches.join(','));
  }

  if (run('search')) {
    const t = await A.eval(`(async () => {
      const { prepare, search } = await import('/chats/fuzzy.js');
      const titles = acv.S.entries.map(e => e.title || e.file);
      const list = Array.from({ length: 10000 }, (_, i) => titles[i % titles.length] + (i >= titles.length ? ' ' + i : ''));
      const items = prepare(list);
      return ['coD WRi mt', 'meeting prep', 'tds', 'transcript 2026 nov', 'promtp enginering'].map(q => {
        const t = performance.now(); const n = search(q, items).length; return [q, n, +(performance.now() - t).toFixed(1)];
      });
    })()`);
    const worst = Math.max(...t.map((x) => x[2]));
    check('fuzzy search 10k titles < 50 ms', worst < 50, JSON.stringify(t));
    // Typed words filter titles; the chosen sort (default Updated) orders them.
    const lib = await A.eval(`(async () => {
      const q = document.querySelector('#q'), sort = document.querySelector('#sort');
      const rows = () => [...document.querySelectorAll('#results .row')].map(r => acv.S.byId.get(r.dataset.id));
      const t = performance.now();
      sort.value = 'updated'; q.value = 'tds'; q.dispatchEvent(new Event('input'));
      const ms = performance.now() - t;
      const upd = rows();
      sort.value = 'relevance'; sort.dispatchEvent(new Event('change'));
      const rel = rows();
      sort.value = 'updated'; q.value = ''; q.dispatchEvent(new Event('input'));
      const at = (e) => e.updated || e.mtime;
      return { n: upd.length, ms: +ms.toFixed(1), allMatch: upd.every(e => (e.title || e.file).toLowerCase().includes('tds')),
        sorted: upd.every((e, i) => !i || at(upd[i - 1]) >= at(e)), relDiffers: rel.length > 0 && rel[0].id !== upd[0].id };
    })()`);
    check('typed words filter, chosen sort orders (Updated)', lib.allMatch && lib.sorted && lib.n > 0,
      `${lib.n} titles contain "tds", newest first, ${lib.ms} ms; Relevance reorders: ${lib.relDiffers}`);
  }

  if (run('switch')) {
    const cold = await A.open(ids.biggest);
    check('cold open of largest chat (fetch + worker parse)', cold > 0, `${cold} ms`);
    const order = [ids.heavy, ids.most, ...ids.recent.slice(0, 3)];
    for (const id of order) await A.open(id);
    const warm = [];
    for (const id of [ids.heavy, ids.most, ...ids.recent.slice(0, 2)]) warm.push(await A.open(id));
    check('cached switch (in-memory DOM) < 100 ms', Math.max(...warm) < 100, warm.join(', ') + ' ms');
    for (const id of ids.recent) await A.open(id); // push big ones out of the DOM cache
    const idb = [await A.open(ids.heavy), await A.open(ids.biggest)];
    check('cached switch (IndexedDB) heavy chats', idb.every((x) => x > 0), `${idb.join(', ')} ms (${ids.heavy.slice(0, 8)}, largest)`);
    await A.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    for (const id of ids.recent) await A.open(id);
    const slow = [await A.open(ids.recent[0]), await A.open(ids.heavy), await A.open(ids.recent[1])];
    await A.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    check('switch at 4x CPU throttle (phone-like)', slow.every((x) => x > 0), `${slow.join(', ')} ms (recent, heavy-from-IDB, recent)`);
  }

  if (run('scroll')) {
    for (const id of [ids.most, ids.heavy]) {
      await A.open(id);
      const r = await A.eval(`(async () => {
        window.scrollTo(0, 0);
        await new Promise(r => setTimeout(r, 200));
        const total = document.documentElement.scrollHeight - innerHeight;
        const frames = []; let last = performance.now(); const start = last;
        await new Promise(done => {
          const step = (t) => {
            frames.push(t - last); last = t;
            const p = Math.min(1, (t - start) / 1500);
            window.scrollTo(0, total * p);
            p < 1 ? requestAnimationFrame(step) : done();
          };
          requestAnimationFrame(step);
        });
        frames.shift();
        frames.sort((a, b) => a - b);
        return { msgs: acv.S.cur.model.msgs.length, px: Math.round(document.documentElement.scrollHeight), frames: frames.length,
          p50: +frames[Math.floor(frames.length * .5)].toFixed(1), p95: +frames[Math.floor(frames.length * .95)].toFixed(1),
          long: frames.filter(f => f > 50).length };
      })()`);
      check(`scroll top→bottom in 1.5 s (${r.msgs} msgs, ${r.px}px)`, r.p95 < 34, `p50 ${r.p50} ms, p95 ${r.p95} ms, ${r.long} frames > 50 ms`);
    }
  }

  if (run('position')) {
    await A.open(ids.heavy);
    // Scroll to the middle of an expanded response, let the position save, then reload.
    const before = await A.eval(`(async () => {
      const v = acv.S.cur;
      const mid = v.model.msgs.findIndex((m, i) => i > v.model.msgs.length / 2 && m.role !== 'user' && m.nBlocks > 6);
      acv.restoreAnchor(v, { m: mid, b: 4, f: 0.3, s: '' });
      await new Promise(r => setTimeout(r, 900));
      return acv.currentAnchor(v);
    })()`);
    await A.eval(`acv.flushStates()`);
    await A.reload();
    await A.open(ids.heavy);
    await sleep(300);
    const after = await A.eval(`acv.currentAnchor(acv.S.cur)`);
    check('resume same paragraph after reload', before.m === after.m && before.b === after.b, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    await A.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(800); // the app re-anchors on resize by itself
    const wide = await A.eval(`acv.currentAnchor(acv.S.cur)`);
    check('same paragraph after resize to desktop', wide.m === before.m && wide.b === before.b, JSON.stringify(wide));
    await A.eval(`(() => { const a = acv.currentAnchor(acv.S.cur); acv.prefs.font = 24; acv.applyPrefs(); acv.restoreAnchor(acv.S.cur, a); })()`);
    await sleep(300);
    const big = await A.eval(`acv.currentAnchor(acv.S.cur)`);
    check('same paragraph after font size change', big.m === before.m && big.b === before.b, JSON.stringify(big));
    await A.eval(`(() => { acv.prefs.font = 18; acv.applyPrefs(); })()`);
    await A.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true });
  }

  // These actions write read status, so exercise them only against a local test server.
  if (run('mobile-ui') && ['127.0.0.1', 'localhost'].includes(new URL(BASE).hostname)) {
    await A.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    await A.open(ids.heavy);
    // Model mobile browser chrome collapsing and expanding during successive opposite swipes.
    const setHeight = (height) => A.send('Emulation.setDeviceMetricsOverride',
      { width: 412, height, deviceScaleFactor: 2.6, mobile: true });
    await A.eval('window.scrollTo(0, 1500)');
    await sleep(850); // let the reader save its position before swiping
    for (const [dy, height] of [[-220, 980], [220, 915]]) {
      const before = await A.eval('scrollY');
      await A.swipe(200, 400, 0, dy, { settle: 0 });
      const after = await A.eval('scrollY');
      await setHeight(height);
      await sleep(800);
      const resized = await A.eval('scrollY');
      check(`reader reverses scroll and holds position after height change to ${height}`,
        Math.abs((after - before) + dy) < 35 && Math.abs(resized - after) < 12,
        `${before} → ${after} → ${resized}`);
    }

    await A.eval("location.hash = '#/'");
    await sleep(1400);
    const first = await A.eval(`(() => {
      const row = document.querySelector('#results .row');
      const r = row.getBoundingClientRect();
      return { id: row.dataset.id, y: r.top + r.height / 2 };
    })()`);
    const unread = () => A.eval(`acv.unreadOf(acv.S.byId.get(${JSON.stringify(first.id)})) > 0`);
    await A.swipe(210, first.y, -135, 3);
    check('left swipe marks unread and stays in the library', await unread() && await A.eval("acv.S.route === 'library'"));
    await A.swipe(190, first.y, 45, 2);
    check('short horizontal swipe preserves unread state and does not open the chat', await unread() && await A.eval("acv.S.route === 'library'"));
    await A.swipe(190, first.y, 150, 2, { end: 'touchCancel' });
    check('cancelled swipe preserves unread state', await unread());
    await A.swipe(190, first.y, 150, 2);
    check('right swipe marks read and stays in the library', !await unread() && await A.eval("acv.S.route === 'library'"));
    await A.swipe(195, first.y, -38, -180);
    check('vertical touch scrolls the library without marking the chat', !await unread() &&
      await A.eval("acv.S.route === 'library' && document.querySelector('#library').scrollTop > 90"));

    await A.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await A.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const click = async (selector, label) => {
      const at = await A.eval(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
          el => !${JSON.stringify(label ?? '')} || el.textContent.trim() === ${JSON.stringify(label ?? '')});
        if (!el) return null;
        // Row actions only appear while pointing at the row: aim at the row first, like a real mouse.
        const box = el.getClientRects().length ? el : el.closest('li') ?? el;
        box.scrollIntoView({ block: 'center' });
        const r = box.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!at) return false;
      await A.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
      await sleep(50);
      const { x, y } = await A.eval(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
          el => !${JSON.stringify(label ?? '')} || el.textContent.trim() === ${JSON.stringify(label ?? '')});
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      await A.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await sleep(50);
      const hit = await A.eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.contains(document.elementFromPoint(${x}, ${y})))`);
      if (!hit) return false;
      await A.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await A.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return true;
    };
    await click('#results .chat-menu');
    await sleep(250);
    const labels = await A.eval("[...document.querySelectorAll('#sheet[open] #sheet-actions > *')].map(el => el.textContent.trim())");
    check('mouse opens actions for the row', ['Mark unread', 'Copy link', 'Listen'].every(l => labels.includes(l)) &&
      labels.some((l) => /^(Star \(keeps it offline\)|Unstar)$/.test(l)), labels.join(', '));
    const marked = await click('#sheet-actions button', 'Mark unread');
    await sleep(150);
    const focus = await A.eval("({ route: acv.S.route, active: document.activeElement.className, id: document.activeElement.dataset.id, open: document.querySelector('#sheet').open })");
    const isUnread = await unread();
    check('mouse marks chat unread and restores focus to the row menu', marked && isUnread &&
      focus.route === 'library' && focus.active.includes('chat-menu') && focus.id === first.id,
      JSON.stringify({ marked, isUnread, route: focus.route, active: focus.active, open: focus.open, sameRow: focus.id === first.id }));
    await click('#results .chat-menu');
    await sleep(250);
    const cleared = await click('#sheet-actions button', 'Mark read');
    await sleep(150);
    check('mouse marks the chat read again', cleared && !await unread() && await A.eval("acv.S.route === 'library'"));

    // Desktop row: star and menu appear only while pointing at the row, so the title gets the width.
    await A.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 450 });
    await A.eval('document.activeElement.blur()');
    await sleep(100);
    const hover = await A.eval(`(() => {
      const li = document.querySelector('#results li'); const r = li.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, before: getComputedStyle(li.querySelector('.acts .chat-menu')).opacity,
        star: li.querySelector('.acts .star').getBoundingClientRect().x,
        title: li.querySelector('.t').getBoundingClientRect().width, row: r.width };
    })()`);
    await A.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y });
    await sleep(250);
    const shown = await A.eval(`(() => { const li = document.querySelector('#results li');
      return { menu: getComputedStyle(li.querySelector('.acts .chat-menu')).opacity, star: li.querySelector('.acts .star').getBoundingClientRect().x }; })()`);
    const hoverCapable = await A.eval("matchMedia('(hover: hover) and (pointer: fine)').matches");
    check(hoverCapable ? 'desktop row actions appear on hover; title uses most of the row' :
      'row actions stay visible without a fine hover pointer',
      hover.before === (hoverCapable ? '0' : '1') && shown.menu === '1' && hover.title > hover.row * 0.75,
      `opacity ${hover.before} → ${shown.menu}; title ${Math.round(hover.title)} of ${Math.round(hover.row)} px`);
    check('the star stays put when the menu appears', hover.star === shown.star, `star x ${hover.star} → ${shown.star}`);

    // Shift+K / Shift+J step to the next / previous chat in the list.
    const listed = await A.eval(`[...document.querySelectorAll('#results .row')].slice(0, 3).map((a) => a.dataset.id)`);
    await A.eval(`location.hash = '#/c/${listed[1]}'`);
    await sleep(600);
    const keyTo = async (/** @type {string} */ k) => {
      await A.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`);
      await sleep(400);
      return listed.indexOf(decodeURIComponent(await A.eval(`location.hash.slice(4)`)));
    };
    const stepped = [await keyTo('K'), await keyTo('J'), await keyTo('J')];
    check('Shift+K / Shift+J open the next / previous chat in the list', stepped.join() === '2,1,0', `positions ${stepped}`);

    // Chat menus are grouped, and bookmarks are gone.
    await A.eval(`location.hash = '#/c/${ids.recent[0]}'`);
    await sleep(600);
    await A.eval(`document.querySelector('.conv:not([hidden]) .msg [data-act="menu"]').click()`);
    await sleep(200);
    const sheet = await A.eval(`({ groups: [...document.querySelectorAll('#sheet-actions h3')].map(h => h.textContent),
      text: document.querySelector('#sheet-actions').textContent })`);
    await A.eval(`document.querySelector('#sheet').close()`);
    check('message menu is grouped, without bookmarks', sheet.groups.join() === 'Listen,Copy' && !/bookmark/i.test(sheet.text), JSON.stringify(sheet));

    // Filter chips all carry counts; Unread offers "Mark all read" with Undo.
    const three = ids.recent.slice(0, 3);
    await A.eval(`(() => { for (const id of ${JSON.stringify(three)}) acv.setField(id, 'read', { u: 0, m: 1 }); location.hash = '#/?f=unread'; })()`);
    await sleep(500);
    const counts = await A.eval(`[...document.querySelectorAll('#filters button')].map(b => b.querySelector('.count').textContent)`);
    check('every filter chip shows a count', counts.every((c) => /^[\d,]+$/.test(c)), counts.join(' '));
    const unreadIds = () => A.eval(`acv.S.entries.filter(e => acv.unreadOf(e) > 0).map(e => e.id)`);
    const before = await unreadIds();
    await click('#mark-all-read');
    await sleep(200);
    const after = await unreadIds();
    await click('#toast button', 'Undo');
    await sleep(200);
    const undone = await unreadIds();
    check('Unread: mark all read, then Undo restores them', before.length >= 3 && after.length === 0 && undone.length === before.length,
      `${before.length} → ${after.length} → ${undone.length}`);
    await A.eval(`(() => { for (const id of acv.S.entries.filter(e => acv.unreadOf(e) > 0).map(e => e.id)) acv.setField(id, 'read', { u: acv.S.byId.get(id).n - 1 }); })()`);

    // Starred: drag the row itself (no handle) with a mouse; a drop doesn't open the chat.
    await A.eval(`(() => { ${JSON.stringify(three)}.forEach((id, i) => acv.setField(id, 'star', 1e12 - i)); location.hash = '#/?f=starred'; })()`);
    await sleep(500);
    const starOrder = () => A.eval(`[...document.querySelectorAll('#results .row')].map(r => r.dataset.id)`);
    const order0 = await starOrder();
    const pts = await A.eval(`[...document.querySelectorAll('#results .row')].map(r => { const b = r.getBoundingClientRect(); return { x: b.x + 60, y: b.y + b.height / 2 }; })`);
    await A.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pts[0], button: 'left', clickCount: 1 });
    for (let k = 1; k <= 10; k++) await A.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[0].x, y: pts[0].y + (pts[2].y - pts[0].y + 10) * k / 10, button: 'left', buttons: 1 });
    await A.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pts[0].x, y: pts[2].y + 10, button: 'left', clickCount: 1 });
    await sleep(400);
    const order1 = await starOrder();
    check('Starred: mouse drags a row to reorder, drop stays in the library', order1[2] === order0[0] && await A.eval("acv.S.route === 'library'"),
      `${order0.slice(0, 3).map((x) => x.slice(0, 6))} → ${order1.slice(0, 3).map((x) => x.slice(0, 6))}`);

    // Touch: press and hold, then drag. A quick vertical move scrolls instead.
    await A.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true });
    await A.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    await sleep(300);
    const tp = await A.eval(`[...document.querySelectorAll('#results .row')].map(r => { const b = r.getBoundingClientRect(); return { x: b.x + 60, y: b.y + b.height / 2 }; })`);
    const touch = (type, touchPoints = []) => A.send('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', [tp[2]]);
    await sleep(500);
    for (let k = 1; k <= 10; k++) await touch('touchMove', [{ x: tp[2].x, y: tp[2].y + (tp[0].y - tp[2].y - 10) * k / 10 }]);
    await touch('touchEnd');
    await sleep(400);
    const order2 = await starOrder();
    check('Starred: touch press-and-hold drags a row', order2[0] === order1[2] && await A.eval("acv.S.route === 'library'"),
      `${order1.slice(0, 3).map((x) => x.slice(0, 6))} → ${order2.slice(0, 3).map((x) => x.slice(0, 6))}`);
    // Starred sorts like All does, plus "Your order" (its default); each view keeps its own sort.
    const sorts = await A.eval(`(async () => {
      const el = document.querySelector('#sort'), q = document.querySelector('#q'), own = el.querySelector('[value=manual]');
      const ids = () => [...document.querySelectorAll('#results .row')].map(r => r.dataset.id);
      const pick = (v) => { el.value = v; el.dispatchEvent(new Event('change')); return ids(); };
      const chip = (f) => { document.querySelector('#filters [data-f=' + f + ']').click(); return el.value; };
      const drag = () => document.querySelector('#results').classList.contains('manual');
      const type = (v) => { q.value = v; q.dispatchEvent(new Event('input')); };
      const starred = ids().map(id => acv.S.byId.get(id)), at = (e) => e.updated || e.mtime, by = (f) => [...starred].sort(f).map(e => e.id).join();
      const out = { start: el.value === 'manual' && !el.disabled && drag(), order: ids().join() };
      out.updated = pick('updated').join() === by((a, b) => at(b) - at(a)) && !drag();
      out.size = pick('size').join() === by((a, b) => b.size - a.size);
      out.url = location.hash;
      out.all = chip('all') === 'updated' && own.hidden; pick('name');
      out.kept = chip('starred') === 'size' && !own.hidden && chip('all') === 'name' && location.hash === '#/?sort=name';
      location.hash = '#/?sort=manual'; await new Promise(r => setTimeout(r, 200));
      out.badUrl = el.value === 'updated';
      location.hash = '#/?f=starred'; await new Promise(r => setTimeout(r, 200));
      out.back = el.value === 'manual' && ids().join() === out.order;
      type('e'); const sub = ids(); out.search = !drag() && sub.length > 0 && sub.join() === out.order.split(',').filter(id => sub.includes(id)).join();
      pick('relevance'); out.relevance = el.value === 'relevance' && ids().length >= sub.length; pick('manual'); type('');
      out.dragAgain = drag();
      return out;
    })()`);
    check('Starred: any sort or Your order, remembered apart from All', sorts.url === '#/?sort=size&f=starred' && Object.values(sorts).every(Boolean), JSON.stringify(sorts));
    await A.eval(`(() => { for (const id of ${JSON.stringify(three)}) acv.setField(id, 'star', false); })()`);
    await A.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await A.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true });
  }

  if (run('offline')) {
    await A.open(ids.heavy);
    await sleep(500);
    await A.send('Network.enable');
    await A.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    // Also take the service worker's network away, so only caches can answer.
    await A.eval(`(async () => { await navigator.serviceWorker.ready; })()`);
    await A.send('Page.navigate', { url: `${BASE}/chats/#/c/${ids.heavy}` });
    await sleep(2500);
    const off = await A.eval(`({ ready: !!window.acv, cur: window.acv?.S.cur?.id, msgs: document.querySelectorAll('.conv:not([hidden]) .msg').length,
      fresh: document.querySelector('#freshness')?.textContent, online: navigator.onLine })`).catch((e) => ({ error: String(e) }));
    check('offline: app + cached chat open', off.cur === ids.heavy && off.msgs > 0, JSON.stringify(off));
    await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await A.reload();
  }

  if (run('listen')) {
    const id = '00000000-0000-4000-8000-000000058219';
    const md = [
      '# Listen fixture', '## User', 'Hello.', 'Please do not skip the `--short` flag.', 'Please do not skip the `--short` flag.',
      'Keep the original configuration. '.repeat(180), 'Thanks in advance.',
      '## Assistant', 'Already read interim reply.',
      '## Assistant', 'Interim before a tool.',
      '<details>\n<summary>Called tool: fixture</summary>\n\nPRIVATE TOOL BODY\n\n</details>',
      '<details>\n<summary>Thinking</summary>\n\nPRIVATE THINKING\n\n</details>',
      '<card gap={2}><row align="start"><MysteryWidget title="Finding">The limit is 15–20%.</MysteryWidget></row></card>',
      '| Metric | Value |\n|---|---|\n| Actual entries | 3,580 |\n| Budget | 706 |',
      '`git status --short | rg "app/" >> ~/log.txt`',
      '```markdown\nDear team,\n\nPlease reply only if you disagree.\n\nThanks,\nSam\n```',
      '```json\n{"cost":1.00,"items":[false,"<img src=x onerror=globalThis.listenXss=1>"]}\n```',
      '```xml\n<row><entry>Page 1, Panel 6</entry><entry>Quid? = What?</entry></row>\n```',
      '<script src="/chats/boot.js" onload="globalThis.listenXss=1"></script>',
      '<img src=x onerror="globalThis.listenXss=1">',
      '[unsafe](javascript:alert(1)) and [primary source](https://example.test/a/long/route).',
      '## User', 'Second prompt.',
      '## Assistant', 'Final reply after the second prompt.',
    ].join('\n\n');
    const model = { ...parseConversation(md, 'chatgpt'), id };
    const raw = { id, md: model.msgs.map((m) => m.md) };
    for (const msg of model.msgs) { delete msg.md; delete msg.details; }
    const cached = await A.eval(`(async () => {
      const db = await import('/chats/db.js');
      await db.put('convs', ${JSON.stringify(model)});
      await db.put('raw', ${JSON.stringify(raw)});
      await db.put('index', { id: '${id}', source: 'chatgpt', title: 'Listen fixture', n: ${model.msgs.length}, mtime: Date.now() });
      await db.put('state', { id: '${id}', dirty: [], f: { read: { v: { u: 1 }, t: Date.now() } } });
      await navigator.serviceWorker.ready;
      const shell = await caches.open((await caches.keys()).find(key => key.startsWith('acv-shell-')));
      return !!await shell.match('/chats/speech.js') && !!await shell.match('/chats/speech-data.js');
    })()`);
    check('speech modules precached by the service worker', cached);

    let caseNumber = 0;
    async function listen(hash) {
      const path = `/chats/listen.html?case=${++caseNumber}`;
      await A.send('Page.navigate', { url: `${BASE}${path}#${hash}` });
      for (let i = 0; i < 100; i++) {
        const output = await A.eval(`(() => {
          const area = document.querySelector('#article');
          if (location.search !== '?case=${caseNumber}' || !area?.querySelector('.meta')) return null;
          return { text: area.innerText, meta: area.querySelector('.meta').textContent,
            prompts: area.querySelectorAll('blockquote').length, back: document.querySelector('#back').hash,
            tables: area.querySelectorAll('table').length, details: area.querySelectorAll('details').length,
            unsafe: !!area.querySelector('img, script, iframe, [onerror], [onload], a[href^="javascript:"]') || !!globalThis.listenXss,
            links: [...area.querySelectorAll('a')].map(a => a.textContent),
            overflow: document.documentElement.scrollWidth > innerWidth };
        })()`).catch(() => null);
        if (output) return output;
        await sleep(50);
      }
      throw new Error('Listen view did not render');
    }
    const one = await listen(`c=${id}&s=one&m=2&p=1`);
    const noPrompt = await listen(`c=${id}&s=one&m=2&p=0`);
    check('Listen one response includes and shortens its prompt', one.prompts === 1 && !one.text.includes('Thanks in advance') &&
      one.text.match(/Please do not skip/g)?.length === 1 && !one.text.includes('Second prompt') &&
      !one.text.includes('Already read interim') && one.back === `#/c/${id}`);
    check('Listen prompts off also reduces estimated time', noPrompt.prompts === 0 && /about 1 min/.test(noPrompt.meta) && one.meta !== noPrompt.meta);
    check('Listen visible transformations preserve numbers, commands, draft, and XML', ['15 to 20 percent', 'Actual entries: 3,580',
      'Budget: 706', 'double hyphen short, pipe', 'Please reply only if you disagree', 'cost: 1.00', 'Item 1: false',
      'Page 1, Panel 6', 'Quid means What?'].every((s) => one.text.includes(s)) && !one.tables && !one.overflow);
    check('Listen removes tool DOM and keeps untrusted content inert', !one.details && !one.unsafe &&
      !/PRIVATE TOOL BODY|PRIVATE THINKING|example\.test/.test(one.text) && one.links.includes('primary source') &&
      one.text.includes('<img src=x onerror=globalThis.listenXss=1>'));
    const from = await listen(`c=${id}&s=from&m=2&p=1&r=1`);
    check('Listen from here and Results only keep final replies', from.prompts === 1 && from.text.includes('Final reply after the second prompt') &&
      from.text.includes('15 to 20 percent') && !/Interim before a tool|Already read interim/.test(from.text));
    const feed = await listen('feed=1&h=0&p=1');
    check('Listen unread feed includes the associated prompt and skips the read reply', feed.prompts === 2 &&
      feed.text.includes('Final reply after the second prompt') && !feed.text.includes('Already read interim') && feed.back.startsWith('#/feed'));
    try {
      await A.send('Network.enable');
      await A.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      const offline = await listen(`c=${id}&s=one&m=2&p=1`);
      check('Listen opens from the offline shell and cached conversation', offline.text === one.text);
    } finally {
      await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await A.go(`${BASE}/chats/`);
    }
  }

  if (run('sync')) {
    const B = await device('B');
    try {
      await B.go(`${BASE}/chats/`);
      const id = ids.recent[2];
      await A.open(id);
      await B.open(id);
      // B edits first (older), A edits later (newer). B syncs last: A's newer edit must still win.
      await B.eval(`acv.setField('${id}', 'highlights', [{ m: 0, t: Date.now(), q: 'from B' }])`);
      await sleep(30);
      await A.eval(`acv.setField('${id}', 'highlights', [{ m: 1, t: Date.now(), q: 'from A' }])`);
      await A.eval(`acv.syncNow()`);
      await B.eval(`acv.syncNow()`);
      await A.eval(`acv.syncNow()`);
      const a = await A.eval(`acv.field('${id}', 'highlights')?.[0]?.q`);
      const b = await B.eval(`acv.field('${id}', 'highlights')?.[0]?.q`);
      check('sync: last user edit wins on both devices', a === 'from A' && b === 'from A', `A=${a} B=${b}`);
      await A.eval(`acv.setField('${id}', 'highlights', [])`);
      await A.eval(`acv.syncNow()`);
    } finally { await B.close(); }
  }

  if (run('security')) {
    const r = await A.eval(`(async () => ({
      noJson: (await fetch('/chats/api/state', { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } })).status,
      badField: (await fetch('/chats/api/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'test-device', changes: [{ c: 'x'.repeat(10), f: 'evil', v: 1, t: 1 }] }) })).status,
      traversal: (await fetch('/chats/api/c/..%2f..%2fetc')).status,
      notApp: (await fetch('/acv.py')).status,
      mdType: (await fetch('/chats/api/c/' + acv.S.entries[0].id)).headers.get('content-type'),
      mdCsp: (await fetch('/chats/api/c/' + acv.S.entries[0].id)).headers.get('content-security-policy'),
    }))()`);
    check('write API rejects non-JSON', r.noJson === 415, String(r.noJson));
    check('write API rejects unknown fields', r.badField === 400, String(r.badField));
    check('no path traversal / non-allowlisted files', r.traversal === 400 && r.notApp === 404, `${r.traversal} ${r.notApp}`);
    check('conversations served as inert text', r.mdType.startsWith('text/plain') && r.mdCsp.includes('sandbox'), `${r.mdType}; ${r.mdCsp}`);
    // Cross-origin write from another origin (example.com page in a fresh context): CORS blocks it before the server.
    const C = await device('C');
    try {
      await Promise.race([C.send('Page.navigate', { url: 'https://example.com/' }), sleep(8000)]);
      await sleep(1500);
      const x = await C.eval(`fetch('${BASE}/chats/api/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"device":"evil-device","changes":[]}', signal: AbortSignal.timeout(5000) }).then(r => r.status, e => 'blocked: ' + e.message)`);
      check('cross-origin write blocked', String(x).startsWith('blocked') || x === 403, String(x));
    } finally { await C.close(); }
  }
  // Graphene failover, simulated without disconnecting: hide one mirrored file ("missing"), then the whole
  // mirror ("Graphene down"). Runs on Graphene only: ACV_MIRROR=~/.local/share/ai-chat-viewer/www
  if (run('failover') && process.env.ACV_MIRROR) {
    const { execSync } = await import('node:child_process');
    const { renameSync, existsSync } = await import('node:fs');
    const www = process.env.ACV_MIRROR;
    const sh = (cmd) => execSync(cmd, { stdio: 'pipe' }).toString();
    const health = async () => Object.fromEntries((await A.eval(`fetch('/chats/api/health').then(r => r.json())`)).hosts.map((h) => [h.name, h.ok]));
    const get = (id) => A.eval(`(async () => { const t = performance.now(); const r = await fetch('/chats/api/c/${id}', { cache: 'no-store' });
      await r.text(); return { status: r.status, host: r.headers.get('X-Chat-Host'), stale: r.headers.get('X-Chat-Stale'), ms: Math.round(performance.now() - t) }; })()`);
    sh('systemctl --user stop ai-chat-viewer-index.timer'); // keep the indexer from restoring the mirror mid-test
    try {
      check('graphene is primary', (await health()).graphene === true);
      const cands = await A.eval(`acv.S.entries.filter(e => e.host === 'graphene').sort((a, b) => b.mtime - a.mtime).slice(0, 12).map(e => e.id)`);
      const first = await get(cands[0]);
      check('content served from graphene', first.host === 'graphene', JSON.stringify(first));
      for (const id of cands) await A.open(id); // cache Graphene's copies on this device

      const missing = `${www}/c/${cands[1]}.md`;
      renameSync(missing, `${missing}.hidden`);
      const m = await get(cands[1]);
      renameSync(`${missing}.hidden`, missing);
      check('file missing on graphene → plutonium copy', m.status === 200 && m.host === 'plutonium', JSON.stringify(m));

      renameSync(www, `${www}.off`);
      const during = await get(cands[2]); // graphene still marked up: request fails over per-request
      let down = false;
      for (let i = 0; i < 45 && !down; i++) { await sleep(1000); down = (await health()).graphene === false; }
      check('graphene down detected by plutonium', down);
      const after = await get(cands[3]); // marked down: no graphene round trip at all
      check('fallback while graphene unreachable', during.host === 'plutonium' && after.host === 'plutonium', `first ${during.ms} ms, then ${after.ms} ms`);
      // Never replace a newer cached copy with Plutonium's older replica.
      const res = [];
      for (const id of cands) res.push(await A.eval(`(async () => { const before = acv.S.views.get('${id}')?.model.mtime ?? (await (await import('/chats/db.js')).get('convs', '${id}'))?.mtime;
        const r = await fetch('/chats/api/c/${id}', { cache: 'no-store' }); await r.text();
        const stale = r.headers.get('X-Chat-Stale') === '1';
        location.hash = '#/c/${id}'; await new Promise(r => setTimeout(r, 300));
        await acv.checkForUpdate('${id}', true);
        const m = acv.S.views.get('${id}').model;
        return { id: '${id}'.slice(0, 8), stale, kept: m.mtime === before, older: !!m.older, fresh: document.querySelector('#freshness').textContent };
      })()`));
      const stale = res.filter((r) => r.stale);
      check('older replica never replaces newer cached copy', res.every((r) => r.kept) && stale.every((r) => r.older),
        `${stale.length} of ${res.length} chats newer on graphene than plutonium; e.g. ${JSON.stringify(stale[0] ?? res[0])}`);
    } finally {
      if (existsSync(`${www}.off`)) renameSync(`${www}.off`, www);
      sh('systemctl --user start ai-chat-viewer-index.timer');
    }
    let up = false;
    for (let i = 0; i < 90 && !up; i++) { await sleep(1000); up = (await health()).graphene === true; }
    check('graphene back as primary after restore', up);
  }
} finally {
  await A.close();
  ws.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

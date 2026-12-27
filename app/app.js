// @ts-check
// Chats: main thread. Local-first: everything renders from IndexedDB, the network only refreshes.
import * as db from './db.js';
import { prepare, search, highlights, exact, exactHighlights } from './fuzzy.js';
import { renderMarkdown, escapeHtml, PARSER_VERSION, tagMarkdown, prepareFor } from './parse.js';
import { deviceName, deviceNameForSync, initializeDevice, openDeviceNameDialog } from '/shared/device.js';

/** @type {<T extends Element = HTMLElement>(s: string, el?: ParentNode) => T} */
// @ts-ignore
const $ = (s, el = document) => el.querySelector(s);
const $$ = (/** @type {string} */ s, /** @type {ParentNode} */ el = document) => /** @type {HTMLElement[]} */ ([...el.querySelectorAll(s)]);
const now = () => Date.now();
const DAY = 864e5;
const WPM = 230; // reading
const LISTEN_WPM = 170; // Edge Read Aloud at 1x is ~160-180 wpm
const MAX_VIEWS = 6; // rendered conversations kept alive for instant switching
const CONTENT_TTL = 7 * DAY;
const SOURCES = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', codex: 'Codex', 'claude-code': 'Claude Code' };
const BADGES = { chatgpt: 'G', claude: 'C', gemini: 'Ge', codex: 'Cx', 'claude-code': 'CC' };
const badge = (/** @type {string} */ s) => BADGES[s] ?? s[0]?.toUpperCase() ?? '?';
const PAGE = 150;

// The theme is shared with Swipe (/shared/theme.js); it is here only so the settings form can show and set it.
const prefs = { font: 18, leading: 1.62, measure: 68, clamp: 5, mode: 'read', listenPrompts: true,
  ...JSON.parse(localStorage.getItem('acv-prefs') || '{}'), theme: window.theme.get() };

// ------------------------------------------------------------------ state
const S = {
  /** @type {any[]} */ entries: [],
  /** @type {Map<string, any>} */ byId: new Map(),
  /** @type {ReturnType<typeof prepare>} */ prepared: [],
  /** @type {number[]} */ tiebreak: [],
  /** @type {any} */ meta: {},
  /** @type {Map<string, {id: string, f: Record<string, {v: any, t: number}>, dirty: string[]}>} */ states: new Map(),
  /** @type {Map<string, View>} */ views: new Map(),
  /** @type {View | null} */ cur: null,
  /** @type {Map<string, {mtime: number, accessed: number}>} */ cached: new Map(),
  device: localStorage.getItem('acv-device') || '',
  syncCursor: 0,
  lastSync: 0,
  syncFails: 0,
  lastQuery: { q: '', hits: /** @type {number[] | null} */ (null) },
  shown: PAGE,
  filter: 'all',
  sorts: { starred: 'manual', rest: 'updated' }, // Starred keeps its own sort, so switching views doesn't lose either
  route: '',
  /** @type {string[]} */ recent: [],
  /** @type {string[]} */ list: [], // library order (filter + search + sort), for stepping between chats
  listAt: 0, // where the open chat last sat in it, in case a filter (e.g. Unread) has since dropped it
};
if (!S.device) localStorage.setItem('acv-device', (S.device = crypto.randomUUID()));

/**
 * @typedef {{id: string, el: HTMLElement, model: any, userIdx: number[], after: number[], back: any[], upto: number}} View
 */

// ------------------------------------------------------------------ formatting
const fmt = (/** @type {number} */ n) => n.toLocaleString('en-US');
const minutes = (/** @type {number} */ words, wpm = WPM) => {
  const m = words / wpm;
  return m < 1 ? '<1 min' : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`;
};
const rel = (/** @type {number} */ t) => {
  if (!t) return '';
  const s = (now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: s > 300 * 86400 ? 'numeric' : undefined });
};
const bytes = (/** @type {number} */ b) => b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const srcName = (/** @type {string} */ s) => SOURCES[s] ?? s;
const icon = (/** @type {string} */ name) => `<svg class="i"><use href="icons.svg#${name}"/></svg>`;
const updatedAt = (/** @type {any} */ e) => e.updated || e.mtime;

/** A short status message, optionally with one action (e.g. Undo), which keeps it up longer. */
function toast(/** @type {string} */ msg, ms = 1800, /** @type {[string, () => any]=} */ action) {
  const t = $('#toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action[0];
    b.addEventListener('click', () => { t.hidden = true; action[1](); }, { once: true });
    t.append(b);
    ms = Math.max(ms, 6000);
  }
  t.hidden = false;
  clearTimeout(Number(t.dataset.timer));
  t.dataset.timer = String(setTimeout(() => (t.hidden = true), ms));
}

// ------------------------------------------------------------------ reading state (synced)
const SYNCED = new Set(['pos', 'read', 'expand', 'details', 'highlights', 'opened', 'mode', 'star']);

function stateOf(/** @type {string} */ id) {
  let rec = S.states.get(id);
  if (!rec) S.states.set(id, (rec = { id, f: {}, dirty: [] }));
  return rec;
}
const field = (/** @type {string} */ id, /** @type {string} */ name) => S.states.get(id)?.f[name]?.v;

const pendingSave = new Set();
let saveTimer = 0, syncTimer = 0;
/**
 * Record a user edit. `auto` values (t = 0) are local defaults that any real edit, on any device, overrides.
 */
function setField(/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ v, auto = false) {
  const rec = stateOf(id);
  rec.f[name] = { v, t: auto ? 0 : now() };
  if (!auto && SYNCED.has(name) && !rec.dirty.includes(name)) rec.dirty.push(name);
  pendingSave.add(id);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushStates, 400);
  if (!auto) { clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, 2000); }
}
async function flushStates() {
  const recs = [...pendingSave].map((id) => S.states.get(id));
  pendingSave.clear();
  if (recs.length) await db.putMany('state', recs);
}

/** Unread messages: everything after the furthest message seen. No read state = all read (pre-install history). */
function unreadOf(/** @type {any} */ e) {
  const r = field(e.id, 'read');
  if (!r) return 0;
  const n = Math.max(0, e.n - 1 - (r.u ?? -1));
  return r.m ? Math.max(1, n) : n;
}
/** Starred chats sync across devices and stay offline on each one (never evicted, always prefetched). */
const isStarred = (/** @type {string} */ id) => !!field(id, 'star');
/** The star value is also the chat's place in the Starred list (higher = nearer the top); a legacy `true` ranks by when it was set. */
function starKey(/** @type {string} */ id) {
  const s = S.states.get(id)?.f.star;
  return !s?.v ? 0 : typeof s.v === 'number' ? s.v : s.t || 1;
}
const byStarKey = (/** @type {any} */ a, /** @type {any} */ b) => starKey(b.id) - starKey(a.id);

// ------------------------------------------------------------------ sync
async function syncNow() {
  if (S.syncFails < 0 || !navigator.onLine) return;
  clearTimeout(syncTimer);
  try {
    const changes = [];
    const sent = [];
    for (const rec of S.states.values()) {
      if (!rec.dirty.length) continue;
      for (const f of rec.dirty) if (rec.f[f]) changes.push({ c: rec.id, f, v: rec.f[f].v, t: rec.f[f].t });
      sent.push([rec, [...rec.dirty], rec.dirty.map((f) => rec.f[f]?.t)]);
    }
    if (changes.length) {
      const device = await deviceNameForSync();
      const res = await fetch('/chats/api/state', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: S.device, changes, ...device }) });
      if (!res.ok) throw new Error(`push ${res.status}`);
      for (const [rec, fields, ts] of sent) {
        // Keep fields edited again while the request was in flight.
        rec.dirty = rec.dirty.filter((f) => { const k = fields.indexOf(f); return k < 0 || rec.f[f]?.t !== ts[k]; });
        pendingSave.add(rec.id);
      }
    }
    for (let more = true; more; ) {
      const res = await fetch(`/chats/api/state?since=${S.syncCursor}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`pull ${res.status}`);
      const data = await res.json();
      const touched = new Set();
      for (const row of data.rows) {
        const rec = stateOf(row.c);
        const mine = rec.f[row.f];
        if (mine && (mine.t > row.t || (mine.t === row.t && row.d <= S.device))) continue;
        rec.f[row.f] = { v: row.v, t: row.t };
        rec.dirty = rec.dirty.filter((f) => f !== row.f);
        pendingSave.add(row.c);
        touched.add(row.c);
      }
      S.syncCursor = data.seq;
      more = data.more;
      if (touched.size) onRemoteState(touched);
    }
    await db.put('meta', { cursor: S.syncCursor }, 'sync');
    await flushStates();
    S.lastSync = now();
    S.syncFails = 0;
  } catch (e) {
    S.syncFails++;
    console.warn('sync failed', e);
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, Math.min(600e3, 15e3 * 2 ** S.syncFails));
  }
  renderStatus();
}

/** Apply state edited on another device. Never moves the current reading position. */
function onRemoteState(/** @type {Set<string>} */ ids) {
  for (const id of ids) {
    const view = S.views.get(id);
    if (view) applyHighlights(view);
  }
  if ([...ids].some(isStarred)) prefetch();
  renderRecent();
  scheduleLibrary();
}

// ------------------------------------------------------------------ index
function setEntries(/** @type {any[]} */ entries) {
  S.entries = entries;
  S.byId = new Map(entries.map((e) => [e.id, e]));
  S.prepared = prepare(entries.map((e) => e.title || e.file));
  S.tiebreak = entries.map(updatedAt);
  S.lastQuery = { q: '', hits: null };
}

async function refreshIndex() {
  if (!navigator.onLine) return renderStatus();
  const first = !S.entries.length || !S.meta.cursor;
  try {
    const res = await fetch(first ? '/chats/api/index' : `/chats/api/index?since=${S.meta.cursor - 1000}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`index ${res.status}`);
    const data = await res.json();
    const changed = [];
    let removed = [];
    let byId = new Map(S.byId);
    if (data.delta) {
      for (const e of data.entries) {
        const old = byId.get(e.id);
        if (old && old.mtime >= e.mtime) continue; // never replace a newer entry with an older replica
        byId.set(e.id, e);
        changed.push([old, e]);
      }
      if (byId.size !== data.count) return refreshFull();
    } else {
      const next = new Map(data.entries.map((/** @type {any} */ e) => [e.id, e]));
      for (const [id, e] of next) {
        const old = byId.get(id);
        if (!old || old.mtime !== e.mtime) changed.push([old, e]);
      }
      removed = [...byId.keys()].filter((id) => !next.has(id));
      byId = next;
    }
    // Baseline unread state: changes after the first index are unread, pre-existing history isn't.
    if (!first) for (const [old, e] of changed) {
      if (field(e.id, 'read')) continue;
      setField(e.id, 'read', { u: old ? old.n - 1 : -1 }, true);
    }
    S.meta = { cursor: Math.max(0, ...[...byId.values()].map((e) => e.mtime)), count: data.count, hosts: data.hosts, fetched: now() };
    if (changed.length || removed.length) {
      setEntries([...byId.values()]);
      await db.putMany('index', changed.map(([, e]) => e));
      for (const id of removed) await db.del('index', id);
      scheduleLibrary();
      renderRecent();
    }
    await db.put('meta', S.meta, 'index');
    if (S.cur && changed.some(([, e]) => e.id === S.cur?.id)) checkForUpdate(S.cur.id);
    prefetch();
  } catch (e) {
    console.warn('index refresh failed', e);
    S.meta.error = String(e);
    // A new device with nothing cached shouldn't wait for the next minute's poll (e.g. server just restarted).
    if (!S.entries.length) setTimeout(refreshIndex, 3000);
  }
  indexChecked = true;
  if (location.hash.startsWith('#/f/')) route();
  renderStatus();
}
async function refreshFull() {
  S.meta.cursor = 0;
  return refreshIndex();
}

// ------------------------------------------------------------------ content
let worker = /** @type {Worker | null} */ (null);
const waiting = new Map();
let seq = 0;
function parseInWorker(/** @type {string} */ text, /** @type {string} */ source) {
  if (!worker) {
    worker = new Worker('worker.js', { type: 'module' });
    worker.onmessage = ({ data }) => {
      const [resolve, reject] = waiting.get(data.id);
      waiting.delete(data.id);
      data.error ? reject(new Error(data.error)) : resolve(data.model);
    };
  }
  const id = ++seq;
  return new Promise((resolve, reject) => { waiting.set(id, [resolve, reject]); worker?.postMessage({ id, text, source }); });
}

/** Network fetch. Returns {model, changed}. Keeps the cached copy if the replica is older. */
async function fetchConv(/** @type {string} */ id, /** @type {any} */ cached, force = false) {
  const entry = S.byId.get(id);
  const fresh = cached && cached.v === PARSER_VERSION && !force;
  const res = await fetch(`/chats/api/c/${encodeURIComponent(id)}`, {
    cache: 'no-store', headers: fresh && cached.etag ? { 'If-None-Match': cached.etag } : {} });
  if (res.status === 304) {
    delete cached.older;
    cached.checked = now();
    db.put('convs', cached);
    return { model: cached, changed: false };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const mtime = Number(res.headers.get('X-Chat-Mtime'));
  const host = res.headers.get('X-Chat-Host') ?? '';
  if (cached && mtime < cached.mtime) {
    cached.checked = now();
    cached.older = { host, mtime };
    db.put('convs', cached);
    return { model: cached, changed: false };
  }
  const text = await res.text();
  const model = await parseInWorker(text, entry?.source ?? 'chatgpt');
  const raw = { id, md: model.msgs.map((/** @type {any} */ m) => m.md), details: model.msgs.map((/** @type {any} */ m) => m.details) };
  for (const m of model.msgs) { delete m.md; delete m.details; }
  rawCache.set(id, raw);
  await db.put('raw', raw);
  Object.assign(model, { id, etag: res.headers.get('ETag'), mtime, host, size: text.length, fetched: now(), checked: now(),
    accessed: now(), stale: res.headers.get('X-Chat-Stale') === '1' });
  await db.put('convs', model);
  S.cached.set(id, { mtime, accessed: now() });
  return { model, changed: true };
}

const rawCache = new Map();
/** Markdown + details bodies for a conversation (separate store; see db.js). */
async function getRaw(/** @type {string} */ id) {
  let raw = rawCache.get(id);
  if (!raw) {
    raw = await db.get('raw', id);
    if (!raw) { await fetchConv(id, null); raw = rawCache.get(id); }
    if (rawCache.size > 8) rawCache.delete(rawCache.keys().next().value);
    rawCache.set(id, raw);
  }
  return raw;
}

async function loadModel(/** @type {string} */ id) {
  const view = S.views.get(id);
  if (view) return view.model;
  const cached = await db.get('convs', id);
  if (cached) return cached;
  return (await fetchConv(id, null)).model;
}

/** Background check for a newer version of a conversation. */
async function checkForUpdate(/** @type {string} */ id, force = false) {
  const view = S.views.get(id);
  const entry = S.byId.get(id);
  if (!view || !navigator.onLine) return;
  const stale = !entry || entry.mtime > view.model.mtime || view.model.v !== PARSER_VERSION;
  if (!stale && !force) return renderFreshness();
  try {
    const { model, changed } = await fetchConv(id, view.model, force);
    if (changed) updateView(view, model);
    else view.model = model;
  } catch (e) {
    view.model.error = String(e);
  }
  renderFreshness();
}

// ------------------------------------------------------------------ rendering a conversation
const msgClass = (/** @type {any} */ m) => (m.role === 'user' ? 'u' : m.role === 'assistant' ? 'a' : 's');

function msgHtml(/** @type {any} */ m, /** @type {number} */ i, /** @type {any} */ model, /** @type {number} */ replyWords) {
  const clamp = Number(prefs.clamp);
  const estLines = m.chars / 70 + m.nBlocks * 0.6 + m.nDetails * 1.2;
  const short = estLines <= clamp;
  const visible = Math.min(1, clamp / Math.max(estLines, 1));
  const label = m.role === 'user' ? 'You' : /^(assistant|ChatGPT|Claude)$/i.test(m.label) ? srcName(model.source) : m.label;
  const extra = [m.detailsWords && `+${fmt(m.detailsWords)} in tools/thinking`, m.codeLines && `${fmt(m.codeLines)} code lines`].filter(Boolean).join(' · ');
  const stats = `${fmt(m.words)} words · ${minutes(m.words)}`;
  const time = m.time ? `<time datetime="${escapeHtml(m.time)}">${new Date(m.time).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time>` : '';
  return `<article class="msg ${msgClass(m)}${short ? ' short' : ''}${m.last ? ' last' : ''}" id="m${i}" data-i="${i}">` +
    `<button class="rail" data-act="toggle" aria-label="Collapse or expand message ${i + 1}" tabindex="-1"></button>` +
    `<header class="mh"><button class="mh-toggle" data-act="toggle" aria-expanded="false"><span class="role">${escapeHtml(label)}</span>${time}` +
    (m.role === 'user' && replyWords ? `<span class="reply">→ ${minutes(replyWords)} reply</span>` : '') +
    `<span class="stats" title="${escapeHtml(extra || 'Reading time excludes code, tools and thinking')}">${stats}</span></button>` +
    `<button class="icon-btn" data-act="menu" aria-label="Message actions">${icon('ellipsis-vertical')}</button></header>` +
    `<div class="body">${m.html}</div>` +
    `<button class="more" data-act="more"><span class="when-closed">▾ Show all · ${minutes(m.words)}${extra ? ' · ' + escapeHtml(extra) : ''} · ~${Math.round((1 - visible) * 100)}% hidden</span>` +
    `<meter class="when-closed" min="0" max="1" value="${visible.toFixed(2)}" aria-label="Visible portion"></meter>` +
    `<span class="when-open">▴ Collapse · ${stats}</span></button></article>`;
}

function headHtml(/** @type {any} */ model, /** @type {any} */ entry) {
  const words = model.msgs.reduce((a, m) => a + (m.role === 'user' ? 0 : m.words), 0);
  const prompts = model.msgs.filter((m) => m.role === 'user').length;
  const url = model.url || entry?.url;
  return `<header class="conv-head"><h1>${escapeHtml(model.title || entry?.title || 'Untitled')}</h1><p class="conv-meta">` +
    `<span>${srcName(model.source)}</span><span>${prompts} prompts · ${model.msgs.length} messages</span>` +
    `<span>${minutes(words)} read · ${minutes(words, LISTEN_WPM)} listen</span>` +
    (model.model ? `<span>${escapeHtml(model.model)}</span>` : '') +
    (url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open in ${srcName(model.source)} ↗</a>` : '') +
    `</p>${model.preamble ? `<details class="preamble"><summary>Summary</summary><div class="body">${model.preamble}</div></details>` : ''}</header>`;
}

function replyWordsFor(/** @type {any[]} */ msgs) {
  const out = new Array(msgs.length).fill(0);
  for (let i = msgs.length - 1, acc = 0; i >= 0; i--) {
    if (msgs[i].role === 'user') { out[i] = acc; acc = 0; } else acc += msgs[i].words;
  }
  return out;
}

/** Derived per-view arrays: user prompt indices and words remaining after each message. */
function derive(/** @type {View} */ view) {
  const msgs = view.model.msgs;
  view.userIdx = msgs.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  view.after = new Array(msgs.length + 1).fill(0);
  for (let i = msgs.length - 1; i >= 0; i--) view.after[i] = view.after[i + 1] + (msgs[i].role === 'user' ? 0 : msgs[i].words);
}

function buildView(/** @type {string} */ id, /** @type {any} */ model) {
  const el = document.createElement('div');
  el.className = `conv src-${model.source}`;
  el.dataset.id = id;
  el.hidden = true;
  const replies = replyWordsFor(model.msgs);
  // Safe: every string is either escaped here or produced by parse.js's escape-by-default renderer.
  el.innerHTML = headHtml(model, S.byId.get(id)) + model.msgs.map((m, i) => msgHtml(m, i, model, replies[i])).join('');
  $('#views').append(el);
  /** @type {View} */
  const view = { id, el, model, userIdx: [], after: [], back: [], upto: -1 };
  derive(view);
  for (const m of view.el.getElementsByClassName('msg')) sizer.observe(m);
  S.views.set(id, view);
  // LRU: drop the least recently shown views beyond MAX_VIEWS.
  if (S.views.size > MAX_VIEWS) for (const [k, v] of S.views) {
    if (S.views.size <= MAX_VIEWS) break;
    if (v !== S.cur && k !== id) { v.el.remove(); S.views.delete(k); hlRanges.delete(k); }
  }
  return view;
}

/** Replace changed/new messages in place, keep the reader's position, announce new messages. */
function updateView(/** @type {View} */ view, /** @type {any} */ model) {
  const old = view.model.msgs;
  let k = 0;
  while (k < old.length && k < model.msgs.length && old[k].h === model.msgs[k].h) k++;
  if (k === old.length && k === model.msgs.length) { view.model = model; return; }
  const visible = view === S.cur;
  const anchor = visible ? currentAnchor(view) : null;
  for (const el of $$('.msg', view.el)) if (Number(el.dataset.i) >= k) el.remove();
  const replies = replyWordsFor(model.msgs);
  view.el.insertAdjacentHTML('beforeend', model.msgs.slice(k).map((m, j) => msgHtml(m, k + j, model, replies[k + j])).join(''));
  for (const el of $$('.msg', view.el)) if (Number(el.dataset.i) >= k) sizer.observe(el);
  if (k > 0 && model.msgs[k - 1].role === 'user') {
    const reply = $(`#m${k - 1} .reply`, view.el); // the prompt's reply length changed
    if (reply) reply.textContent = `→ ${minutes(replies[k - 1])} reply`;
  }
  view.model = model;
  derive(view);
  applyMode(view);
  markNew(view);
  applyHighlights(view);
  if (anchor && anchor.m >= k) restoreAnchor(view, anchor);
  const added = model.msgs.length - old.length;
  if (visible && added > 0) showPill(view, `${added} new message${added > 1 ? 's' : ''} ↓`, old.length);
  renderRecent();
}

/**
 * Exact "how much is hidden" once a message is about to be rendered. The HTML carries an estimate
 * (content-visibility skips layout for off-screen messages, so measuring everything up front would be slow).
 */
const sizer = new IntersectionObserver((items) => {
  for (const { target, isIntersecting } of items) {
    if (!isIntersecting) continue;
    sizer.unobserve(target);
    measure(/** @type {HTMLElement} */ (target));
  }
}, { rootMargin: '100% 0px' });

function measure(/** @type {HTMLElement} */ el) {
  const body = /** @type {HTMLElement | null} */ (el.querySelector(':scope > .body'));
  if (!body) return;
  const clampPx = parseFloat(getComputedStyle(body).lineHeight) * Number(prefs.clamp) + 4;
  const full = body.scrollHeight;
  const short = full <= clampPx + 2;
  el.classList.toggle('short', short);
  if (short) return;
  const visible = Math.min(1, clampPx / full);
  const meter = /** @type {HTMLMeterElement | null} */ (el.querySelector('.more meter'));
  if (meter) meter.value = visible;
  const label = el.querySelector('.more .when-closed');
  if (label) label.textContent = label.textContent?.replace(/~?\d+% hidden/, `${Math.round((1 - visible) * 100)}% hidden`) ?? '';
}

// ------------------------------------------------------------------ modes & expansion
const modeOf = (/** @type {string} */ id) => field(id, 'mode') ?? { m: prefs.mode, r: false };
const defaultOpen = (/** @type {string} */ mode, /** @type {string} */ role) => (mode === 'read' && role !== 'user') || (mode === 'prompts' && role === 'user');

function applyMode(/** @type {View} */ view) {
  const { m: mode, r: results } = modeOf(view.id);
  view.el.classList.remove('mode-scan', 'mode-read', 'mode-prompts');
  view.el.classList.add(`mode-${mode}`);
  view.el.classList.toggle('results', !!results);
  const o = field(view.id, 'expand')?.o ?? {};
  const msgs = view.model.msgs;
  for (const el of /** @type {HTMLCollectionOf<HTMLElement>} */ (view.el.getElementsByClassName('msg'))) {
    const i = Number(el.dataset.i);
    const open = o[i] !== undefined ? !!o[i] : defaultOpen(mode, msgs[i].role);
    el.classList.toggle('open', open);
    el.querySelector('.mh-toggle')?.setAttribute('aria-expanded', String(open));
  }
  if (results) markInterim(view);
  if (view === S.cur) {
    for (const b of $$('#modes button')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  }
  restoreDetails(view);
}

function markInterim(/** @type {View} */ view) {
  view.model.msgs.forEach((m, i) => {
    if (m.interimUntil <= 0) return;
    const body = $(`#m${i} > .body`, view.el);
    if (!body || body.dataset.interim) return;
    body.dataset.interim = '1';
    for (let b = 0; b < m.interimUntil && b < body.children.length; b++) body.children[b].classList.add('interim');
  });
}

function setMode(/** @type {string} */ mode, results = modeOf(S.cur?.id ?? '').r) {
  const view = S.cur;
  if (!view) return;
  const anchor = currentAnchor(view);
  setField(view.id, 'mode', { m: mode, r: results });
  setField(view.id, 'expand', { o: {} }); // a mode switch resets per-message overrides
  applyMode(view);
  if (anchor) restoreAnchor(view, anchor, true);
  updateChrome();
}

function toggleMsg(/** @type {View} */ view, /** @type {number} */ i, /** @type {boolean} */ open) {
  const el = $(`#m${i}`, view.el);
  if (!el) return;
  const top = el.getBoundingClientRect().top;
  el.classList.toggle('open', open);
  el.querySelector('.mh-toggle')?.setAttribute('aria-expanded', String(open));
  const { m: mode } = modeOf(view.id);
  const o = { ...(field(view.id, 'expand')?.o ?? {}) };
  if (open === defaultOpen(mode, view.model.msgs[i].role)) delete o[i];
  else o[i] = open ? 1 : 0;
  setField(view.id, 'expand', { o });
  // Collapsing a long message whose top is off-screen: bring its header back into view.
  if (!open && top < barHeight()) window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - barHeight() - 4 });
}

/** Lazily render a <details> body (tool logs / thinking) on first open. */
async function fillDetails(/** @type {HTMLDetailsElement} */ d) {
  if (d.querySelector('.dbody')) return;
  const i = Number(/** @type {HTMLElement} */ (d.closest('.msg')).dataset.i);
  const id = /** @type {HTMLElement} */ (d.closest('[data-id]')).dataset.id ?? '';
  const raw = await getRaw(id).catch(() => null);
  if (d.querySelector('.dbody')) return;
  const md = raw?.details[i]?.[Number(d.dataset.d)] ?? '';
  const body = document.createElement('div');
  body.className = 'dbody';
  body.innerHTML = md ? renderMarkdown(md) : '<p><em>Empty</em></p>';
  d.append(body);
}

function restoreDetails(/** @type {View} */ view) {
  for (const key of field(view.id, 'details') ?? []) {
    const [i, k] = String(key).split('.');
    const d = /** @type {HTMLDetailsElement | null} */ ($(`#m${i} details[data-d="${k}"]`, view.el));
    if (d && !d.open) { fillDetails(d); d.open = true; }
  }
}


// ------------------------------------------------------------------ position: message + paragraph anchors
const barHeight = () => (document.body.classList.contains('chrome-hidden') ? 0 : $('#bar').offsetHeight);
/**
 * The reading line: the y position whose paragraph counts as "where I am". Fixed below the header even when the
 * header auto-hides, so hiding chrome doesn't move my saved place by a paragraph.
 */
const readingLine = () => $('#bar').offsetHeight + 50;
const dockHeight = () => (document.body.classList.contains('chrome-hidden') ? 0 : $('#dock').offsetHeight);

/** The block at the top of the reading area: {m, b, f, s}. b = -1 means the message header. */
function currentAnchor(/** @type {View} */ view) {
  const col = view.el.getBoundingClientRect();
  const x = col.left + col.width / 2;
  // Probe below the sticky message header, which would otherwise always be the hit.
  const y = readingLine();
  const hit = document.elementsFromPoint(x, y).find((el) => !el.closest('.mh, #bar, #dock, #pill') && el.closest('.msg'));
  let msg = /** @type {HTMLElement | null} */ (hit?.closest('.msg') ?? null);
  if (!msg) {
    // Between messages, or in the header: nearest message starting below the probe.
    msg = $$('.msg', view.el).find((el) => el.offsetParent && el.getBoundingClientRect().bottom > y) ?? null;
    if (!msg) return null;
  }
  const m = Number(msg.dataset.i);
  const body = msg.querySelector('.body');
  let block = /** @type {HTMLElement | null} */ (hit?.closest('.body > *') ?? null);
  if (block?.parentElement !== body) block = null;
  const target = block ?? msg;
  const r = target.getBoundingClientRect();
  return {
    m, b: block && body ? [...body.children].indexOf(block) : -1,
    f: r.height ? Math.max(0, Math.min(1, (y - r.top) / r.height)) : 0,
    s: (block?.textContent ?? '').trim().slice(0, 48),
  };
}

function findBlock(/** @type {HTMLElement} */ msg, /** @type {any} */ a) {
  const body = msg.querySelector('.body');
  if (!body || a.b < 0) return null;
  const at = /** @type {HTMLElement | undefined} */ (body.children[a.b]);
  // The file may have changed: verify by snippet, else search the message for it.
  if (!a.s || at?.textContent?.trim().startsWith(a.s)) return at ?? null;
  return /** @type {HTMLElement | undefined} */ ([...body.children].find((c) => c.textContent?.trim().startsWith(a.s))) ?? at ?? null;
}

function restoreAnchor(/** @type {View} */ view, /** @type {any} */ a, instant = true) {
  const msg = /** @type {HTMLElement | null} */ ($(`#m${Math.min(a.m, view.model.msgs.length - 1)}`, view.el));
  if (!msg) return;
  const go = () => {
    const block = msg.classList.contains('open') || !a.b ? findBlock(msg, a) : null;
    const target = block && block.offsetParent ? block : msg;
    const r = target.getBoundingClientRect();
    const y = r.top + scrollY - readingLine() + (target === block ? a.f * r.height : 0);
    window.scrollTo({ top: Math.max(0, y), behavior: instant ? 'instant' : 'smooth' });
  };
  // Messages above may still resolve their real sizes (content-visibility placeholders, "% hidden" measuring),
  // later on slow devices. Keep re-anchoring for a while, but stop as soon as I touch, scroll or press a key.
  const started = performance.now();
  restoring = started;
  const correct = () => { if (restoring === started && lastInput < started) go(); };
  go();
  requestAnimationFrame(() => { correct(); requestAnimationFrame(correct); });
  for (const ms of [120, 300, 600]) setTimeout(correct, ms);
  suppressScroll = started + 700;
}
let restoring = 0, lastInput = 0;
for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) addEventListener(type, () => { lastInput = performance.now(); }, { passive: true, capture: true });

/** Jump somewhere, remembering where I was (Go Back). */
function jumpTo(/** @type {View} */ view, /** @type {number} */ i, { open = false, flash = false } = {}) {
  const here = currentAnchor(view);
  if (here) { view.back.push(here); if (view.back.length > 50) view.back.shift(); }
  const el = $(`#m${i}`, view.el);
  if (!el) return;
  if (open && !el.classList.contains('open')) toggleMsg(view, i, true);
  restoreAnchor(view, { m: i, b: -1, f: 0 });
  if (flash) flashMsg(el);
  updateChrome();
}
function goBack() {
  const view = S.cur;
  const a = view?.back.pop();
  if (view && a) restoreAnchor(view, a);
  updateChrome();
}
function flashMsg(/** @type {Element} */ el) {
  if (!('highlights' in CSS)) return;
  const r = new Range();
  r.selectNodeContents(el.querySelector('.mh') ?? el);
  // @ts-ignore
  CSS.highlights.set('acv-flash', new Highlight(r));
  // @ts-ignore
  setTimeout(() => CSS.highlights.delete('acv-flash'), 1200);
}

// Scroll: track position, read progress, current prompt, chrome auto-hide.
let suppressScroll = 0, lastY = scrollY, scrollQueued = false, posTimer = 0, lastChrome = 0, chromeTimer = 0;
function onScroll() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const dy = scrollY - lastY;
    lastY = scrollY;
    if (Math.abs(dy) > 6 && performance.now() > suppressScroll) {
      document.body.classList.toggle('chrome-hidden', dy > 0 && scrollY > 200);
    }
    const view = S.cur;
    if (!view || view.el.hidden || S.route !== 'conv') return;
    // Hit-testing forces layout: do it ~8x/s, not every frame (matters on phones).
    const t = performance.now();
    if (t - lastChrome > 120) { lastChrome = t; updateProgress(view); updateChrome(); }
    else { clearTimeout(chromeTimer); chromeTimer = setTimeout(() => { updateProgress(view); updateChrome(); }, 130); }
    clearTimeout(posTimer);
    posTimer = setTimeout(function save() {
      // While a restore/reflow settles, postpone (don't drop) the save: a jump must still be remembered.
      const wait = suppressScroll - performance.now();
      if (wait > 0) { posTimer = setTimeout(save, wait + 50); return; }
      const a = currentAnchor(view);
      if (a) {
        lastAnchor = a;
        const old = field(view.id, 'pos');
        if (!old || old.m !== a.m || old.b !== a.b || Math.abs(old.f - a.f) > 0.02) setField(view.id, 'pos', a);
        if (deepLinked) { deepLinked = false; history.replaceState(null, '', `#/c/${view.id}`); }
      }
    }, 350);
  });
}
let deepLinked = false;
let lastAnchor = /** @type {any} */ (null);

/** When the reading column reflows, keep the same paragraph at the top. */
let resizeQueued = false, viewportWidth = innerWidth;
function onResize() {
  // Mobile browser controls change the height during a swipe. Restoring the last saved
  // paragraph then would pull the reader back to where the swipe started.
  if (innerWidth === viewportWidth) return;
  viewportWidth = innerWidth;
  const view = S.cur;
  if (!view || S.route !== 'conv') return;
  const a = lastAnchor ?? field(view.id, 'pos');
  suppressScroll = performance.now() + 600; // reflow scroll events must not overwrite the saved position
  if (resizeQueued || !a) return;
  resizeQueued = true;
  requestAnimationFrame(() => {
    resizeQueued = false;
    if (S.cur === view && S.route === 'conv') restoreAnchor(view, a);
  });
}

/** Mark messages up to the bottom of the viewport as read. */
function updateProgress(/** @type {View} */ view) {
  const col = view.el.getBoundingClientRect();
  const y = innerHeight - dockHeight() - 8;
  const hit = document.elementsFromPoint(col.left + col.width / 2, y).find((el) => el.closest('.msg'));
  let i = hit ? Number(/** @type {HTMLElement} */ (hit.closest('.msg')).dataset.i) : -1;
  if (i < 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 4) i = view.model.msgs.length - 1;
  const r = field(view.id, 'read') ?? { u: view.upto };
  if (i > (r.u ?? -1) || r.m) {
    setField(view.id, 'read', { u: Math.max(i, r.u ?? -1) });
    view.upto = Math.max(view.upto, i);
  }
}


function updateChrome() {
  const view = S.cur;
  if (!view) return;
  const a = currentAnchor(view);
  const i = a?.m ?? 0;
  let p = -1;
  for (const u of view.userIdx) { if (u <= i) p = u; else break; }
  const prompt = p >= 0 ? view.model.msgs[p].preview : '';
  const cp = $('#cur-prompt');
  if (cp.textContent !== prompt) cp.textContent = prompt;
  const pn = view.userIdx.indexOf(p) + 1;
  $('#position').textContent = `${pn || '–'}/${view.userIdx.length} · ${minutes(view.after[i] ?? 0)} left`;
  /** @type {HTMLButtonElement} */ ($('#go-back')).disabled = !view.back.length;
}

// ------------------------------------------------------------------ open / switch
async function openConv(/** @type {string} */ id, /** @type {{m?: number}} */ { m } = {}) {
  const t0 = performance.now();
  if (S.cur && S.cur.id !== id) savePos(S.cur);
  let view = S.views.get(id);
  if (!view) {
    const entry = S.byId.get(id);
    $('#conv-title').textContent = entry?.title ?? 'Loading…';
    $('#freshness').textContent = 'Loading…';
    let model;
    try {
      model = await loadModel(id);
    } catch (e) {
      $('#freshness').innerHTML = `<span class="warn">Not cached on this device and the server is unreachable (${escapeHtml(String(e))}).</span>`;
      return;
    }
    if (S.route !== 'conv' || routeId() !== id) return; // user moved on while loading
    view = S.views.get(id) ?? buildView(id, model);
  }
  for (const v of S.views.values()) v.el.hidden = v !== view;
  $$('#views > .feed').forEach((el) => el.remove());
  S.cur = view;
  document.body.classList.add('has-conv');
  const r = field(id, 'read');
  view.upto = r?.u ?? view.model.msgs.length - 1;
  if (!r) setField(id, 'read', { u: view.upto }, true); // no history = everything read (pre-install chats)
  else if (r.m) setField(id, 'read', { u: r.u }); // opening clears a manual "unread" flag
  setField(id, 'opened', now());
  applyMode(view);
  markNew(view);
  applyHighlights(view);
  const pos = field(id, 'pos');
  if (m !== undefined) { deepLinked = true; jumpTo(view, m, { open: true, flash: true }); view.back.length = 0; }
  else if (pos) restoreAnchor(view, pos);
  else window.scrollTo({ top: 0, behavior: 'instant' });
  lastAnchor = m === undefined ? pos ?? null : null;
  document.title = `${view.model.title || 'Chat'} · Chats`;
  $('#conv-title').textContent = view.model.title || S.byId.get(id)?.title || '';
  updateChrome();
  renderRecent();
  renderFreshness();
  maybeShowPill(view);
  const ms = performance.now() - t0;
  document.body.dataset.switchMs = ms.toFixed(1);
  console.debug(`switch ${id} ${ms.toFixed(1)} ms`);
  touchAccess(id, view.model);
  scheduleLibrary();
  setTimeout(() => checkForUpdate(id), 50);
}

function savePos(/** @type {View} */ view) {
  if (view.el.hidden) return;
  const a = currentAnchor(view);
  if (a) setField(view.id, 'pos', a);
}

function touchAccess(/** @type {string} */ id, /** @type {any} */ model) {
  if (now() - (model.accessed ?? 0) < 3600e3) return;
  model.accessed = now();
  db.put('convs', model);
  S.cached.set(id, { mtime: model.mtime, accessed: model.accessed });
}

/** Messages after the last-read point when the chat was opened get a "new" marker. */
function markNew(/** @type {View} */ view) {
  for (const el of /** @type {HTMLCollectionOf<HTMLElement>} */ (view.el.getElementsByClassName('msg'))) {
    const isNew = Number(el.dataset.i) > view.upto;
    if (el.classList.contains('new') === isNew) continue;
    el.classList.toggle('new', isNew);
    const role = el.querySelector('.role');
    if (isNew && role && !role.nextElementSibling?.classList.contains('newtag')) role.insertAdjacentHTML('afterend', '<span class="newtag">NEW</span>');
  }
}

function maybeShowPill(/** @type {View} */ view) {
  const first = view.upto + 1;
  const n = view.model.msgs.length - first;
  const el = $(`#m${first}`, view.el);
  if (n <= 0 || !el) return hidePill();
  if (el.getBoundingClientRect().top < innerHeight) return hidePill();
  showPill(view, `${n} new message${n > 1 ? 's' : ''} ↓`, first);
}
function showPill(/** @type {View} */ view, /** @type {string} */ text, /** @type {number} */ i) {
  const pill = $('#pill');
  pill.textContent = text;
  pill.dataset.i = String(i);
  pill.dataset.id = view.id;
  pill.hidden = false;
}
const hidePill = () => { $('#pill').hidden = true; };

// ------------------------------------------------------------------ highlights
const hlRanges = new Map(); // view id → Range[]
/** Highlights use the CSS Custom Highlight API: no DOM changes, so Read Aloud / selection / Find are unaffected. */
function applyHighlights(/** @type {View} */ view) {
  if (!('highlights' in CSS)) return;
  const ranges = [];
  for (const h of field(view.id, 'highlights') ?? []) {
    const body = $(`#m${h.m} > .body`, view.el);
    const r = body && findText(body, h.q);
    if (r) ranges.push(r);
  }
  hlRanges.set(view.id, ranges);
  // @ts-ignore
  CSS.highlights.set('acv-hl', new Highlight(...[...hlRanges.values()].flat()));
}

/** Locate text (whitespace-insensitive) inside an element and return a Range. */
function findText(/** @type {Element} */ root, /** @type {string} */ q) {
  const nodes = [];
  let full = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push([n, full.length]); full += n.nodeValue; }
  const pattern = q.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
  const match = pattern && new RegExp(pattern).exec(full);
  if (!match) return null;
  const locate = (/** @type {number} */ off) => {
    let k = nodes.length - 1;
    while (k > 0 && nodes[k][1] > off) k--;
    return [nodes[k][0], off - nodes[k][1]];
  };
  const r = new Range();
  r.setStart(...locate(match.index));
  r.setEnd(...locate(match.index + match[0].length));
  return r;
}

// ------------------------------------------------------------------ copy helpers
const deepLink = (/** @type {string} */ id, /** @type {number} */ i) => `${location.origin}/chats/#/c/${id}?m=${i}`;

/** The prompt + all responses of the turn containing message i. */
function turnOf(/** @type {any} */ model, /** @type {number} */ i) {
  let start = i;
  while (start > 0 && model.msgs[start].role !== 'user') start--;
  let end = start + 1;
  while (end < model.msgs.length && model.msgs[end].role !== 'user') end++;
  return [start, end];
}

async function copy(/** @type {string} */ text, what = 'Copied') {
  await navigator.clipboard.writeText(text);
  toast(what);
}

// ------------------------------------------------------------------ sheet (message & conversation menus)
/** @typedef {[string, string, () => any, string?]} Action [icon, label, handler, href] */
/** @param {string} title @param {(Action | string)[]} actions a string starts a labelled group */
function openSheet(title, actions) {
  $('#sheet-title').textContent = title;
  const box = $('#sheet-actions');
  box.replaceChildren(...actions.map((a) => {
    if (typeof a === 'string') return Object.assign(document.createElement('h3'), { textContent: a });
    const [ic, label, fn, href] = a;
    const el = document.createElement(href ? 'a' : 'button');
    if (href) Object.assign(el, { href, target: '_blank', rel: 'noopener noreferrer' });
    el.innerHTML = icon(ic);
    el.append(label);
    el.addEventListener('click', async () => { /** @type {HTMLDialogElement} */ ($('#sheet')).close(); await fn(); });
    return el;
  }));
  /** @type {HTMLDialogElement} */ ($('#sheet')).showModal();
}

function msgMenu(/** @type {View} */ view, /** @type {number} */ i) {
  const model = view.model;
  const m = model.msgs[i];
  const el = /** @type {HTMLElement} */ ($(`#m${i}`, view.el));
  const [a, b] = turnOf(model, i);
  const pairMd = async () => {
    const raw = await getRaw(view.id);
    return model.msgs.slice(a, b).map((x, k) => `## ${x.role === 'user' ? 'User' : srcName(model.source)}\n\n${raw.md[a + k]}`).join('\n\n');
  };
  const open = el.classList.contains('open');
  // Plain text: Select text, then copy (or use the selection bar).
  openSheet(`${m.role === 'user' ? 'Prompt' : 'Response'} ${i + 1} · ${minutes(m.words)}`, [
    [open ? 'chevrons-down-up' : 'chevrons-up-down', open ? 'Collapse' : 'Expand', () => toggleMsg(view, i, !open)],
    ['arrow-up-to-line', 'Top of message', () => restoreAnchor(view, { m: i, b: -1, f: 0 })],
    ['arrow-down-to-line', 'End of message', () => scrollToEnd(el)],
    ['text-select', 'Select text', () => selectMsg(el)],
    'Listen',
    ['headphones', 'This message', () => openListen(view.id, 'one', i)],
    ['headphones', 'From here', () => openListen(view.id, 'from', i)],
    'Copy',
    ['copy', 'Markdown', async () => copy((await getRaw(view.id)).md[i], 'Markdown copied')],
    ['copy', 'Prompt + reply', async () => copy(await pairMd(), 'Prompt + reply copied')],
    ['link', 'Link', () => copy(deepLink(view.id, i), 'Link copied')],
  ]);
}

function scrollToEnd(/** @type {HTMLElement} */ el) {
  const r = el.getBoundingClientRect();
  window.scrollTo({ top: r.bottom + scrollY - innerHeight + dockHeight() + 16, behavior: 'instant' });
}

/** Select a message's text, e.g. for Edge's "Read aloud selection" or copying. */
function selectMsg(/** @type {HTMLElement} */ el) {
  const view = S.cur;
  if (view && !el.classList.contains('open')) toggleMsg(view, Number(el.dataset.i), true);
  const sel = getSelection();
  const r = new Range();
  r.selectNodeContents(/** @type {Node} */ (el.querySelector('.body')));
  sel?.removeAllRanges();
  sel?.addRange(r);
}

/** Actions on a whole chat, shared by the library row menu and the reader's menu. */
function chatActions(/** @type {string} */ id, /** @type {string} */ source, /** @type {string | undefined} */ url) {
  const entry = S.byId.get(id);
  const starred = isStarred(id);
  const unread = !!entry && unreadOf(entry) > 0;
  /** @type {Action[]} */
  const actions = [
    [starred ? 'star-off' : 'star', starred ? 'Unstar' : 'Star (keeps it offline)', () => toggleStar(id)],
    [unread ? 'check-check' : 'mail', unread ? 'Mark read' : 'Mark unread', () => markRead(id, unread)],
  ];
  if (url) actions.push(['external-link', `Continue in ${srcName(source)}`, () => {}, url]);
  actions.push(['link', 'Copy link', () => copy(`${location.origin}/chats/#/c/${id}`, 'Link copied')]);
  return actions;
}

function convMenu() {
  const view = S.cur;
  if (!view) return;
  const { id, model } = view;
  const { m: mode, r: results } = modeOf(id);
  openSheet(model.title || 'Chat', [
    ...chatActions(id, model.source, model.url || S.byId.get(id)?.url),
    'View',
    ['sparkles', results ? 'Show everything' : 'Results only', () => setMode(mode, !results)],
    ['refresh-cw', 'Check for updates', () => checkForUpdate(id, true)],
    ['settings', 'Reading settings', openSettings],
    ['keyboard', 'Keyboard shortcuts', () => /** @type {HTMLDialogElement} */ ($('#help-dialog')).showModal()],
  ]);
}


function markRead(/** @type {string} */ id, /** @type {boolean} */ read, quiet = false) {
  const e = S.byId.get(id);
  if (!e) return;
  const u = field(id, 'read')?.u ?? e.n - 1;
  setField(id, 'read', read ? { u: e.n - 1 } : { u: Math.min(u, e.n - 2), m: 1 });
  const view = S.views.get(id);
  if (view && read) { view.upto = e.n - 1; markNew(view); if (view === S.cur) hidePill(); }
  if (!quiet) toast(read ? 'Marked read' : 'Marked unread');
  renderRecent();
  scheduleLibrary();
}

/** Mark many chats read at once, with Undo (restores each chat's previous read point). */
function markAllRead(/** @type {string[]} */ ids) {
  const before = ids.map((id) => [id, field(id, 'read')]);
  for (const id of ids) markRead(id, true, true);
  toast(`Marked ${fmt(ids.length)} chat${ids.length === 1 ? '' : 's'} read`, 0, ['Undo', () => {
    for (const [id, r] of before) if (r) setField(id, 'read', r);
    renderRecent();
    scheduleLibrary();
  }]);
}

async function toggleStar(/** @type {string} */ id) {
  const on = !isStarred(id);
  // New stars go to the top of the Starred list.
  setField(id, 'star', on ? Math.max(now(), ...S.entries.map((e) => starKey(e.id) + 1)) : false);
  for (const b of $$(`.star[data-id="${CSS.escape(id)}"]`)) setStarButton(b, on);
  scheduleLibrary();
  if (on && !S.cached.has(id)) await loadModel(id).catch(() => {});
}
function setStarButton(/** @type {Element} */ b, /** @type {boolean} */ on) {
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('title', on ? 'Unstar' : 'Star (keeps it offline)');
}

/**
 * Put `id` where it sits in `ids` (the Starred list, top first) by giving it a key between its neighbours.
 * Only the moved chat changes, so reorders on different devices merge per chat. Respaces all if a gap runs out.
 */
function placeStar(/** @type {string} */ id, /** @type {string[]} */ ids) {
  const k = ids.indexOf(id);
  const above = k > 0 ? starKey(ids[k - 1]) : null;
  const below = k < ids.length - 1 ? starKey(ids[k + 1]) : null;
  const key = above === null ? (below ?? now()) + 60e3 : below === null ? Math.max(above / 2, above - 60e3) : (above + below) / 2;
  if (above !== null && !(key < above && (below === null || key > below))) ids.forEach((x, i) => setField(x, 'star', now() - i * 60e3));
  else setField(id, 'star', key);
}

// Drag to reorder the Starred list. The row itself is the handle: a mouse drags once it moves a few pixels,
// a finger after a short press-and-hold (so a plain swipe still scrolls or marks read). Other rows slide apart
// to open a gap exactly where the row will land; near the list's top/bottom edges it auto-scrolls, faster the
// deeper (and longer) you hold.
/** @type {any} */ let drag = null;
/** @type {{li: HTMLElement, ev: PointerEvent, timer: number} | null} */ let press = null;
let dragEndedAt = 0;
const HOLD_MS = 350, SLOP = 8;
const reorderable = () => $('#results').classList.contains('manual');

function pressRow(/** @type {PointerEvent} */ ev) {
  const t = /** @type {HTMLElement} */ (ev.target);
  if (drag || ev.button > 0 || !ev.isPrimary || !reorderable() || !t.closest('.row')) return;
  const li = /** @type {HTMLElement} */ (t.closest('li'));
  press = { li, ev, timer: 0 };
  if (ev.pointerType === 'touch') press.timer = setTimeout(() => { if (press) startDrag(press.li, press.ev); }, HOLD_MS);
}
function cancelPress() {
  if (press) clearTimeout(press.timer);
  press = null;
}
function startDrag(/** @type {HTMLElement} */ li, /** @type {PointerEvent} */ ev) {
  cancelPress();
  const scroller = $('#library');
  const items = $$('#results > li').filter((x) => x.querySelector('.row'));
  const from = items.indexOf(li);
  if (from < 0) return;
  const contentY = (/** @type {number} */ y) => y - scroller.getBoundingClientRect().top + scroller.scrollTop;
  drag = {
    li, items, from, to: from, scroller, contentY, pointerId: ev.pointerId,
    h: li.offsetHeight, tops: items.map((x) => x.offsetTop), heights: items.map((x) => x.offsetHeight),
    y0: contentY(ev.clientY), clientY: ev.clientY, held: 0, last: performance.now(), raf: 0,
  };
  try { li.setPointerCapture(ev.pointerId); } catch { /* synthetic events */ }
  // A dashed slot marks exactly where the row will land (positioned in #library's scroll coordinates, like offsetTop).
  drag.slot = Object.assign(document.createElement('li'), { className: 'drop-slot' });
  Object.assign(drag.slot.style, { top: `${drag.tops[from]}px`, left: `${li.offsetLeft}px`, width: `${li.offsetWidth}px`, height: `${drag.h}px` });
  $('#results').append(drag.slot);
  $('#results').classList.add('dragging');
  li.classList.add('lifted');
  navigator.vibrate?.(10);
  drag.raf = requestAnimationFrame(dragFrame);
}
function dragMove(/** @type {PointerEvent} */ ev) {
  if (press && !drag && ev.pointerId === press.ev.pointerId) {
    const moved = Math.hypot(ev.clientX - press.ev.clientX, ev.clientY - press.ev.clientY);
    // Touch: moving before the hold completes is a scroll or swipe. Mouse: moving is the drag.
    if (moved > SLOP) press.ev.pointerType === 'touch' ? cancelPress() : startDrag(press.li, press.ev);
  }
  if (!drag || ev.pointerId !== drag.pointerId) return;
  drag.clientY = ev.clientY;
  layoutDrag();
}
/** Position the lifted row under the pointer and shift the rows it has passed. */
function layoutDrag() {
  const d = drag;
  // Keep the lifted row within the list: past either end it would grow the scroll area and auto-scroll into blank space.
  const last = d.items.length - 1;
  const dy = Math.max(d.tops[0] - d.tops[d.from], Math.min(d.tops[last] + d.heights[last] - d.h - d.tops[d.from], d.contentY(d.clientY) - d.y0));
  const center = d.tops[d.from] + dy + d.h / 2;
  // Target slot: how many other rows' midpoints (with the lifted row taken out) are above its centre.
  let to = 0;
  d.items.forEach((/** @type {HTMLElement} */ _, /** @type {number} */ i) => {
    if (i === d.from) return;
    const top = d.tops[i] - (i > d.from ? d.h : 0);
    if (top + d.heights[i] / 2 < center) to++;
  });
  d.to = to;
  d.dy = dy;
  d.slot.style.top = `${to <= d.from ? d.tops[to] : d.tops[to] + d.heights[to] - d.h}px`;
  d.li.style.transform = `translateY(${dy}px)`;
  d.items.forEach((/** @type {HTMLElement} */ x, /** @type {number} */ i) => {
    const shift = i > d.from && i <= to ? -d.h : i < d.from && i >= to ? d.h : 0;
    if (i !== d.from) x.style.transform = shift ? `translateY(${shift}px)` : '';
  });
}
function dragFrame(/** @type {number} */ t) {
  const d = drag;
  if (!d) return;
  const dt = Math.min(50, t - d.last) / 16.7;
  d.last = t;
  const rect = d.scroller.getBoundingClientRect();
  const top = Math.max(rect.top, $('.lib-search').getBoundingClientRect().bottom);
  const zone = Math.min(96, rect.height / 4);
  const depth = d.clientY < top + zone ? d.clientY - (top + zone) : d.clientY > rect.bottom - zone ? d.clientY - (rect.bottom - zone) : 0;
  if (depth) {
    d.held += dt;
    const p = Math.min(1, Math.abs(depth) / zone);
    // Gentle at the edge, quick deep in the zone, and it keeps accelerating while held for long lists.
    const speed = (2 + 28 * p * p) * Math.min(4, 1 + d.held / 60) * dt;
    const before = d.scroller.scrollTop;
    d.scroller.scrollTop += Math.sign(depth) * speed;
    if (d.scroller.scrollTop !== before) layoutDrag();
  } else d.held = 0;
  d.raf = requestAnimationFrame(dragFrame);
}
function endDrag(/** @type {boolean} */ commit) {
  cancelPress();
  const d = drag;
  if (!d) return;
  dragEndedAt = performance.now(); // the click that follows a drop must not open the chat
  cancelAnimationFrame(d.raf);
  try { d.li.releasePointerCapture(d.pointerId); } catch { /* already released */ }
  const to = commit ? d.to : d.from;
  // Settle the row into its gap, then re-render in the new order.
  let settle = 0;
  if (to > d.from) for (let i = d.from + 1; i <= to; i++) settle += d.heights[i];
  else for (let i = to; i < d.from; i++) settle -= d.heights[i];
  if (!commit) d.items.forEach((/** @type {HTMLElement} */ x) => { if (x !== d.li) x.style.transform = ''; });
  d.li.classList.add('settling');
  d.li.style.transform = `translateY(${settle}px)`;
  const done = () => {
    drag = null;
    d.slot.remove();
    $('#results').classList.remove('dragging');
    if (to !== d.from) {
      const ids = d.items.map((/** @type {HTMLElement} */ x) => /** @type {HTMLElement} */ (x.querySelector('.row')).dataset.id);
      const [id] = ids.splice(d.from, 1);
      ids.splice(to, 0, id);
      placeStar(id, ids);
    }
    renderLibrary();
  };
  matchMedia('(prefers-reduced-motion: reduce)').matches ? done() : setTimeout(done, 170);
}
/** Keyboard: Alt+↑/↓ on a focused row moves the chat one place. */
function nudgeStar(/** @type {string} */ id, /** @type {number} */ step) {
  const ids = $$('#results .row').map((r) => /** @type {string} */ (r.dataset.id));
  const k = ids.indexOf(id);
  const to = Math.max(0, Math.min(ids.length - 1, k + step));
  if (to === k) return;
  ids.splice(k, 1);
  ids.splice(to, 0, id);
  placeStar(id, ids);
  renderLibrary();
  /** @type {HTMLElement | null} */ ($(`#results .row[data-id="${CSS.escape(id)}"]`))?.focus();
}

// ------------------------------------------------------------------ listen
/** Listen view: a plain article for Edge Read Aloud. scope: one (this response) | from (here to the end). */
function openListen(/** @type {string} */ id, /** @type {string} */ scope, /** @type {number} */ i = 0) {
  const r = modeOf(id).r ? 1 : 0;
  openListenUrl(`listen.html#c=${encodeURIComponent(id)}&s=${scope}&m=${i}&p=${prefs.listenPrompts ? 1 : 0}&r=${r}`);
}
/** Navigate in place (Back returns to the same paragraph). */
function openListenUrl(/** @type {string} */ url) {
  if (S.cur) savePos(S.cur);
  flushStates();
  location.assign(url);
}

// ------------------------------------------------------------------ library
function bindRowSwipes(/** @type {HTMLElement} */ list) {
  /** @type {{ row: HTMLElement, id: number, x: number, y: number } | null} */
  let swipe = null;
  let suppressClick = false;
  const threshold = 72;
  list.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary) return;
    suppressClick = false;
    const row = /** @type {HTMLElement} */ (e.target).closest('.row');
    swipe = e.pointerType === 'touch' && row instanceof HTMLElement && !drag
      ? { row, id: e.pointerId, x: e.clientX, y: e.clientY } : null;
  });
  list.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id || !swipe.row.isConnected) return;
    if (drag) { swipe = null; return; }
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (!suppressClick) {
      if (Math.hypot(dx, dy) < 12) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.5) { swipe = null; return; }
      suppressClick = true; // a horizontal drag must never open the row, even below the commit threshold
    }
    swipe.row.dataset.swipeAction = dx >= 0 ? 'Mark read' : 'Mark unread';
    swipe.row.classList.toggle('swipe-ready', Math.abs(dx) >= threshold && Math.abs(dx) >= Math.abs(dy) * 1.5);
  });
  const finish = (/** @type {PointerEvent} */ e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const { row, x, y } = swipe;
    swipe = null;
    delete row.dataset.swipeAction;
    row.classList.remove('swipe-ready');
    const dx = e.clientX - x, dy = e.clientY - y;
    if (e.type === 'pointerup' && suppressClick && row.isConnected && row.dataset.id &&
        Math.abs(dx) >= threshold && Math.abs(dx) >= Math.abs(dy) * 1.5) {
      markRead(row.dataset.id, dx > 0);
    }
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) list.addEventListener(type, finish);
  list.addEventListener('click', (e) => {
    if (!suppressClick || !e.detail) return;
    suppressClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

let libTimer = 0;
function scheduleLibrary() {
  clearTimeout(libTimer);
  libTimer = setTimeout(renderLibrary, 60);
}

function focusChatMenu(/** @type {string} */ id) {
  if (!$('#library').getClientRects().length) return;
  const menu = $(`#results .chat-menu[data-id="${CSS.escape(id)}"]`);
  // On desktop the menu button shows only while its row has hover or focus: focus the row first to reveal it.
  menu?.closest('li')?.querySelector('.row')?.focus({ preventScroll: true });
  (menu ?? $('button[data-f][aria-pressed="true"]')).focus({ preventScroll: true });
}

function filterFn(/** @type {string} */ f) {
  switch (f) {
    case 'unread': return (/** @type {any} */ e) => unreadOf(e) > 0;
    case 'starred': return (/** @type {any} */ e) => isStarred(e.id);
    case 'highlights': return (/** @type {any} */ e) => field(e.id, 'highlights')?.length > 0;
    case 'offline': return (/** @type {any} */ e) => S.cached.has(e.id);
    case 'chatgpt': case 'claude': return (/** @type {any} */ e) => e.source === f;
    default: return null;
  }
}
const SORTS = {
  manual: byStarKey, // "Your order": Starred only
  relevance: (/** @type {any} */ a, /** @type {any} */ b) => updatedAt(b) - updatedAt(a), // without a query
  updated: (/** @type {any} */ a, /** @type {any} */ b) => updatedAt(b) - updatedAt(a),
  opened: (/** @type {any} */ a, /** @type {any} */ b) => (field(b.id, 'opened') ?? 0) - (field(a.id, 'opened') ?? 0) || updatedAt(b) - updatedAt(a),
  name: (/** @type {any} */ a, /** @type {any} */ b) => (a.title || a.file).localeCompare(b.title || b.file),
  size: (/** @type {any} */ a, /** @type {any} */ b) => b.size - a.size,
  n: (/** @type {any} */ a, /** @type {any} */ b) => b.n - a.n,
};

/** Filters: the chips, plus "offline", which is a toggle in the status footer. */
const FILTERS = ['all', 'starred', 'unread', 'highlights', 'offline', 'chatgpt', 'claude'];
const currentFilter = () => S.filter;
function setFilter(/** @type {string} */ f) {
  S.filter = FILTERS.includes(f) ? f : 'all';
  for (const b of $$('button[data-f]')) b.setAttribute('aria-pressed', String(b.dataset.f === S.filter));
  const own = /** @type {HTMLOptionElement} */ ($('#sort option[value="manual"]'));
  own.hidden = own.disabled = S.filter !== 'starred'; // disabled too: Safari shows hidden options
  setSort(S.sorts[sortView()]);
}
const sortView = () => (S.filter === 'starred' ? 'starred' : 'rest');
const defaultSort = () => (S.filter === 'starred' ? 'manual' : 'updated');
/** Set the current view's sort; anything it doesn't offer means its default. */
function setSort(/** @type {string | null} */ sort) {
  const ok = sort && Object.hasOwn(SORTS, sort) && (sort !== 'manual' || S.filter === 'starred');
  /** @type {HTMLSelectElement} */ ($('#sort')).value = S.sorts[sortView()] = ok ? sort : defaultSort();
}
/** Apply a filter. In the library it stays in the URL; elsewhere, `show` opens the library (keys), else it filters in place. */
function applyFilter(/** @type {string} */ f, show = false) {
  setFilter(f);
  S.shown = PAGE;
  if (S.route === 'library') { renderLibrary(); history.replaceState(null, '', libraryUrl()); }
  else if (show) location.hash = libraryUrl();
  else renderLibrary();
}

/** Fuzzy search; narrows from the previous results while the query only grows (type-ahead). */
function searchIndices(/** @type {string} */ q) {
  const prev = S.lastQuery;
  let pool = S.prepared, map = null;
  if (prev.hits && prev.q && q.startsWith(prev.q) && q.split(/\s+/).length === prev.q.split(/\s+/).length) {
    map = prev.hits;
    pool = prev.hits.map((i) => S.prepared[i]);
  }
  const tb = map ? map.map((i) => S.tiebreak[i]) : S.tiebreak;
  const hits = search(q, pool, tb).map(({ i }) => (map ? map[i] : i));
  S.lastQuery = { q, hits };
  return hits;
}

function renderLibrary() {
  if (drag) return; // endDrag re-renders
  const t0 = performance.now();
  const q = /** @type {HTMLInputElement} */ ($('#q')).value.trim();
  const f = currentFilter();
  const sortEl = /** @type {HTMLSelectElement} */ ($('#sort'));
  const sort = sortEl.value;
  // Your order without a search is draggable, so it shows all of the list.
  const manual = sort === 'manual' && !q;
  sortEl.title = manual ? 'Your order: drag a chat to move it' : '';
  $('#results').classList.toggle('manual', manual);
  const keep = filterFn(f);
  const order = SORTS[/** @type {keyof typeof SORTS} */ (sort)] ?? SORTS.updated;
  // Typed words are title fragments (any order), shown in the chosen sort. "Relevance" ranks fuzzily, and
  // fuzzy ranking is also the fallback when no title contains every fragment (typos, scattered initials).
  let list, fuzzy = false;
  if (!q) list = [...S.entries].sort(order);
  else if (sort === 'relevance') { list = searchIndices(q).map((i) => S.entries[i]); fuzzy = true; }
  else {
    const hits = exact(q, S.prepared);
    if (hits.length) list = hits.map((i) => S.entries[i]).sort(order);
    else { list = searchIndices(q).map((i) => S.entries[i]); fuzzy = true; }
  }
  if (keep) list = list.filter(keep);
  S.list = list.map((e) => e.id);
  const at = S.list.indexOf(S.cur?.id ?? '');
  if (at >= 0) S.listAt = at;
  const shown = manual ? list : list.slice(0, S.shown);
  const curId = S.cur?.id;
  const note = q && fuzzy && sort !== 'relevance' && list.length
    ? `<li class="note">No title contains all of those words. Closest matches:</li>` : '';
  const menuId = document.activeElement?.matches('#results .chat-menu') ? /** @type {HTMLElement} */ (document.activeElement).dataset.id : null;
  $('#results').innerHTML = note + shown.map((e, k) => rowHtml(e, q, fuzzy, k === 0 && q ? ' sel' : '', e.id === curId)).join('') ||
    `<li class="empty">${S.entries.length ? 'No matches.' : 'Loading the index…'}</li>`;
  if (menuId) focusChatMenu(menuId);
  /** @type {HTMLButtonElement} */ ($('#more-results')).hidden = manual || list.length <= S.shown;
  $('#more-results').textContent = `Show more (${fmt(list.length - S.shown)})`;
  for (const b of $$('#filters button')) {
    const fn = filterFn(b.dataset.f ?? '');
    /** @type {HTMLElement} */ ($('.count', b)).textContent = fmt(fn ? S.entries.filter(fn).length : S.entries.length);
  }
  // Unread: catch up in bulk. Acts on what's listed, so a search narrows it.
  const unread = f === 'unread' ? list.map((e) => e.id) : [];
  $('#list-actions').hidden = !unread.length;
  $('#mark-all-read').textContent = `Mark ${unread.length === 1 ? '1 chat' : `all ${fmt(unread.length)}`} read`;
  /** @type {HTMLButtonElement} */ ($('#mark-all-read')).onclick = () => markAllRead(unread);
  document.body.dataset.searchMs = (performance.now() - t0).toFixed(1);
}

/** Escape text, wrapping the characters at `hits` (UTF-16 positions) in <b>. */
function markHits(/** @type {string} */ text, /** @type {Set<number>} */ hits) {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const on = hits.has(i);
    let j = i + 1;
    while (j < text.length && hits.has(j) === on) j++;
    out += on ? `<b>${escapeHtml(text.slice(i, j))}</b>` : escapeHtml(text.slice(i, j));
    i = j;
  }
  return out;
}

/** A library row. The source is the row's tint (and its tooltip); star and menu appear on hover where there is one. */
function rowHtml(/** @type {any} */ e, /** @type {string} */ q, /** @type {boolean} */ fuzzy, /** @type {string} */ sel, /** @type {boolean} */ current, opened = false) {
  const title = e.title || e.file;
  const t = !q ? escapeHtml(title) : markHits(title, fuzzy ? new Set(highlights(q, prepare([title])[0])) : exactHighlights(q, title));
  const unread = unreadOf(e);
  const r = field(e.id, 'read');
  const progress = r && e.n > 1 ? `<progress max="${e.n}" value="${Math.min(e.n, (r.u ?? -1) + 1)}"></progress>` : '';
  const starred = isStarred(e.id);
  const flags = (S.cached.has(e.id) ? `<span title="Available offline">⬇</span>` : '') +
    (field(e.id, 'highlights')?.length ? `<span class="flag" title="Has highlights">${icon('highlighter')}</span>` : '');
  const star = `<button class="star${starred ? ' on' : ''}" data-id="${escapeHtml(e.id)}" aria-pressed="${starred}" title="${starred ? 'Unstar' : 'Star (keeps it offline)'}" aria-label="Star"><svg class="i"><use href="icons.svg#star"/></svg></button>`;
  const menu = opened ? '' : `<button class="icon-btn chat-menu" data-id="${escapeHtml(e.id)}" title="Chat actions" aria-label="Actions for ${escapeHtml(title)}" aria-haspopup="dialog">${icon('ellipsis-vertical')}</button>`;
  return `<li class="src-${e.source}"><a class="row${unread ? ' unread' : ''}${sel}${current ? ' current' : ''}" href="#/c/${encodeURIComponent(e.id)}" data-id="${escapeHtml(e.id)}" title="${srcName(e.source)}" draggable="false">` +
    `<span class="t">${t}</span>` + (unread ? `<span class="badge" title="${unread} unread message${unread > 1 ? 's' : ''}">${unread}</span>` : '') +
    `<span class="m"><span>${opened ? `read ${rel(field(e.id, 'opened'))}` : rel(updatedAt(e))}</span><span>${e.n} msg${e.n > 1 ? 's' : ''}</span><span>${bytes(e.size)}</span>${flags}</span>${progress}</a>` +
    `<span class="acts">${star}${menu}</span></li>`;
}

function renderStatus() {
  const hosts = S.meta.hosts ?? [];
  const parts = hosts.map((/** @type {any} */ h) =>
    `<span class="${h.ok ? 'ok' : 'down'}" title="${escapeHtml(h.error || `${h.count} files`)}">${escapeHtml(h.name)}${h.ok ? '' : ' offline'}</span>`);
  parts.push(`<span>${navigator.onLine ? `index ${rel(S.meta.fetched) || 'never'}` : 'offline: showing cached'}</span>`);
  parts.push(`<span>${S.syncFails > 0 ? 'sync retrying' : S.lastSync ? `synced ${rel(S.lastSync)}` : 'not synced yet'}</span>`);
  parts.push(`<button data-f="offline" aria-pressed="${S.filter === 'offline'}" title="Show only chats cached on this device">⬇ ${fmt(S.cached.size)} offline</button>`);
  $('#lib-status').innerHTML = parts.join('');
}

function renderFreshness() {
  const view = S.cur;
  if (!view || S.route !== 'conv') return;
  const m = view.model;
  const e = S.byId.get(view.id);
  const bits = [`${escapeHtml(m.host || 'cache')} copy`, `updated ${rel(e ? updatedAt(e) : m.mtime)}`];
  if (!navigator.onLine) bits.push(`<span class="warn">offline · cached ${rel(m.fetched)}</span>`);
  else bits.push(`checked ${rel(m.checked)}`);
  if (e && e.mtime > m.mtime) bits.push(`<span class="warn">newer version on ${escapeHtml(e.host)} not loaded yet</span>`);
  if (m.older) bits.push(`<span class="warn">${escapeHtml(m.older.host)} has an older copy; kept the newer cached one</span>`);
  if (m.stale) bits.push(`<span class="warn">primary unavailable: fallback copy may be older</span>`);
  if (m.error) bits.push(`<span class="warn">refresh failed</span>`);
  $('#freshness').innerHTML = bits.join(' · ');
}

/**
 * Recently opened chats, most recent first (S.recent[0] is usually the current one).
 * Shown in a sheet, not a tab strip: a list I open and read before tapping can reorder freely
 * (like Alt+Tab); a strip I tap by position can't.
 */
function renderRecent() {
  const recent = S.entries.filter((e) => field(e.id, 'opened')).sort((a, b) => field(b.id, 'opened') - field(a.id, 'opened')).slice(0, 13);
  S.recent = recent.map((e) => e.id);
  $('#recent-btn').classList.toggle('dot', recent.some((e) => e.id !== S.cur?.id && unreadOf(e) > 0));
}

function openRecent(focus = false) {
  const list = S.recent.filter((id) => id !== S.cur?.id).slice(0, 12).map((id) => S.byId.get(id)).filter(Boolean);
  $('#recent-list').innerHTML = list.map((e) => rowHtml(e, '', false, '', false, true)).join('') ||
    '<li class="empty">Chats you open appear here.</li>';
  /** @type {HTMLDialogElement} */ ($('#recent-dialog')).showModal();
  if (focus) /** @type {HTMLElement | null} */ ($('#recent-list .row'))?.focus(); // keyboard: Enter flips back
}

// ------------------------------------------------------------------ feed (all unread, across agents)
async function showFeed(/** @type {number} */ hours) {
  const since = hours ? now() - hours * 3600e3 : 0;
  const list = S.entries.filter((e) => unreadOf(e) > 0 && updatedAt(e) >= since).sort((a, b) => updatedAt(a) - updatedAt(b));
  for (const v of S.views.values()) v.el.hidden = true;
  $$('#views > .feed').forEach((el) => el.remove());
  S.cur = null;
  document.body.classList.add('has-conv');
  $('#conv-title').textContent = 'Unread feed';
  $('#cur-prompt').textContent = '';
  $('#freshness').textContent = '';
  const el = document.createElement('div');
  el.className = 'conv feed';
  const windows = [[24, '24 h'], [72, '3 days'], [168, 'week'], [0, 'all']];
  el.innerHTML = `<header class="feed-head"><h1>Unread feed</h1><p class="conv-meta">${list.length} chats with unread messages, oldest first</p></header>` +
    `<div class="feed-actions">${windows.map(([h, l]) => `<a class="btn${h === hours ? ' primary' : ''}" href="#/feed?h=${h}">${l}</a>`).join('')}` +
    `<button class="btn" data-act="feed-listen">${icon('headphones')} Listen to all</button><button class="btn" data-act="feed-read">${icon('check-check')} Mark all read</button></div>`;
  $('#views').append(el);
  window.scrollTo({ top: 0, behavior: 'instant' });
  for (const e of list) {
    let model;
    try { model = await loadModel(e.id); } catch { continue; }
    if (S.route !== 'feed') return;
    const from = (field(e.id, 'read')?.u ?? -1) + 1;
    const replies = replyWordsFor(model.msgs);
    const sec = document.createElement('section');
    sec.className = `feed-conv src-${e.source}`;
    sec.dataset.id = e.id;
    sec.innerHTML = `<h2><a href="#/c/${encodeURIComponent(e.id)}?m=${from}">${escapeHtml(e.title || e.file)}</a></h2>` +
      `<p class="conv-meta"><span>${srcName(e.source)}</span><span>updated ${rel(updatedAt(e))}</span><span>${model.msgs.length - from} new</span>` +
      `<button class="text-btn" data-act="feed-read-one">Mark read</button></p>` +
      model.msgs.slice(from).map((m, k) => msgHtml(m, from + k, model, replies[from + k])).join('');
    for (const m of $$('.msg', sec)) {
      const msg = model.msgs[Number(m.dataset.i)];
      m.classList.toggle('open', msg.role !== 'user');
      m.id = ''; // ids are per-conversation; avoid duplicates across sections
    }
    el.append(sec);
  }
  if (!list.length) el.insertAdjacentHTML('beforeend', '<p class="empty">Nothing unread. 🎉</p>');
}

// ------------------------------------------------------------------ highlights: list, export
function highlightGroups() {
  const groups = [];
  for (const rec of S.states.values()) {
    const items = [...(rec.f.highlights?.v ?? [])].sort((a, b) => a.m - b.m || a.t - b.t);
    if (items.length) groups.push({ id: rec.id, e: S.byId.get(rec.id), items, t: Math.max(...items.map((x) => x.t)) });
  }
  return groups.sort((a, b) => b.t - a.t);
}

function highlightsMarkdown() {
  const lines = [`# Highlights`, '', `_Exported ${new Date().toISOString().slice(0, 10)} from Chats_`, ''];
  for (const g of highlightGroups()) {
    const title = g.e?.title ?? g.id;
    lines.push(`## ${title}`, '', `${srcName(g.e?.source ?? '')}${g.e?.url ? ` · [original](${g.e.url})` : ''} · [viewer](${location.origin}/chats/#/c/${g.id})`, '');
    for (const it of g.items) {
      const where = `[message ${it.m + 1}](${deepLink(g.id, it.m)}) · ${new Date(it.t).toISOString().slice(0, 10)}`;
      lines.push(...it.q.trim().split('\n').map((/** @type {string} */ l) => `> ${l}`), '', `— ${where}`, '');
    }
  }
  return lines.join('\n');
}

function showHighlights() {
  for (const v of S.views.values()) v.el.hidden = true;
  $$('#views > .feed').forEach((el) => el.remove());
  S.cur = null;
  document.body.classList.add('has-conv');
  $('#conv-title').textContent = 'Highlights';
  $('#cur-prompt').textContent = '';
  $('#freshness').textContent = '';
  const groups = highlightGroups();
  const el = document.createElement('div');
  el.className = 'conv feed';
  el.innerHTML = `<header class="feed-head"><h1>Highlights</h1><p class="conv-meta">${groups.reduce((a, g) => a + g.items.length, 0)} highlights in ${groups.length} chats. Select text in a chat to add one.</p></header>` +
    `<div class="feed-actions"><button class="btn primary" data-act="hl-copy">${icon('copy')} Copy as Markdown</button>` +
    `<button class="btn" data-act="hl-download">${icon('download')} Download .md</button></div>` +
    groups.map((g) => `<section class="feed-conv src-${g.e?.source ?? ''}"><h2><a href="#/c/${encodeURIComponent(g.id)}">${escapeHtml(g.e?.title ?? g.id)}</a></h2>` +
      g.items.map((it) => `<div class="hl-item"><blockquote>${escapeHtml(it.q)}</blockquote>` +
        `<p class="where"><a href="#/c/${encodeURIComponent(g.id)}?m=${it.m}">message ${it.m + 1}</a><span>${rel(it.t)}</span>` +
        `<button class="text-btn" data-act="hl-del" data-id="${escapeHtml(g.id)}" data-t="${it.t}">Remove</button></p></div>`).join('') +
      `</section>`).join('');
  $('#views').append(el);
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// ------------------------------------------------------------------ prompts navigator
function openPrompts() {
  const view = S.cur;
  if (!view) return;
  const cur = currentAnchor(view)?.m ?? 0;
  const replies = replyWordsFor(view.model.msgs);
  let current = -1;
  for (const u of view.userIdx) if (u <= cur) current = u;
  $('#prompt-list').innerHTML = view.userIdx.map((i, n) =>
    `<li class="${i === current ? 'current' : ''}${i > view.upto ? ' unread' : ''}"><button data-i="${i}">` +
    `<span class="pn">${n + 1}</span><span class="pt">${escapeHtml(view.model.msgs[i].preview || '(empty)')}</span>` +
    `<span class="pm">${minutes(replies[i])}</span></button></li>`).join('');
  const dlg = /** @type {HTMLDialogElement} */ ($('#prompts-dialog'));
  dlg.showModal();
  $('#prompt-list .current')?.scrollIntoView({ block: 'center' });
}

function stepPrompt(/** @type {number} */ dir) {
  const view = S.cur;
  if (!view) return;
  const a = currentAnchor(view);
  const i = a?.m ?? 0;
  let target;
  if (dir > 0) target = view.userIdx.find((u) => u > i);
  else {
    const el = $(`#m${i}`, view.el);
    const atTop = el && view.model.msgs[i].role === 'user' && Math.abs(el.getBoundingClientRect().top - barHeight()) < 60;
    target = [...view.userIdx].reverse().find((u) => (atTop ? u < i : u <= i));
  }
  if (target === undefined) return toast(dir > 0 ? 'Last prompt' : 'First prompt');
  jumpTo(view, target);
}

/** Open the previous/next chat in the library's current order. */
function stepChat(/** @type {number} */ dir) {
  const at = S.list.indexOf(S.cur?.id ?? '');
  // Not listed (the filter dropped it): the chat after it has slid into its old place.
  const k = at >= 0 ? at + dir : dir > 0 ? S.listAt : S.listAt - 1;
  const id = S.list[k];
  if (!id) return toast(dir > 0 ? 'Last chat' : 'First chat');
  S.listAt = k;
  location.hash = `#/c/${encodeURIComponent(id)}`;
}

// ------------------------------------------------------------------ routing
let indexChecked = false; // whether this page has asked the server for the index yet
const routeId = () => decodeURIComponent(/^#\/c\/([^?]+)/.exec(location.hash)?.[1] ?? '');
function route() {
  const hash = location.hash || '#/';
  const params = new URLSearchParams(hash.split('?')[1] ?? '');
  hidePill();
  // #/f/<source>/<file>: a chat named by its file (links from Swipe cards). Resolved once the index has it.
  const file = /^#\/f\/([^/?]+)\/([^?]+)/.exec(hash);
  if (file) {
    const [source, name] = [file[1], file[2]].map(decodeURIComponent);
    const e = S.entries.find((x) => x.source === source && x.file === name);
    if (e) history.replaceState(null, '', `#/c/${encodeURIComponent(e.id)}`);
    else if (indexChecked || !navigator.onLine) history.replaceState(null, '', `#/?q=${encodeURIComponent(name.replace(/\.md$/, ''))}`);
    else return; // a chat newer than the cached index: refreshIndex() routes again once it has checked
    return route();
  }
  if (hash.startsWith('#/c/')) {
    S.route = 'conv';
    document.body.classList.remove('lib-open');
    const m = params.get('m');
    openConv(routeId(), m !== null ? { m: Number(m) } : {});
  } else if (hash.startsWith('#/feed')) {
    S.route = 'feed';
    document.body.classList.remove('lib-open');
    showFeed(Number(params.get('h') ?? 24));
  } else if (hash.startsWith('#/highlights')) {
    S.route = 'highlights';
    document.body.classList.remove('lib-open');
    showHighlights();
  } else {
    S.route = 'library';
    if (S.cur) savePos(S.cur);
    document.body.classList.add('lib-open');
    /** @type {HTMLInputElement} */ ($('#q')).value = params.get('q') ?? '';
    setFilter(params.get('f') ?? 'all');
    setSort(params.get('sort'));
    S.shown = PAGE;
    renderLibrary();
  }
}
function libraryUrl() {
  const p = new URLSearchParams();
  const q = /** @type {HTMLInputElement} */ ($('#q')).value.trim();
  if (q) p.set('q', q);
  const sort = /** @type {HTMLSelectElement} */ ($('#sort')).value;
  if (sort !== defaultSort()) p.set('sort', sort);
  const f = currentFilter();
  if (f !== 'all') p.set('f', f);
  return `#/${p.size ? '?' + p : ''}`;
}
function showLibrary() {
  if (S.route !== 'library') location.hash = libraryUrl();
  setTimeout(() => { $('#q').focus(); /** @type {HTMLInputElement} */ ($('#q')).select(); }, 30);
}

const toggleStarredFilter = () => applyFilter(currentFilter() === 'starred' ? 'all' : 'starred', true);

// ------------------------------------------------------------------ settings
function applyPrefs() {
  const r = document.documentElement;
  prefs.theme = window.theme.set(prefs.theme);
  r.style.setProperty('--font-size', `${prefs.font}px`);
  r.style.setProperty('--leading', String(prefs.leading));
  r.style.setProperty('--measure', `${prefs.measure}ch`);
  r.style.setProperty('--clamp', String(prefs.clamp));
  const { theme, ...reading } = prefs;
  localStorage.setItem('acv-prefs', JSON.stringify(reading));
}
function openSettings() {
  const form = /** @type {HTMLFormElement} */ ($('#settings'));
  for (const [k, v] of Object.entries(prefs)) {
    const el = form.elements.namedItem(k);
    if (el instanceof RadioNodeList) el.value = String(v);
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!v;
    else if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) el.value = String(v);
  }
  showOutputs(form);
  $('#device-name-current').textContent = deviceName() || 'Not named';
  /** @type {HTMLDialogElement} */ ($('#settings-dialog')).showModal();
}
function showOutputs(/** @type {HTMLFormElement} */ form) {
  const out = (/** @type {string} */ n, /** @type {string} */ v) => { const o = form.elements.namedItem(n); if (o instanceof HTMLOutputElement) o.value = v; };
  out('fontOut', `${prefs.font}px`); out('leadingOut', String(prefs.leading)); out('measureOut', `${prefs.measure} chars`); out('clampOut', `${prefs.clamp} lines`);
}

// ------------------------------------------------------------------ offline cache maintenance
async function evict() {
  const cutoff = now() - CONTENT_TTL;
  for (const [id, c] of S.cached) {
    if (c.accessed < cutoff && !isStarred(id) && !S.views.has(id)) { await db.del('convs', id); await db.del('raw', id); S.cached.delete(id); }
  }
}

let prefetching = false;
/** Keep likely-next chats offline: starred, recently opened, recently updated + unread. */
async function prefetch() {
  if (prefetching || !navigator.onLine || /** @type {any} */ (navigator).connection?.saveData) return;
  prefetching = true;
  try {
    const opened = S.entries.filter((e) => field(e.id, 'opened') > now() - 14 * DAY).sort((a, b) => field(b.id, 'opened') - field(a.id, 'opened')).slice(0, 8);
    const fresh = S.entries.filter((e) => unreadOf(e) > 0 && updatedAt(e) > now() - 3 * DAY).sort((a, b) => updatedAt(b) - updatedAt(a)).slice(0, 10);
    const starred = S.entries.filter((e) => isStarred(e.id));
    const want = [...new Map([...starred, ...opened, ...fresh].map((e) => [e.id, e])).values()]
      .filter((e) => (S.cached.get(e.id)?.mtime ?? -1) < e.mtime && !S.views.has(e.id));
    for (const e of want) {
      await new Promise((r) => ('requestIdleCallback' in window ? requestIdleCallback(r, { timeout: 2000 }) : setTimeout(r, 200)));
      const cached = await db.get('convs', e.id);
      await fetchConv(e.id, cached).catch((err) => console.warn('prefetch', e.id, err));
    }
    if (want.length) scheduleLibrary();
  } finally { prefetching = false; }
}

// ------------------------------------------------------------------ events
function bind() {
  addEventListener('hashchange', route);
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', onResize);
  addEventListener('online', () => { refreshIndex(); syncNow(); });
  addEventListener('offline', () => { renderStatus(); renderFreshness(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (S.cur) savePos(S.cur); flushStates(); syncNow(); }
    else { refreshIndex(); syncNow(); }
  });
  addEventListener('pagehide', () => { if (S.cur) savePos(S.cur); flushStates(); });
  setInterval(() => { if (document.visibilityState === 'visible') { refreshIndex(); syncNow(); } }, 60e3);

  // Library
  $('#q').addEventListener('input', () => { S.shown = PAGE; renderLibrary(); history.replaceState(null, '', S.route === 'library' ? libraryUrl() : location.hash); });
  $('#q').addEventListener('keydown', (e) => {
    const rows = $$('#results .row');
    const k = rows.findIndex((r) => r.classList.contains('sel'));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.max(0, Math.min(rows.length - 1, k + (e.key === 'ArrowDown' ? 1 : -1)));
      rows[k]?.classList.remove('sel');
      rows[next]?.classList.add('sel');
      rows[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      const row = rows[Math.max(0, k)];
      if (row) location.hash = `#/c/${row.dataset.id}`;
    } else if (e.key === 'Escape') {
      /** @type {HTMLInputElement} */ (e.target).blur();
      if (S.cur && S.route === 'library') history.back();
    }
  });
  $('#sort').addEventListener('change', (e) => { setSort(/** @type {HTMLSelectElement} */ (e.target).value); S.shown = PAGE; renderLibrary(); history.replaceState(null, '', S.route === 'library' ? libraryUrl() : location.hash); });
  // A mouse wheel scrolls the chip row sideways (it has no visible scrollbar).
  $('#filters').addEventListener('wheel', (e) => {
    const chips = /** @type {HTMLElement} */ (e.currentTarget);
    if (e.deltaX || !e.deltaY || chips.scrollWidth <= chips.clientWidth) return;
    e.preventDefault();
    chips.scrollLeft += e.deltaY;
  }, { passive: false });
  $('#filters').addEventListener('click', (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button');
    if (b?.dataset.f) applyFilter(b.dataset.f);
  });
  $('#lib-status').addEventListener('click', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('[data-f="offline"]')) applyFilter(currentFilter() === 'offline' ? 'all' : 'offline');
  });
  for (const list of [$('#results'), $('#recent-list')]) {
    list.addEventListener('click', (e) => {
      const b = /** @type {HTMLElement} */ (e.target).closest('.star');
      if (b instanceof HTMLElement && b.dataset.id) toggleStar(b.dataset.id);
    });
  }
  const results = $('#results');
  bindRowSwipes(results);
  results.addEventListener('click', (e) => {
    const button = /** @type {HTMLElement} */ (e.target).closest('.chat-menu');
    const entry = S.byId.get(button?.dataset.id ?? '');
    if (!entry) return;
    openSheet(entry.title || entry.file || 'Chat', [
      ...chatActions(entry.id, entry.source, S.views.get(entry.id)?.model.url || entry.url),
      ['headphones', 'Listen', () => openListen(entry.id, 'from')],
    ]);
    // The list can be rebuilt while the dialog is open, removing the original button.
    $('#sheet').addEventListener('close', () => focusChatMenu(entry.id), { once: true });
  });
  results.addEventListener('pointerdown', pressRow);
  results.addEventListener('pointermove', dragMove);
  results.addEventListener('pointerup', (e) => { if (drag?.pointerId === e.pointerId) endDrag(true); else cancelPress(); });
  results.addEventListener('pointercancel', (e) => { if (drag?.pointerId === e.pointerId) endDrag(false); else cancelPress(); });
  // While a finger holds a lifted row, the page must not scroll (touch-action can't change mid-gesture).
  results.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
  results.addEventListener('contextmenu', (e) => { if (drag || press) e.preventDefault(); });
  results.addEventListener('click', (e) => {
    if (performance.now() - dragEndedAt < 400) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  results.addEventListener('keydown', (e) => {
    const row = /** @type {HTMLElement} */ (e.target).closest('.row');
    if (drag && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endDrag(false); }
    else if (row instanceof HTMLElement && reorderable() && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault(); e.stopPropagation(); nudgeStar(row.dataset.id ?? '', e.key === 'ArrowUp' ? -1 : 1);
    }
  });
  $('#more-results').addEventListener('click', () => { S.shown += PAGE * 2; renderLibrary(); });
  $('#close-library').addEventListener('click', () => { if (S.cur) location.hash = `#/c/${S.cur.id}`; else document.body.classList.remove('lib-open'); });
  $('#open-settings').addEventListener('click', openSettings);
  window.addEventListener('device-name-changed', () => {
    $('#device-name-current').textContent = deviceName() || 'Not named';
  });
  $('#rename-device').addEventListener('click', async () => {
    const error = await openDeviceNameDialog();
    if (error instanceof Error) toast(`Device name unavailable: ${error.message}`);
    else $('#device-name-current').textContent = deviceName() || 'Not named';
  });
  $('#open-highlights').addEventListener('click', () => { location.hash = '#/highlights'; });

  // Reader chrome
  $('#show-library').addEventListener('click', showLibrary);
  $('#bar-title').addEventListener('click', openPrompts);
  $('#position').addEventListener('click', openPrompts);
  $('#modes').addEventListener('click', (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button');
    if (b?.dataset.mode) setMode(b.dataset.mode);
  });
  $('#conv-menu-btn').addEventListener('click', convMenu);
  $('#prev-prompt').addEventListener('click', () => stepPrompt(-1));
  $('#next-prompt').addEventListener('click', () => stepPrompt(1));
  $('#go-back').addEventListener('click', goBack);
  $('#listen-btn').addEventListener('click', () => {
    if (S.route === 'feed') return listenFeed();
    if (S.cur) openListen(S.cur.id, 'from', currentAnchor(S.cur)?.m ?? 0);
  });
  $('#recent-btn').addEventListener('click', () => openRecent());
  $('#recent-dialog').addEventListener('click', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('a')) /** @type {HTMLDialogElement} */ ($('#recent-dialog')).close();
  });
  $('#pill').addEventListener('click', () => {
    const pill = $('#pill');
    const view = S.views.get(pill.dataset.id ?? '');
    hidePill();
    if (view) jumpTo(view, Number(pill.dataset.i), { flash: true });
  });
  $('#prompt-list').addEventListener('click', (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button');
    if (!b || !S.cur) return;
    /** @type {HTMLDialogElement} */ ($('#prompts-dialog')).close();
    if (modeOf(S.cur.id).m === 'prompts') setMode('read');
    jumpTo(S.cur, Number(b.dataset.i), { flash: true });
  });
  for (const btn of $$('[data-close]')) btn.addEventListener('click', () => /** @type {HTMLDialogElement} */ (btn.closest('dialog')).close());

  // Messages: one delegated handler for every conversation (and the feed).
  $('#views').addEventListener('click', onViewsClick);
  // `toggle` doesn't bubble; capture it to lazily render and remember <details>.
  $('#views').addEventListener('toggle', (e) => {
    const d = /** @type {HTMLDetailsElement} */ (e.target);
    if (!(d instanceof HTMLDetailsElement) || !d.dataset.d) return;
    if (d.open) fillDetails(d);
    const view = S.cur;
    const msg = /** @type {HTMLElement | null} */ (d.closest('.msg'));
    if (!view || !msg || !view.el.contains(d)) return;
    const key = `${msg.dataset.i}.${d.dataset.d}`;
    const set = new Set(field(view.id, 'details') ?? []);
    if (d.open === set.has(key)) return;
    d.open ? set.add(key) : set.delete(key);
    setField(view.id, 'details', [...set]);
  }, true);

  // Selection → highlight / copy / link
  document.addEventListener('selectionchange', () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      const sel = getSelection();
      const node = sel?.anchorNode?.parentElement;
      $('#sel-bar').hidden = !sel || sel.isCollapsed || !node?.closest('#views .body');
    }, 150);
  });
  $('#sel-highlight').addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
  $('#sel-highlight').addEventListener('click', () => {
    const sel = getSelection();
    const msg = /** @type {HTMLElement | null} */ (sel?.anchorNode?.parentElement?.closest('.msg') ?? null);
    const view = S.cur;
    const q = sel?.toString().trim().slice(0, 4000);
    if (!sel || !msg || !view || !q) return;
    const list = [...(field(view.id, 'highlights') ?? []), { m: Number(msg.dataset.i), q, t: now() }];
    setField(view.id, 'highlights', list);
    applyHighlights(view);
    sel.removeAllRanges();
    toast('Highlighted');
  });
  $('#sel-copy').addEventListener('click', () => copy(getSelection()?.toString() ?? ''));
  $('#sel-link').addEventListener('click', () => {
    const msg = /** @type {HTMLElement | null} */ (getSelection()?.anchorNode?.parentElement?.closest('.msg') ?? null);
    if (msg && S.cur) copy(deepLink(S.cur.id, Number(msg.dataset.i)), 'Link copied');
  });

  // Settings
  $('#settings').addEventListener('input', (e) => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    const anchor = S.cur && currentAnchor(S.cur);
    /** @type {any} */ (prefs)[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
    applyPrefs();
    showOutputs(/** @type {HTMLFormElement} */ ($('#settings')));
    for (const v of S.views.values()) for (const m of v.el.getElementsByClassName('msg')) sizer.observe(m);
    if (anchor && S.cur) restoreAnchor(S.cur, anchor); // font/width changes must not lose my place
  });

  bindKeys();
}
let selTimer = 0;

function listenFeed() {
  const h = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('h') ?? 24);
  openListenUrl(`listen.html#feed=1&h=${h}&p=${prefs.listenPrompts ? 1 : 0}`);
}

async function onViewsClick(/** @type {MouseEvent} */ e) {
  const t = /** @type {HTMLElement} */ (e.target);
  const act = t.closest('[data-act]')?.getAttribute('data-act');
  const msg = /** @type {HTMLElement | null} */ (t.closest('.msg'));
  const view = S.cur;
  if (act === 'feed-listen') return listenFeed();
  if (act === 'feed-read') {
    for (const sec of $$('.feed-conv')) markRead(sec.dataset.id ?? '', true);
    return route();
  }
  if (act === 'feed-read-one') {
    const sec = /** @type {HTMLElement} */ (t.closest('.feed-conv'));
    markRead(sec.dataset.id ?? '', true);
    return sec.remove();
  }
  if (act === 'hl-copy') return copy(highlightsMarkdown(), 'Markdown copied');
  if (act === 'hl-download') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([highlightsMarkdown()], { type: 'text/markdown' }));
    a.download = `highlights-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    return setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  if (act === 'hl-del') {
    const b = /** @type {HTMLElement} */ (t.closest('[data-act]'));
    const id = b.dataset.id ?? '';
    setField(id, 'highlights', (field(id, 'highlights') ?? []).filter((/** @type {any} */ x) => String(x.t) !== b.dataset.t));
    const view = S.views.get(id);
    if (view) applyHighlights(view);
    return showHighlights();
  }
  if (!msg) return;
  const i = Number(msg.dataset.i);
  if (act === 'tag-copy') {
    // Copy a writing block or pasted <TAG> section as the Markdown it was written in.
    const btn = /** @type {HTMLElement} */ (t.closest('[data-act]'));
    const id = view?.el.contains(msg) ? view.id : /** @type {HTMLElement | null} */ (t.closest('.feed-conv'))?.dataset.id;
    if (!id) return;
    const model = await loadModel(id);
    const m = model.msgs[i];
    const md = tagMarkdown((await getRaw(id)).md[i], Number(btn.dataset.k), prepareFor(m.role, model.source));
    return md === undefined ? toast('Could not find this block') : copy(md, `${btn.closest('.tag')?.querySelector('.tag-name')?.textContent ?? 'Block'} copied`);
  }
  // Feed sections: simple local toggles, no persisted state.
  if (!view || !view.el.contains(msg)) {
    if (act === 'toggle' || act === 'more' || (!msg.classList.contains('open') && t.closest('.body') && !t.closest('a'))) msg.classList.toggle('open');
    return;
  }
  if (act === 'menu') return msgMenu(view, i);
  if (act === 'toggle' || act === 'more') return toggleMsg(view, i, !msg.classList.contains('open'));
  if (t.closest('a, details, summary, button')) return;
  if (t.closest('.body') && !msg.classList.contains('open')) {
    if (modeOf(view.id).m === 'prompts') { setMode('read'); return jumpTo(view, i); }
    toggleMsg(view, i, true);
  }
}

// Keyboard: VS Code-style quick open and recent-chat switching.
function bindKeys() {
  let switching = -1;
  const sw = $('#switcher');
  const showSwitcher = () => {
    sw.innerHTML = S.recent.map((id, k) => {
      const e = S.byId.get(id);
      return `<div role="option" aria-selected="${k === switching}"><span class="src src-${e?.source}">${badge(e?.source ?? '')}</span>${escapeHtml(e?.title ?? id)}</div>`;
    }).join('');
    sw.hidden = false;
  };
  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof Element && e.target.matches('input, textarea, select, [contenteditable]');
    if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'k')) { e.preventDefault(); return showLibrary(); }
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault();
      const n = S.recent.length;
      if (n < 2) return;
      switching = switching < 0 ? (e.shiftKey ? n - 1 : 1) : (switching + (e.shiftKey ? n - 1 : 1)) % n;
      return showSwitcher();
    }
    if (e.altKey && e.key === 'ArrowLeft' && S.cur?.back.length) { e.preventDefault(); return goBack(); }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    const keys = {
      '/': showLibrary, e: () => openRecent(true), c: () => S.cur && $('.conv-head a[href]', S.cur.el)?.click(),
      p: () => stepPrompt(-1), j: () => stepPrompt(-1), n: () => stepPrompt(1), k: () => stepPrompt(1),
      P: () => stepChat(-1), J: () => stepChat(-1), N: () => stepChat(1), K: () => stepChat(1),
      '*': toggleStarredFilter, b: goBack, s: () => setMode('scan'),
      x: () => setMode(modeOf(S.cur?.id ?? '').m, !modeOf(S.cur?.id ?? '').r), g: openPrompts,
      l: () => $('#listen-btn').click(), u: () => S.cur && markRead(S.cur.id, false), r: () => S.cur && markRead(S.cur.id, true),
      o: () => { const v = S.cur; const i = v && currentAnchor(v)?.m; if (v && i !== undefined) toggleMsg(v, i, !$(`#m${i}`, v.el)?.classList.contains('open')); },
      '?': () => /** @type {HTMLDialogElement} */ ($('#help-dialog')).showModal(),
      Escape: () => { if (S.route === 'library' && S.cur) history.back(); },
    };
    const fn = /** @type {any} */ (keys)[e.key];
    if (fn) { e.preventDefault(); fn(); }
  });
  document.addEventListener('keyup', (e) => {
    if (e.key !== 'Control' || switching < 0) return;
    const id = S.recent[switching];
    switching = -1;
    sw.hidden = true;
    if (id) location.hash = `#/c/${id}`;
  });
}

// ------------------------------------------------------------------ startup
async function start() {
  applyPrefs();
  void initializeDevice().then(() => {
    $('#device-name-current').textContent = deviceName() || 'Not named';
  });
  // The launcher is on the same host's default HTTPS port (the apps run on :8443).
  if (location.protocol === 'https:') /** @type {HTMLAnchorElement} */ ($('#home-link')).href = `https://${location.hostname}/`;
  bind();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/chats/sw.js').catch((e) => console.warn('sw', e));
    let reloading = !navigator.serviceWorker.controller; // first install: nothing to announce
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      toast('App updated. It will refresh next time you open it.', 4000);
    });
  }
  navigator.storage?.persist?.();
  const [entries, states, meta, sync, cached] = await Promise.all([
    db.getAll('index'), db.getAll('state'), db.get('meta', 'index'), db.get('meta', 'sync'),
    db.scan('convs', (v) => [v.id, { mtime: v.mtime, accessed: v.accessed }]),
  ]);
  setEntries(entries);
  S.states = new Map(states.map((s) => [s.id, s]));
  S.meta = meta ?? {};
  S.syncCursor = sync?.cursor ?? 0;
  S.cached = new Map(cached);
  renderRecent();
  renderStatus();
  route();
  if (!location.hash || location.hash === '#/') renderLibrary();
  // Staggered reveal on first paint only (app.css); later re-renders shouldn't animate.
  $('#results').classList.add('reveal');
  setTimeout(() => $('#results').classList.remove('reveal'), 1200);
  await refreshIndex();
  syncNow();
  setTimeout(evict, 5000);
}

// Exposed for tests and benchmarks (tests/e2e.mjs).
Object.assign(window, { acv: { S, checkForUpdate, prefs, applyPrefs, openConv, search: searchIndices, refreshIndex, syncNow, currentAnchor, restoreAnchor, field, setField, unreadOf, flushStates } });
start();

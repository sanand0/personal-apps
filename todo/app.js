import { db, empty, getJSON, history as fetchHistory, onRemoteSync, postJSON, readDrafts, searchArchive, sync, waitForChange, writeDrafts } from './sync.js';
import {
  addDays, byRelevance, daysBetween, displayText, dueState, filterSort, fmtDate, inState, isDeferred, isOpen, isoDate, keyOf, matches, newId, opId,
  parseMeta, project, ref, relDay, resultOf, retext, setResult, source, splitPrefix, STATES, withCaptureDate,
} from './model.js';
import { as, how, track } from './usage.js';
import { element, markdown, reference } from '/swipe/markdown.js';
import { deviceName, initializeDevice, openDeviceNameDialog } from '/shared/device.js';

const $ = (id) => document.getElementById(id);
const content = $('content');
const motion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const AGENT_NOTE = 'An agent tag on an accepted Queue task authorises low-risk work: research, drafts, tests and code on an isolated branch. Sending, publishing, deploying, merging, paying, deleting and mark changes always come back to you.';
let local = empty();
let items = [];
let selectedKey, openKey, editingKey, historyKey, histories = {};
let opened = null, openHow = '';  // the open task, for usage: since when, how far the page scrolled, how many changes
let syncError = '', syncTimer, backoff = 2000, toastTimer, toastUndo, deferRender = false;
const ghosts = new Map();       // key -> {afterKey, view, list}: changed this session, still shown where it was
const drafts = {};              // key -> unsaved text in an open task's editor (survives re-renders, reloads and crashes)
const bases = {};               // key -> the text that draft started from: saving merges with a change made elsewhere since
const typed = {};               // `key|field` -> {value, was}: unsaved text in a one-line box (result, reason, @tag)
const recoveryDrafts = {};
let newTask = null;             // {section, state, pre, result, at, from}: the task being added, open at the top of its list (key NEW)
const NEW = 'new';
let tallEditor = false;         // on a phone: the text box fills most of the screen, until this edit ends
const showMore = {};
const expandedDoneSubtasks = new Set();  // parent key -> show its completed/skipped subtasks inline in Open view
let filters = { state: 'open', tag: '', at: '' }, sort = 'manual', query = '', archive = { q: '', items: [] };
// Search has its own filters and sort: it starts over everything, best match first, and Queue's or Inbox's come back after it.
const SEARCH_ALL = { state: '', tag: '', at: '', sort: 'relevance' };
let searchBy = SEARCH_ALL;
function clearSearch() { query = ''; $('search').value = ''; searchBy = SEARCH_ALL; }
const registration = navigator.serviceWorker?.register('/todo/sw.js', { type: 'module' }).catch(() => null);
if (location.protocol === 'https:') $('home-link').href = `https://${location.hostname}/`;
const today = () => isoDate(new Date());

// ------------------------------------------------------------------ routing

function route() {
  const hash = location.hash.slice(2) || 'queue';
  const [path, qs] = hash.split('?');
  const [view, arg] = path.split('/');
  const params = new URLSearchParams(qs || '');
  // The Done tab became the State filter: old links (#/done, #/done?f=expired) open Queue in the matching state.
  if (view === 'done') return { view: 'queue', arg: '', params: new URLSearchParams({ s: { done: 'completed', all: 'completed' }[params.get('f')] || params.get('f') || 'completed' }) };
  return { view: view || 'queue', arg: arg ? decodeURIComponent(arg) : '', params };
}

function go(hash) {
  if (location.hash !== hash) location.hash = hash;
  else render();
}

addEventListener('hashchange', () => {
  const r = route();
  if (r.view === 't') return openTask(r.arg);
  track('view', { to: r.view, how: how() });
  // Choosing a view leaves search and resets the filters, unless the link names a state (#/queue?s=deferred).
  clearSearch();
  filters = { state: r.params.get('s') || 'open', tag: '', at: '' };
  render();
  content.focus({ preventScroll: true });
  scrollTo({ top: 0 });
});

function openTask(key) {
  const item = items.find((i) => keyOf(i) === key || i.id === key || i.key === key);
  if (!item) { toast('That task is not in @todo.md now'); return go('#/queue'); }
  openKey = selectedKey = keyOf(item);
  openHow = 'link';
  const parent = item.parent ? items.find((i) => keyOf(i) === item.parent) : null;
  // A finished subtask under an open parent opens right in context beneath its parent.
  if (parent && isOpen(parent) && !isDeferred(parent, today()) && !parent.expired && (item.state === 'x' || item.skip)) {
    expandedDoneSubtasks.add(keyOf(parent));
    filters = { state: 'open', tag: '', at: '' };
    history.replaceState(null, '', `#/${parent.section}`);
    render();
    requestAnimationFrame(() => focusTask(openKey, true));
    return;
  }
  // Open its list in the state that shows it.
  const state = item.expired ? 'expired' : item.skip ? 'skipped' : item.state === 'x' ? 'completed'
    : isDeferred(item, today()) ? 'deferred' : item.section === 'done' && item.state === '.' ? 'partial'
    : item.section === 'done' ? (parent?.skip ? 'skipped' : 'completed') : 'open';
  const view = item.section === 'done' ? 'queue' : item.section;
  filters = { state, tag: '', at: '' };
  history.replaceState(null, '', `#/${view}${state === 'open' ? '' : '?s=' + state}`);
  render();
  requestAnimationFrame(() => focusTask(openKey, true));
}

// ------------------------------------------------------------------ actions

async function save(update) {
  // A committed draft leaves the disk only once its operation is there, so a reload or a crash never loses it.
  saving++;
  try { local = await db((state) => update(state ?? empty())); } finally { saving--; }
  persistDrafts();
  render();
  scheduleSync(150);
}

const HOLD_TYPES = new Set(['state', 'skip', 'unskip']);
const REVERSE_MS = 5000;
const lastChange = new Map();  // task id -> its last state change on this device, to spot a quick reversal
const stateSig = (state, skip) => `${skip ? 'skip' : state}`;

function act(type, item, extra = {}, label) {
  const op = { id: opId(), type, time: new Date().toISOString(), ...extra };
  if (item) {
    // A task gets its durable ID the first time this app acts on it.
    if (!item.id) {
      const old = keyOf(item);
      item.id = newId();
      if (ghosts.has(old)) { ghosts.set(item.id, ghosts.get(old)); ghosts.delete(old); }
      for (const g of ghosts.values()) {
        if (g.afterKey === old) g.afterKey = item.id;
        if (g.fromParent === old) g.fromParent = item.id;
      }
      moveDrafts(old, item.id);
      if (openKey === old) openKey = item.id;
      if (opened?.key === old) opened.key = item.id;
      if (selectedKey === old) selectedKey = item.id;
      if (expandedDoneSubtasks.has(old)) { expandedDoneSubtasks.delete(old); expandedDoneSubtasks.add(item.id); }
      if (newTask?.parent === old) newTask.parent = item.id;
      if (newTask?.after === old) newTask.after = item.id;
      for (const child of items) if (child.parent === old) child.parent = item.id;
    }
    op.task = { ...ref(item, local.state?.rev), id: item.id };
  }
  track('op', { type, op: op.id, task: item?.id, how: how(), ...(opened && item && opened.key === item.id ? { open: Date.now() - opened.at } : {}) });
  if (opened && item && opened.key === item.id) opened.ops++;
  if (item && HOLD_TYPES.has(type)) {
    // State changes go out at once. Reversing one within 5 s sends a quiet undo instead: the server restores the line
    // exactly and neither shows in the history.
    const prev = stateSig(item.state, item.skip);
    const next = type === 'state' ? stateSig(op.to, false) : type === 'skip' ? 'skip' : stateSig(item.state, false);
    const last = lastChange.get(item.id);
    lastChange.delete(item.id);
    if (next !== prev && last && Date.now() - last.at < REVERSE_MS && last.prev === next) {
      const quiet = { id: opId(), type: 'undo', target: last.op.id, quiet: true, time: op.time, task: op.task, restore: last.before };
      void save((state) => ({ ...state, outbox: [...state.outbox, quiet], undo: state.undo.filter((u) => u.op !== last.op.id) }));
      if (label) toast('Reverted');
      track('revert', { type, task: item.id, ms: Date.now() - last.at, how: how() });
      return null;
    }
    if (next !== prev) lastChange.set(item.id, { op, prev, at: Date.now(),
      before: { state: item.state, skip: item.skip, reason: item.reason, section: item.section, done: item.done } });
  } else if (item) lastChange.delete(item.id);
  void save((state) => ({ ...state, outbox: [...state.outbox, op],
    undo: label ? [...state.undo, { op: op.id, task: op.task?.id, label, time: Date.now() }].slice(-20) : state.undo }));
  if (label) toast(label, op.id);
  return op;
}

async function undo(target) {
  const entry = target ? local.undo.find((u) => u.op === target) : local.undo.at(-1);
  if (!entry) return toast('Nothing to undo');
  // An undo operation: the outbox keeps their order, and the server refuses if the task changed since.
  const op = { id: opId(), type: 'undo', target: entry.op, time: new Date().toISOString() };
  track('undo', { label: entry.label, target: entry.op, age: Date.now() - entry.time, how: how() });
  await save((state) => ({ ...state, outbox: [...state.outbox, op], undo: state.undo.filter((u) => u.op !== entry.op) }));
  toast('Undone');
}

function clearGhost(key) {
  ghosts.delete(key);
  for (const [k, g] of ghosts) if (g.fromParent === key) ghosts.delete(k);
}

// Finishing, skipping or reopening never moves a task on screen: it stays where it was (a "ghost") until the
// view changes, the page reloads or Clear completed.
function complete(item) {
  const key = keyOf(item);
  const finished = item.state === 'x' || item.skip;
  rememberGhost(item, !finished);
  if (finished) {
    const gKey = item.id || key;
    for (const [k, g] of ghosts) if (g.fromParent === gKey) ghosts.delete(k);
    const ghost = ghosts.get(gKey);
    const spot = ghost?.moved && spotOf(item);  // you dragged it while done: it reopens where you put it
    // Unchecking right after checking goes back to the state it had (Started stays Started): a quiet undo.
    const back = item.id && lastChange.get(item.id)?.prev;
    act(item.skip ? 'unskip' : 'state', item, { ...(item.skip ? {} : { to: ['>', '.'].includes(back) ? back : ' ' }), after_key: ghost?.afterKey }, 'Reopened');
    // Only Queue and Inbox lists can be reordered, so the view names the section it returns to.
    if (spot) moveAmong(item, ...spot, ghost.view === 'inbox' ? 'inbox' : 'queue');
    return;
  }
  act('state', item, { to: 'x' }, 'Done');
  buzz();
}

function setState(item, to) {
  if (item.isNew) return change(item, 'state', { to });
  if (to === 'x') {
    // Done means done, even for a skipped task (complete() alone would toggle it back to to-do).
    if (item.skip) { rememberGhost(item, true); act('unskip', item, {}); act('state', item, { to: 'x' }, 'Done'); buzz(); return; }
    return complete(item);
  }
  rememberGhost(item, false);
  for (const [k, g] of ghosts) if (g.fromParent === (item.id || keyOf(item))) ghosts.delete(k);
  if (item.skip) return act('unskip', item, {}, 'Back to to-do');
  act('state', item, { to, after_key: ghosts.get(item.id || keyOf(item))?.afterKey },
    { ' ': item.state === 'x' ? 'Reopened' : 'To do', '>': 'Started', '.': 'Partly done' }[to]);
}

function rememberGhost(item, finishing = true) {
  const key = item.id || keyOf(item);
  if (ghosts.has(key)) return;
  const row = document.querySelector(`.task[data-key="${CSS.escape(keyOf(item))}"]`);
  if (!row) return;
  let prev = row.previousElementSibling;
  while (prev && prev.classList.contains('ghost')) prev = prev.previousElementSibling;
  const view = currentView(), list = row.parentElement?.dataset.list ?? '';
  ghosts.set(key, { afterKey: prev?.dataset.key ?? null, view, list });
  // When a parent task is completed/skipped, keep its visible subtasks in place below it so the list never jumps.
  if (finishing && !item.parent) {
    let lastKey = key, next = row.nextElementSibling;
    while (next && next.classList.contains('subtask')) {
      const subKey = next.dataset.key;
      if (subKey && subKey !== NEW && !ghosts.has(subKey)) {
        ghosts.set(subKey, { afterKey: lastKey, view, list, fromParent: key });
      }
      if (subKey) lastKey = subKey;
      next = next.nextElementSibling;
    }
  }
}

const currentView = () => (query ? 'search' : route().view);

function buzz() {
  if (navigator.vibrate && matchMedia('(pointer: coarse)').matches) navigator.vibrate(12);
}

// ------------------------------------------------------------------ sync

function scheduleSync(delay = 0) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, delay);
}

async function runSync(force = false) {
  try {
    const before = local.state?.rev;
    await sync(force);
    syncError = '';
    backoff = 2000;
    local = await db();
    const fresh = local.failed.filter((f) => !f.seen);
    if (fresh.length) {
      for (const f of fresh) track('op-failed', { type: f.op.type, op: f.op.id, error: String(f.error).slice(0, 200) });
      items = project(local.state, local.outbox, today());
      const returned = new Set(fresh.filter((f) => returnText(f.op)).map((f) => f.op.id));
      toast(returned.size ? 'Not saved: that task changed elsewhere. Your text is kept' : `Couldn't apply: ${fresh.at(-1).error}`);
      await db((state) => ({ ...state, failed: state.failed.map((f) => ({ ...f, seen: true, dismissed: f.dismissed || returned.has(f.op.id) })) }));
      local = await db();
    }
    if (!deferRender || before !== local.state?.rev) renderSoon();
    if (local.outbox.length) scheduleSync(1000);
    else scheduleSync(60000);
    watchServer();
  } catch (error) {
    if (navigator.onLine && error.message !== syncError) track('sync-error', { msg: error.message.slice(0, 200) });
    syncError = navigator.onLine ? error.message : '';
    renderStatus();
    backoff = Math.min(backoff * 2, 60000);
    scheduleSync(backoff);
    registration?.then((r) => r?.sync?.register('todo-outbox')).catch(() => {});
  }
}

addEventListener('online', () => scheduleSync(0));
addEventListener('offline', renderStatus);
// Leaving the app sends anything still waiting.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (openKey !== NEW) commitDraft(openKey); void runSync(true); } else scheduleSync(0);
});
addEventListener('pagehide', () => { void runSync(true); });

// While the app is visible, a long poll brings edits made elsewhere (VS Code on another laptop, agents) in about a
// second after Dropbox delivers them, instead of waiting for the next periodic sync.
let watching = false;
async function watchServer() {
  if (watching || document.hidden || !navigator.onLine) return;
  watching = true;
  try {
    while (!document.hidden && navigator.onLine) {
      const version = await waitForChange(local.state?.version);
      if (version && version !== local.state?.version) await runSync();
    }
  } catch {
    await new Promise((r) => setTimeout(r, 5000));
  } finally {
    watching = false;
  }
  if (!document.hidden) setTimeout(watchServer, 1000);
}
onRemoteSync(async () => { local = await db(); renderSoon(); });

function renderStatus() {
  const status = $('sync-status');
  const waiting = local.outbox.length;
  status.textContent = waiting ? String(waiting) : '';
  status.className = 'quiet' + (!navigator.onLine ? ' offline' : syncError ? ' error' : waiting ? ' waiting' : '');
  const when = local.syncedAt ? new Date(local.syncedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'never';
  status.title = !navigator.onLine ? `Offline · ${waiting} change(s) saved on this device` :
    syncError ? `Sync problem: ${syncError} · retrying` : waiting ? `${waiting} change(s) syncing` : `Synced at ${when} · tap to sync`;
  status.ariaLabel = status.title;
}
$('sync-status').onclick = () => scheduleSync(0);

let renderQueued = false;
function renderSoon() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// ------------------------------------------------------------------ text rendering

const REFS = [
  // Swipe decision references, transcripts and home paths become links to the existing viewers.
  [/\b(decisions-\d{4}-\d{2}\.jsonl):(\d+)(?:[–-](\d+))?/g, (m, f, a, b) => `[${m}](~/Dropbox/Apps/swipe/${f}#L${a}${b ? '-L' + b : ''})`],
  [/(~\/[^\s()<>\]]*?(?: [^\s()<>\]]+?)*?\.(?:md|jsonl?|py|js|txt|csv|ya?ml|html))(?::(\d+)(?:[–-](\d+))?)?(?=[\s),.;]|$)/g,
    (m, p, a, b) => `[${p.split('/').pop()}${a ? ':' + a + (b ? '–' + b : '') : ''}](${p.replace(/ /g, '%20')}${a ? '#L' + a + (b ? '-L' + b : '') : ''})`],
  [/\((\d{4}-\d{2}-\d{2} [^():]+?\.md):(\d+)(?:[–-](\d+))?\)/g,
    (m, f, a, b) => `([${f}:${a}${b ? '–' + b : ''}](~/Dropbox/notes/transcripts/${f.replace(/ /g, '%20')}#L${a}${b ? '-L' + b : ''}))`],
];

function linkify(text) {
  let out = text;
  for (const [re, fn] of REFS) out = out.replace(re, fn);
  return out;
}

function shortLabel(href) {
  try {
    const url = new URL(href);
    if (url.hostname === 'mail.google.com') return 'Gmail';
    if (url.hostname.endsWith('chatgpt.com')) return 'ChatGPT';
    if (url.hostname === 'claude.ai') return 'Claude';
    if (url.hostname === 'chat.google.com') return 'Google Chat';
    if (url.hostname.includes('discourse')) return 'Discourse';
    const text = url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/$/, '');
    return text.length > 36 ? text.slice(0, 34) + '…' : text;
  } catch { return href; }
}

function decorate(node) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walker.nextNode()) if (!walker.currentNode.parentElement?.closest('a, code')) texts.push(walker.currentNode);  // top-level text has no parent
  for (const text of texts) {
    const parts = text.data.split(/((?<![\w/#&])#[A-Za-z][\w-]*|(?<![\w/.])@[A-Za-z][\w-]*)/);
    if (parts.length === 1) continue;
    const frag = document.createDocumentFragment();
    parts.forEach((part, i) => {
      if (!(i % 2)) { if (part) frag.append(part); return; }
      const span = element('span', part, part.startsWith('#') ? 'tag' : 'mention');
      if (part.startsWith('#')) span.dataset.tag = part.slice(1).toUpperCase();
      frag.append(span);
    });
    text.replaceWith(frag);
  }
  for (const a of node.querySelectorAll('a')) {
    if (/^https?:\/\//.test(a.textContent)) a.textContent = shortLabel(a.textContent);
    a.addEventListener('click', (e) => e.stopPropagation());
  }
  return node;
}

function inline(text) {
  const span = element('span');
  span.append(markdown(linkify(text)));
  return decorate(span);
}

// ------------------------------------------------------------------ task rows

function pill(text, cls = '', title = '') {
  const node = element('span', text, 'pill ' + cls);
  if (title) node.title = title;
  return node;
}

function parentLinkPill(item) {
  const title = displayText({ text: item.parent_text || '' });
  const label = title.length > 40 ? title.slice(0, 38) + '…' : title;
  if (item.parent_note) return pill(`↳ ${label}`, 'parent-pill', `Under: ${title}`);
  const a = element('a', `↳ ${label}`, 'pill parent-pill');
  a.href = `#/t/${encodeURIComponent(item.parent)}`;
  a.title = `Subtask of: ${title}`;
  a.onclick = (e) => e.stopPropagation();
  return a;
}

function metaPills(item, t, { standalone = false, showSubToggle = false } = {}) {
  const meta = element('div', undefined, 'meta');
  if (standalone && item.parent) meta.append(parentLinkPill(item));
  if (item.priority != null) meta.append(pill(`P${item.priority}`, item.priority <= 1 ? `p${item.priority}` : '', 'Audit-suggested priority'));
  const finished = item.state === 'x' || !!item.skip;
  if (item.by && finished) meta.append(pill(`By ${relDay(item.by, t)}${item.estimated ? '?' : ''}`, 'est'));
  else if (item.by) {
    const due = dueState(item, t);
    const cls = { overdue: 'overdue', soon: 'soon', 'late-est': 'est soon', 'soon-est': 'est', later: '' }[due] + (item.estimated ? ' est' : '');
    meta.append(pill(`${due === 'overdue' || due === 'late-est' ? 'Was due' : 'Due'} ${relDay(item.by, t)}${item.estimated ? '?' : ''}`, cls,
      item.estimated ? 'Estimated deadline' : 'Firm deadline'));
  }
  if (item.on && !finished) meta.append(pill(`⏰ ${relDay(item.on, t)}${item.at ? ' ' + item.at : ''}`, 'on', 'Reminder'));
  if (item.claim) meta.append(pill(`${item.claim.agent} working`, 'run-running'));
  else if (item.run && item.run.status !== 'done') meta.append(pill(`${item.run.agent}: ${item.run.status}`, 'run-' + item.run.status));
  if (item.skip) meta.append(pill(item.skip === 'DROP' ? 'Dropped' : 'Skipped', '', item.reason || ''));
  if (item.skip && item.reason) meta.append(element('span', item.reason));
  if (item.state === '>') meta.append(pill('Started'));
  if (item.state === '.') meta.append(pill('Partly done'));
  if (item.expired) meta.append(pill('Expired', '', 'Optional idea older than 10 days'));
  const deferDate = item.captured || (item.parent && items.find((i) => keyOf(i) === item.parent)?.captured);
  if (isDeferred(item, t) && deferDate) meta.append(pill(`Starts ${relDay(deferDate, t)}`, 'on', 'Deferred: shows in its list from this date'));
  else if (item.captured && !item.by && !item.on && !finished) meta.append(element('span', relDay(item.captured, t)));
  if (!item.parent && showSubToggle) {
    const pKey = keyOf(item);
    const subs = items.filter((i) => i.parent === pKey);
    const doneSubs = subs.filter((s) => s.state === 'x' || !!s.skip);
    if (doneSubs.length) {
      const exp = expandedDoneSubtasks.has(pKey);
      const nDone = doneSubs.filter((s) => s.state === 'x' && !s.skip).length;
      const nSkip = doneSubs.length - nDone;
      const detail = [nDone && `${nDone} completed`, nSkip && `${nSkip} skipped`].filter(Boolean).join(', ');
      const btn = element('button', exp ? `Hide ${doneSubs.length} finished ▴` : `${doneSubs.length} finished ▾`, 'pill subtasks-toggle');
      btn.type = 'button';
      btn.setAttribute('aria-expanded', String(exp));
      btn.title = `${detail} — click to ${exp ? 'hide' : 'show'}`;
      btn.onclick = (e) => {
        e.stopPropagation();
        if (expandedDoneSubtasks.has(pKey)) expandedDoneSubtasks.delete(pKey);
        else expandedDoneSubtasks.add(pKey);
        track('subtasks-toggle', { task: item.id, open: !exp, n: doneSubs.length, how: how() });
        render();
      };
      meta.append(btn);
    }
  }
  if (item.done && item.state === 'x' && !item.skip && currentView() === 'search') meta.append(pill(`Done ${relDay(item.done, t)}`));
  if (item.archive) meta.append(pill('Archive'));
  if (item.pending) meta.append(pill('Saving', 'pending', 'Saved on this device; syncing'));
  return meta;
}

const ICONS = {
  history: '<path d="M3 10a7 7 0 1 0 2-4.9M3 3v3.5h3.5M10 6v4l2.5 2"/>',
  link: '<path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1"/>',
  trash: '<path d="M4 6h12M8 6V4h4v2M5.5 6l.8 10h7.4l.8-10M8.5 9v4.5M11.5 9v4.5"/>',
  top: '<path d="M5 4h10M10 16V8M6.5 11.5 10 8l3.5 3.5"/>',
  move: '<path d="M4 10h11M11 6l4 4-4 4"/>',
  subtask: '<path d="M5 4v7h9M11 8l3 3-3 3M14 5h3M15.5 3.5v3"/>',
  indent: '<path d="M4 5h12M9 10h7M9 15h7M4 8.5l3 3-3 3"/>',
  outdent: '<path d="M4 5h12M9 10h7M9 15h7M7 8.5l-3 3 3 3"/>',
  keep: '<path d="M6 3h8v14l-4-3-4 3z"/>',
  collapse: '<path d="m5 12.5 5-5 5 5"/>',
  tall: '<path d="M11.5 3.5h5v5M16.5 3.5l-5.5 5.5M8.5 16.5h-5v-5M3.5 16.5 9 11"/>',
};
function iconButton(name, label, fn, cls = '') {
  const btn = element('button', undefined, 'tool ' + cls);
  btn.type = 'button';
  btn.title = label;
  btn.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true">${ICONS[name]}</svg>`;
  btn.append(element('span', label));
  btn.onclick = (e) => { e.stopPropagation(); fn(); };
  return btn;
}

function taskRow(item, { ghost = false, draggable = false, indented = false, standalone = false, showSubToggle = false } = {}) {
  const t = today();
  const key = keyOf(item);
  const row = element('li', undefined, 'task' + (indented ? ' subtask' : ''));
  row.dataset.key = key;
  row.dataset.state = item.state ?? '';
  row.tabIndex = -1;
  row.setAttribute('aria-selected', String(selectedKey === key));
  const finished = item.state === 'x' || !!item.skip;
  if (ghost && (finished || item.__parentGhost)) row.classList.add('ghost');
  if (item.skip) row.classList.add('skipped');
  if (item.expired) row.classList.add('expired');
  const open = (openKey === key || item.isNew) && !item.archive;
  if (open) row.classList.add('open');
  const box = element('button', undefined, 'box');
  box.type = 'button';
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', finished ? 'true' : item.state === '.' || item.state === '>' ? 'mixed' : 'false');
  box.ariaLabel = (finished ? 'Uncheck: ' : 'Complete: ') + displayText(item).slice(0, 80);
  if (item.state === null || item.archive || item.isNew) box.disabled = true;
  box.onclick = (e) => { e.stopPropagation(); selectedKey = key; complete(item); };
  const main = element('div', undefined, 'main');
  if (open) main.append(...panel(item));
  else {
    const text = element('div', undefined, 'text');
    text.append(inline(displayText(item)));
    main.onclick = (e) => { if (!e.target.closest('a, button, input, textarea, select')) toggleOpen(key); };
    main.append(text, metaPills(item, t, { standalone, showSubToggle }));
    if (item.body?.trim()) {
      const body = element('div', undefined, 'body');
      body.append(decorate(markdown(linkify(source({ ...item, text: '' }).replace(/^\n/, '')))));
      main.append(body);
    }
  }
  row.append(box, main);
  if (draggable && !open) {
    const handle = element('button', undefined, 'handle');
    handle.type = 'button';
    handle.ariaLabel = 'Reorder (or Alt+↑/↓; Alt+←/→ promotes or indents)';
    handle.title = 'Drag to reorder (pull left/right to promote or indent)';
    handle.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.3"/><circle cx="10.5" cy="3.5" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12.5" r="1.3"/><circle cx="10.5" cy="12.5" r="1.3"/></svg>';
    handle.addEventListener('pointerdown', (e) => startDrag(e, row, item));
    row.append(handle);
  } else if (open && !item.isNew) {
    // Collapse sits beside the title and stays in view while a long open task scrolls.
    row.append(iconButton('collapse', 'Collapse (Esc)', () => closePanel(item, 'button'), 'close-panel'));
  } else row.append(element('span'));
  if (!item.archive && !open) enableSwipe(row, main, item);
  row.addEventListener('focus', () => { selectedKey = key; markSelected(); });
  return row;
}

// Opening shows the task; only a second click on its text (or E) makes the text editable.
function toggleOpen(key, focusField) {
  if (openKey && openKey !== key) { commitDraft(openKey); openHow = 'switch'; }
  openKey = openKey === key ? undefined : key;
  editingKey = openKey && focusField === 'text' ? key : undefined;
  selectedKey = key;
  render();
  if (openKey) requestAnimationFrame(() => {
    const row = document.querySelector(`.task[data-key="${CSS.escape(key)}"]`);
    const field = focusField && row?.querySelector(`[data-field="${focusField}"]`);
    if (field) {
      field.focus({ preventScroll: true });
      if (focusField === 'text') { const end = field.value.split('\n')[0].length; field.setSelectionRange(end, end); }
    } else row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest', behavior: motion() ? 'smooth' : 'auto' });
  });
}

function startEditing(key) {
  tallEditor = false;
  editingKey = key;
  persistDrafts();
  render();
  const area = document.querySelector(`.task[data-key="${CSS.escape(key)}"] [data-field=text]`);
  if (area) { area.focus({ preventScroll: true }); const end = area.value.split('\n')[0].length; area.setSelectionRange(end, end); }
}

function stopEditing(key, save = true) {
  if (key === NEW) return save ? submitNew() : cancelNew();
  if (save) commitDraft(key);
  else {
    const item = items.find((i) => keyOf(i) === key);
    if (item && drafts[key] != null && drafts[key] !== editable(item)) track('edit-discard', { task: key });
    delete drafts[key];
    delete bases[key];
    persistDrafts();
  }
  if (editingKey === key) editingKey = undefined;
  persistDrafts();
  render();
}

// Unsaved text outlives a reload and a browser crash. Each keystroke goes to IndexedDB and is flushed to disk: local
// storage reaches the disk seconds later (15 s in a long note), so a crash lost the last lines. Every tab has its own
// entry, so tabs never overwrite each other, and a tab takes over what closed or crashed tabs left.
const TAB = opId();
const tabLock = (tab) => `todo-tab-${tab}`;
navigator.locks?.request(tabLock(TAB), () => new Promise(() => {}));  // held while this tab lives
let draftsStored = false, draftsFailed = false, saving = 0;

function draftEntry() {
  if (!newTask && ![drafts, typed, recoveryDrafts].some((o) => Object.keys(o).length)) return null;
  return structuredClone({ drafts, bases, typed, recoveryDrafts, newTask, open: openKey, at: Date.now() });
}

function persistDrafts() {
  if (saving) return;  // save() calls again when its operation is on disk
  const entry = draftEntry();
  if (!entry && !draftsStored) return;
  draftsStored = !!entry;
  writeDrafts(TAB, entry).catch((error) => {
    if (!draftsFailed) toast(`This browser can't keep unsaved text: ${error.message}`);
    draftsFailed = true;
  });
}

async function restoreDrafts() {
  const reloaded = sessionStorage.getItem('todo-tab');  // this tab before a reload: its lock may not be released yet
  sessionStorage.setItem('todo-tab', TAB);
  const live = new Set((await navigator.locks?.query())?.held.map((lock) => lock.name));
  const left = (await readDrafts()).filter(([tab]) => tab === reloaded || !live.has(tabLock(tab)));
  // Drafts from before they moved out of local storage (Dec 2026).
  try { const old = JSON.parse(localStorage.getItem('todo-drafts')); if (old) left.push(['old', old]); } catch {}
  const taken = [];
  for (const [tab, saved] of left.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))) {
    // Two unfinished versions of one task: the newer shows now, the other on the next visit.
    if (Object.keys(saved.drafts ?? {}).some((key) => drafts[key] != null)) continue;
    Object.assign(drafts, saved.drafts);
    Object.assign(bases, saved.bases);
    Object.assign(typed, { ...saved.typed, ...typed });
    Object.assign(recoveryDrafts, { ...saved.recoveryDrafts, ...recoveryDrafts });
    if (saved.newTask) {
      newTask = { state: ' ', pre: '', result: '', ...saved.newTask, at: Date.now() };
      drafts[NEW] ??= '';
      openKey = editingKey = NEW;
    } else if (!openKey && unsavedKeys().includes(saved.open)) openKey = saved.open;
    taken.push(tab);
  }
  const entry = draftEntry();
  draftsStored = !!entry;
  await writeDrafts(TAB, entry, taken);
  localStorage.removeItem('todo-drafts');
}

const itemAt = (key) => key && items.find((i) => keyOf(i) === key || i.id === key);
const unsavedKeys = () => [...new Set([...Object.keys(drafts), ...Object.keys(typed).map((id) => id.split('|')[0])])];
// White space aside: the server tidies indentation and trailing spaces, which is not a change made elsewhere.
const same = (a, b) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
// A box being typed in is moved from render to render, and its task can get an ID meanwhile: ask the row for the key.
const keyOn = (box, key) => box.closest('.task')?.dataset.key ?? key;

function moveDrafts(from, to) {
  for (const map of [drafts, bases]) if (map[from] != null) { map[to] = map[from]; delete map[from]; }
  for (const id of Object.keys(typed)) if (id.startsWith(from + '|')) { typed[to + id.slice(from.length)] = typed[id]; delete typed[id]; }
}

function dropDraft(key) {
  delete drafts[key];
  delete bases[key];
  for (const id of Object.keys(typed)) if (id.startsWith(key + '|')) delete typed[id];
}

function takeTyped(key, name) {
  const value = typed[`${key}|${name}`]?.value.trim();
  delete typed[`${key}|${name}`];
  return value;
}

// A one-line box keeps what is typed in it until it is saved. Returns a note if the saved value changed meanwhile.
function keepTyped(input, key, saved) {
  const kept = typed[`${key}|${input.dataset.field}`];
  if (kept) input.value = kept.value;
  input.was = kept?.was ?? saved;
  input.addEventListener('input', () => {
    const id = `${keyOn(input, key)}|${input.dataset.field}`;
    if (input.value === input.was) delete typed[id];
    else typed[id] = { value: input.value, was: input.was };
    persistDrafts();
  });
  return kept && saved && saved !== kept.was ? element('p', `Changed elsewhere meanwhile to: ${saved}`, 'hint') : '';
}

// A task without an ID is known by its text. Once another device gives it an ID, what you are typing follows it.
function followIds() {
  const follow = (key) => {
    if (!key?.startsWith('fp:') || itemAt(key)) return key;
    const item = items.find((i) => i.id && keyOf({ ...i, id: undefined }) === key);
    if (item) moveDrafts(key, item.id);
    return item?.id ?? key;
  };
  unsavedKeys().forEach(follow);
  [openKey, editingKey, selectedKey] = [openKey, editingKey, selectedKey].map(follow);
  if (newTask?.parent) {
    [newTask.parent, newTask.after] = [newTask.parent, newTask.after].map(follow);
    if (!itemAt(newTask.parent)) newTask.parent = newTask.after = null;  // its parent is gone: add it as a task
  }
  // A half-typed @tag ends with the task's panel, as it always did.
  for (const id of Object.keys(typed)) if (id.endsWith('|mention') && id !== `${openKey}|mention`) delete typed[id];
}

// The server refused an edit because the same line changed elsewhere: the text comes back as unsaved, never dropped.
function returnText(op) {
  if (op.type !== 'edit' || op.base_text == null) return false;
  const text = editableText(op.text), base = editableText(op.base_text);
  if (text === base) return false;
  const item = items.find((i) => i.id && i.id === op.task.id) ?? items.find((i) => i.fp === op.task.fp);
  const key = item ? keyOf(item) : op.task.id;
  drafts[key] ??= text;  // typed on since: that text already holds this one
  bases[key] = base;
  const area = openBox(key);
  if (area) area.base = base;
  persistDrafts();
  return true;
}

const openBox = (key) => document.querySelector(`.task[data-key="${CSS.escape(key)}"] textarea.edit`);

// Unsaved text whose task is not open, or no longer in the file.
function unsavedBanners(wrap) {
  for (const key of unsavedKeys()) {
    const item = itemAt(key);
    if (key === NEW || (key === openKey && item)) continue;
    const text = [drafts[key], typed[`${key}|result`]?.value, typed[`${key}|reason`]?.value].filter(Boolean).join('\n');
    const b = element('div', undefined, 'banner');
    b.append(element('strong', 'Unsaved text. '), item ? displayText(item).slice(0, 80) : 'Its task changed or left @todo.md:');
    if (!item) b.append(element('pre', text));
    const row = element('div', undefined, 'row');
    if (item) button(row, 'Open', () => { commitDraft(openKey); openTask(key); }, 'primary');
    else button(row, 'Add as a new task', () => { if (newTask) submitNew(); dropDraft(key); openNew('queue', text); }, 'primary');
    button(row, 'Discard', () => { dropDraft(key); persistDrafts(); render(); });
    b.append(row);
    wrap.append(b);
  }
}

// Adding opens an empty task at the top of Queue (or Inbox), or indented beneath `parentItem` as a subtask.
function openNew(section, text = '', from = how(), parentItem = null, afterItem = null) {
  if (openKey && openKey !== NEW) commitDraft(openKey);
  const topParent = parentItem ? (parentItem.parent ? items.find((i) => keyOf(i) === parentItem.parent) : parentItem) : null;
  const afterSub = parentItem?.parent && !afterItem ? parentItem : afterItem;
  section = topParent ? topParent.section : (section || (route().view === 'inbox' ? 'inbox' : 'queue'));
  if (!newTask || !!newTask.parent !== !!topParent || (topParent && newTask.parent !== keyOf(topParent))) {
    tallEditor = false;
    track('add-open', { section, subtask: !!topParent, from });
    newTask = { section, state: ' ', pre: '', result: '', at: Date.now(), from,
      ...(topParent ? { parent: keyOf(topParent), after: afterSub ? keyOf(afterSub) : null } : {}) };
  } else {
    newTask.section = section;
    if (topParent) newTask.after = afterSub ? keyOf(afterSub) : null;
  }
  if (text || drafts[NEW] == null) drafts[NEW] = text;
  openKey = editingKey = selectedKey = NEW;
  clearSearch();
  if (route().view !== section) history.pushState(null, '', `#/${section}`);
  persistDrafts();
  // Render now, even mid-tap (the + button's click has already landed), so the box exists to focus while the tap
  // still counts as a gesture: a phone shows its keyboard only then.
  render(true);
  const area = document.querySelector(`.task[data-key="${NEW}"] [data-field=text]`);
  if (area) {
    area.focus({ preventScroll: true });
    area.setSelectionRange(area.value.length, area.value.length);
    // On a phone the open task can be taller than the screen, so bring the text box itself into view.
    const target = matchMedia('(max-width: 47.99rem)').matches ? area : area.closest('.task');
    target.scrollIntoView({ block: 'nearest', behavior: motion() ? 'smooth' : 'auto' });
  }
}

function cancelNew() {
  if (newTask) track('add-cancel', { ms: Date.now() - newTask.at, chars: (drafts[NEW] ?? '').length, how: how() });
  newTask = null;
  dropDraft(NEW);
  if (openKey === NEW) openKey = editingKey = undefined;
  persistDrafts();
  render();
}

// The task being added, as a task: its date, priority, state and result are set before it exists, and Add sends them
// in one `add` (a Done task also sends its completion). It then collapses, ready for the next one.
function newItem(section) {
  const text = setResult(newTask.pre + (drafts[NEW] ?? '').split('\n')[0], newTask.result);
  const p = newTask.parent && items.find((i) => keyOf(i) === newTask.parent);
  return { isNew: true, id: NEW, fp: NEW, text, body: '', section: p?.section || section, state: newTask.state,
    ...(p ? { parent: keyOf(p), parent_text: p.text, indent: (p.indent ?? 2) + 2 } : {}), ...parseMeta(text) };
}

function submitNew() {
  const draft = (drafts[NEW] ?? '').replace(/\s+$/, '').replace(/^\s*\n/, '');
  if (!draft.trim() || !newTask) return cancelNew();
  newTask.result = takeTyped(NEW, 'result') ?? newTask.result;
  const { section, state, pre, result } = newTask;
  const parent = newTask.parent && items.find((i) => keyOf(i) === newTask.parent);
  const afterItem = newTask.after && items.find((i) => keyOf(i) === newTask.after);
  const [first, ...details] = draft.split('\n');
  const raw = [setResult(pre + first.trim(), result), ...details].join('\n');
  const text = parent ? raw : withCaptureDate(raw, today());
  const id = newId();
  const time = new Date().toISOString();
  const targetSection = parent ? parent.section : section;
  const op = { id: opId(), type: 'add', time, new: { id, text, section: targetSection,
    ...(parent ? { parent: ref(parent, local.state?.rev), ...(afterItem ? { after: ref(afterItem, local.state?.rev) } : {}) } : {}),
    ...(state === '>' || state === '.' || (parent && state === 'x') ? { state } : {}) } };
  const ops = [op];
  // Done on a main task is a completion after the add, so it goes to today's Done log; a done subtask stays under its parent.
  if (state === 'x') {
    if (!parent) ops.push({ id: opId(), type: 'state', time, to: 'x', task: { id, fp: id, text: text.split('\n')[0], base: local.state?.rev } });
    ghosts.set(id, { afterKey: parent ? keyOf(afterItem || parent) : null, view: targetSection, list: '' });
  }
  const meta = parseMeta(text);
  track('add', { op: op.id, task: id, section: targetSection, subtask: !!parent, state, ms: Date.now() - newTask.at, from: newTask.from, how: how(), lines: details.length + 1,
    chars: draft.length, date: meta.on ? 'on' : meta.by ? 'by' : '', priority: meta.priority ?? null, mentions: meta.mentions?.length || 0, result: !!result });
  newTask = null;
  dropDraft(NEW);
  openKey = editingKey = undefined;
  selectedKey = id;
  void save((state) => ({ ...state, outbox: [...state.outbox, ...ops],
    undo: [...state.undo, { op: op.id, task: id, label: parent ? 'Added subtask' : 'Added', time: Date.now() }].slice(-20) }));
  toast(parent ? 'Subtask added' : 'Added', op.id);
  requestAnimationFrame(() => focusTask(id));
}

// Every control in an open task changes it through here. A saved task sends an operation; the task being added
// changes its draft instead, with the same text rules (model.js retext) the server uses.
function change(item, type, extra = {}, label) {
  if (!item.isNew) { commitDraft(keyOf(item)); return act(type, item, extra, label); }
  track('add-field', { type, how: how() });
  if (type === 'state') newTask.state = extra.to;
  else if (type === 'result') newTask.result = extra.value;
  else {
    const [first, ...details] = (drafts[NEW] ?? '').split('\n');
    const s = splitPrefix(retext(newTask.pre + first, { type, ...extra }));
    newTask.pre = s.pri + s.date;
    drafts[NEW] = [s.rest, ...details].join('\n');
    // A re-render keeps the box being typed in as it is, so an @tag added to the text must go into it directly.
    const area = document.querySelector(`.task[data-key="${NEW}"] [data-field=text]`);
    if (area && area.value !== drafts[NEW]) area.value = drafts[NEW];
  }
  persistDrafts();
  render();
}

// Clicking anywhere outside the open task saves any edit and collapses it.
document.addEventListener('click', (e) => {
  // Clicks on tasks are theirs: another task's text opens that one instead, its circle completes it.
  if (!openKey || !e.target.isConnected || e.target.closest('.task, dialog, #toast, #banners, datalist, #add')) return;
  const key = openKey;
  commitDraft(key);
  openKey = editingKey = undefined;
  openHow = 'outside';
  render();
});

// A re-render between pointerdown and click would swallow the click (the button it started on is gone), so renders
// wait until the pointer is released. This matters when leaving the text box saves it.
let pointerHeld = false, renderPending = false, rendering = false;
document.addEventListener('pointerdown', () => { pointerHeld = true; }, true);
const releasePointer = () => setTimeout(() => { pointerHeld = false; if (renderPending) { renderPending = false; render(); } }, 0);
document.addEventListener('pointerup', releasePointer, true);
document.addEventListener('pointercancel', releasePointer, true);
// The click can land before that timer. The tap is over by then, so its handler must render at once: a task's text box
// has to exist to take the focus.
document.addEventListener('click', () => { pointerHeld = false; }, true);
// A native <select> list takes the pointerup, so the page never sees it: without this, picking a filter with the
// mouse would not re-render until the next click anywhere.
document.addEventListener('change', (e) => { if (e.target instanceof HTMLSelectElement) releasePointer(); }, true);

function closePanel(item, why = '') {
  commitDraft(keyOf(item));
  openKey = editingKey = undefined;
  openHow = why;
  render();
  focusTask(keyOf(item));
}

// What the editor shows: the text without its priority and date (those have their own controls), then details.
function editableText(text) {
  const [first] = text.split('\n', 1);
  return setResult(splitPrefix(first).rest, '') + text.slice(first.length);
}
const editable = (item) => editableText(source(item));

function commitDraft(key) {
  if (key === NEW) return submitNew();
  const item = itemAt(key);
  // With no such task in the file now, the text stays unsaved and a banner offers it.
  if (!item || !unsavedKeys().includes(key)) return;
  const before = editable(item), had = resultOf(item.text);
  const base = drafts[key] == null || same(bases[key] ?? before, before) ? before : bases[key];
  const value = drafts[key]?.trim() ? drafts[key].replace(/\s+$/, '') : base;
  delete drafts[key];
  delete bases[key];
  const area = openBox(key);
  if (area) area.base = value;  // the box can stay open (leaving the app saves too): typing goes on from here
  const result = takeTyped(key, 'result') ?? had;
  const reason = item.skip ? takeTyped(key, 'reason') : undefined;
  if ((value !== base && value !== before) || result !== had) {
    const { skip, pri, date } = splitPrefix(item.text);
    const line = (text, res) => { const [first, ...details] = text.split('\n'); return [skip + pri + date + setResult(first, res), ...details].join('\n'); };
    act('edit', item, { text: line(value, result), base_text: base === before ? source(item) : line(base, had) }, 'Saved');
  }
  if (reason != null && reason !== (item.reason || '')) act('skip', item, { reason, tag: item.skip }, 'Reason saved');
  persistDrafts();
}

function field(label, ...controls) {
  const wrap = element('div', undefined, 'field');
  wrap.append(element('span', label, 'label'));
  const body = element('div', undefined, 'controls');
  body.append(...controls.filter(Boolean));
  wrap.append(body);
  return wrap;
}

function segmented(label, options, current, onPick) {
  const seg = element('div', undefined, 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.ariaLabel = label;
  for (const [value, text, title] of options) {
    const b = element('button', text);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(value === current));
    if (title) b.title = title;
    b.onclick = (e) => { e.stopPropagation(); if (value !== current) onPick(value); };
    seg.append(b);
  }
  return seg;
}

function quick(label, fn, title = '') {
  const b = element('button', label, 'chip');
  b.type = 'button';
  if (title) b.title = title;
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
}

// One date per task: a start date (the plain DATE., deferred while in the future), a reminder (On, optional time) or a
// deadline (By, maybe an estimate).
function dueControls(item) {
  const t = today();
  const kind = item.on ? 'on' : item.by ? 'by' : '';
  const date = item.on || item.by || item.captured || '';
  const set = (patch, label) => change(item, 'due', { kind: kind || 'start', date, at: item.at || null, estimated: !!item.estimated, ...patch }, label);
  const nodes = [segmented('Date', [['', 'Start', 'Start: DATE. Hidden until then'], ['on', 'Remind', 'Reminder: On DATE'], ['by', 'Due', 'Deadline: By DATE']], kind, (k) => {
    // Back to Start: the capture date returns, so the task keeps the date it was added.
    if (!k) return set({ kind: null, date: null }, 'Start date');
    set({ kind: k, date: date || addDays(t, 1), at: k === 'on' ? item.at || null : null, estimated: k === 'by' ? !!item.estimated : false },
      k === 'on' ? 'Reminder set' : 'Due date set');
  })];
  {
    const picker = element('div', undefined, 'picker');
    const d = element('input'); d.type = 'date'; d.value = date; d.dataset.field = 'date';
    d.ariaLabel = { on: 'Remind on', by: 'Due on', '': 'Starts on' }[kind];
    d.onchange = () => d.value && set({ date: d.value }, `${{ on: 'Remind', by: 'Due', '': 'Starts' }[kind]} ${relDay(d.value, t)}`);
    picker.append(d);
    if (kind === 'on') {
      const tm = element('input'); tm.type = 'time'; tm.value = item.at || ''; tm.ariaLabel = 'Time (optional)'; tm.dataset.field = 'time';
      tm.onchange = () => set({ at: tm.value || null }, tm.value ? `At ${tm.value}` : 'Any time');
      picker.append(tm);
    } else if (kind === 'by') {
      const est = element('label', undefined, 'check');
      const cb = element('input'); cb.type = 'checkbox'; cb.checked = !!item.estimated; cb.dataset.field = 'estimate';
      cb.onchange = () => set({ estimated: cb.checked }, cb.checked ? 'Estimated date' : 'Firm deadline');
      est.append(cb, element('span', 'Estimate'));
      est.title = 'An estimate shows as By DATE? and does not nag';
      picker.append(est);
    }
    nodes.push(picker);
  }
  // Short, single-line presets.
  const presets = element('div', undefined, 'presets');
  const now = new Date();
  const dayName = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString([], { weekday: 'short' });
  const sat = addDays(t, ((6 - now.getDay() + 7) % 7) || 7);
  const mon = addDays(t, ((8 - now.getDay()) % 7) || 7);
  const fri = addDays(t, ((5 - now.getDay() + 7) % 7) || 7);
  const remindAt = local.state?.prefs?.remind_at || '08:00';
  const h = (hhmm) => { const [hh, mm] = hhmm.split(':').map(Number); return `${hh % 12 || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''}${hh < 12 ? 'am' : 'pm'}`; };
  if (!kind) {
    presets.append(quick('Tom', () => set({ date: addDays(t, 1) }, 'Starts tomorrow'), 'Tomorrow'));
    presets.append(quick(dayName(sat), () => set({ date: sat }, `Starts ${dayName(sat)}`), fmtDate(sat)));
    presets.append(quick(dayName(mon), () => set({ date: mon }, `Starts ${dayName(mon)}`), fmtDate(mon)));
    presets.append(quick('+1 wk', () => set({ date: addDays(date > t ? date : t, 7) }, 'A week later'), 'One week later'));
  } else if (kind === 'on') {
    if (now.getHours() < 19) presets.append(quick('7pm', () => set({ kind: 'on', date: t, at: '19:00' }, 'Remind 7pm'), 'Today 7pm'));
    presets.append(quick(`${h(remindAt)} tom`, () => set({ kind: 'on', date: addDays(t, 1), at: remindAt }, 'Remind tomorrow'), 'Tomorrow'));
    presets.append(quick(`${dayName(sat)} ${h(remindAt)}`, () => set({ kind: 'on', date: sat, at: remindAt }, `Remind ${dayName(sat)}`), fmtDate(sat)));
    presets.append(quick(`${dayName(mon)} ${h(remindAt)}`, () => set({ kind: 'on', date: mon, at: remindAt }, `Remind ${dayName(mon)}`), fmtDate(mon)));
  } else {
    presets.append(quick('Today', () => set({ date: t }, 'Due today')));
    presets.append(quick('Tom', () => set({ date: addDays(t, 1) }, 'Due tomorrow'), 'Tomorrow'));
    presets.append(quick(dayName(fri), () => set({ date: fri }, `Due ${dayName(fri)}`), fmtDate(fri)));
    presets.append(quick('+1 wk', () => set({ date: addDays(date || t, 7) }, 'A week later'), 'One week later'));
  }
  nodes.push(presets);
  return nodes;
}

function mentionControls(item) {
  const wrap = element('div', undefined, 'mentions');
  for (const name of item.mentions || []) {
    const chip = element('span', '@' + name, 'pill mention-chip');
    const x = element('button', '×'); x.type = 'button'; x.ariaLabel = `Remove @${name}`;
    x.onclick = (e) => { e.stopPropagation(); change(item, 'mention', { remove: name }, `Removed @${name}`); };
    chip.append(x);
    wrap.append(chip);
  }
  const input = element('input');
  input.type = 'text';
  input.placeholder = item.mentions?.length ? 'Add…' : '@ agent or person';
  input.setAttribute('list', 'mention-list');
  input.ariaLabel = 'Add an @ tag';
  input.dataset.field = 'mention';
  input.autocomplete = 'off';
  input.enterKeyHint = 'done';
  keepTyped(input, keyOf(item), '');
  const add = () => {
    const name = input.value.trim().replace(/^@/, '');
    if (!/^[A-Za-z][\w-]{0,30}$/.test(name)) { if (input.value.trim()) toast('Use letters, digits, - or _'); return; }
    input.value = '';
    takeTyped(keyOn(input, keyOf(item)), 'mention');
    change(item, 'mention', { add: name }, `Added @${name}`);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  // Picking a suggestion from the list adds it at once.
  input.addEventListener('input', (e) => { if (e.inputType === 'insertReplacementText' || !e.inputType) { if ([...$('mention-list').options].some((o) => o.value === input.value.trim())) add(); } });
  wrap.append(input);
  return wrap;
}

function panel(item) {
  const key = keyOf(item);
  const nodes = [];
  if (item.parent) {
    const crumb = element('div', undefined, 'subtask-crumb');
    crumb.append(parentLinkPill(item));
    nodes.push(crumb);
  }
  if (editingKey === key || drafts[key] != null) {
    const area = element('textarea', undefined, 'edit' + (tallEditor ? ' tall' : ''));
    area.value = drafts[key] ?? editable(item);
    area.base = (drafts[key] != null && bases[key]) || editable(item);
    area.dataset.field = 'text';
    area.autocomplete = 'off';
    area.ariaLabel = 'Task. First line is the task; lines below are details. Enter adds a line; Save, Ctrl+Enter or clicking elsewhere saves; Esc cancels.';
    area.placeholder = item.isNew ? (item.parent ? 'Subtask… Details on the lines below.' : 'What needs doing? Details on the lines below.') : '';
    area.rows = item.isNew ? (item.parent ? 2 : 3) : 1;
    area.spellcheck = true;
    area.enterKeyHint = 'enter';
    area.addEventListener('input', () => {
      const k = keyOn(area, key);
      drafts[k] = area.value;
      if (k !== NEW) bases[k] = area.base;
      persistDrafts();
    });
    // Leaving the box saves it. (A re-render replaces the box without a blur, so typing is never interrupted.)
    // On a touch screen the blur comes from the tap's mousedown, just before its click: saving at once would re-render
    // and swallow a tap on Delete, Save or Cancel. So it waits for the click, then saves only if that tap didn't.
    // The task being added stays a draft while its other fields are set: only Add, Ctrl+Enter or a click outside adds it.
    area.addEventListener('blur', () => {
      if (rendering || key === NEW) return;
      setTimeout(() => {
        const k = keyOn(area, key);
        if (area.isConnected && document.activeElement !== area && (editingKey === k || drafts[k] != null)) stopEditing(k);
      }, 0);
    });
    area.addEventListener('keydown', (e) => {
      const k = keyOn(area, key);
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); stopEditing(k); if (k !== NEW) focusTask(k); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stopEditing(k, false); if (k !== NEW) focusTask(k); }
    });
    nodes.push(area);
    const actions = element('div', undefined, 'edit-actions');
    const saveBtn = element('button', item.isNew ? 'Add' : 'Save', 'primary');
    saveBtn.type = 'button';
    saveBtn.title = 'Ctrl+Enter';
    saveBtn.onclick = (e) => { e.stopPropagation(); stopEditing(key); };
    const cancelBtn = element('button', 'Cancel', 'quiet');
    cancelBtn.type = 'button';
    cancelBtn.title = 'Esc';
    cancelBtn.onclick = (e) => { e.stopPropagation(); stopEditing(key, false); };
    const tallBtn = iconButton('tall', 'Larger text box', () => {
      tallEditor = !tallEditor;
      track('tall', { on: tallEditor, task: key, how: how() });
      tallBtn.ariaPressed = String(tallEditor);
      // A re-render keeps the box being typed in, so it may not be the one created here.
      const box = tallBtn.closest('.task').querySelector('textarea.edit');
      const before = box.offsetHeight;
      box.classList.toggle('tall', tallEditor);
      // A long note is already tall: leave the page where the cursor is.
      if (box.offsetHeight !== before) box.scrollIntoView({ block: tallEditor ? 'start' : 'nearest' });
    }, 'tall-toggle');
    tallBtn.ariaPressed = String(tallEditor);
    actions.append(saveBtn, cancelBtn, tallBtn);
    // These buttons leave the focus in the box, so no blur-save runs before their own click.
    actions.addEventListener('mousedown', (e) => e.preventDefault());
    if (item.isNew && !item.parent) actions.append(segmented('Add to', [['queue', 'Queue'], ['inbox', 'Inbox']], item.section, (s) => {
      newTask.section = s;
      persistDrafts();
      history.pushState(null, '', `#/${s}`);
      render();
      document.querySelector(`.task[data-key="${NEW}"] [data-field=text]`)?.focus({ preventScroll: true });
    }));
    nodes.push(actions);
    if (!item.isNew && drafts[key] != null && !same(bases[key] ?? '', editable(item)) && bases[key] != null) {
      const changed = element('details', undefined, 'changed');
      changed.append(element('summary', 'This task changed elsewhere since you started typing. Save merges both, unless the same line changed.'),
        element('pre', editable(item)));
      button(changed, 'Replace it with my text', () => {
        bases[key] = editable(item);
        const box = openBox(key);
        if (box) box.base = bases[key];
        stopEditing(key);
      });
      nodes.push(changed);
    }
  } else {
    const view = element('div', undefined, 'text title');
    view.title = 'Click to edit';
    view.append(inline(displayText({ ...item, text: setResult(item.text, '') })));
    view.onclick = (e) => { if (!e.target.closest('a')) startEditing(key); };
    nodes.push(view);
    if (item.body?.trim()) {
      const body = element('div', undefined, 'body');
      body.append(decorate(markdown(linkify(source({ ...item, text: '' }).replace(/^\n/, '')))));
      body.title = 'Click to edit';
      body.onclick = (e) => { if (!e.target.closest('a, input')) startEditing(key); };
      nodes.push(body);
    }
  }
  if (item.run) {
    const run = element('div', undefined, 'run');
    run.append(element('b', `${item.run.agent} · ${item.run.status}`), ' ');
    if (item.run.summary) run.append(item.run.summary, ' ');
    if (item.run.url) run.append(reference('Open result', item.run.url));
    nodes.push(run);
  }
  const grid = element('div', undefined, 'fields');
  if (item.section === 'suggested') {
    const accept = element('button', 'Accept to Queue', 'primary');
    accept.type = 'button';
    accept.onclick = () => change(item, 'accept', {}, 'Accepted to the top of Queue');
    grid.append(field('Suggestion', accept, skipControls(item, true)));
  } else {
    const state = item.skip ? 'skip' : item.state;
    grid.append(field('State',
      segmented('State', [[' ', 'To do'], ['>', 'Started', 'Started, submitted or handed off: [>]'], ['.', 'Partly done', 'Some progress or waiting for review: [.]'], ['x', 'Done']],
        state, (to) => {
          if (!item.isNew) commitDraft(key);
          setState(item, to);
          if (to === 'x') requestAnimationFrame(() => document.querySelector(`.task.open [data-field=result]`)?.focus({ preventScroll: true }));
        }),
      !item.isNew && skipControls(item)));
    if (!item.skip) grid.append(field('Result', resultControls(item)));
    grid.append(field('Date', ...dueControls(item)));
    grid.append(field('Priority', segmented('Priority', [[null, '–', 'No priority'], [0, 'P0'], [1, 'P1'], [2, 'P2'], [3, 'P3']],
      item.priority ?? null, (p) => change(item, 'priority', { priority: p }, p == null ? 'No priority' : `P${p}`))));
    grid.append(field('For', mentionControls(item)));
  }
  nodes.push(grid);
  if (item.isNew) return nodes;
  const tools = element('div', undefined, 'tools');
  if (isOpen(item) && item.section !== 'suggested') {
    const addSub = iconButton('subtask', 'Subtask', () => { commitDraft(key); openNew(item.section, '', how(), item); });
    addSub.title = 'Add a subtask (Shift+N)';
    tools.append(addSub);
    if (item.parent) {
      const promote = iconButton('outdent', 'Promote', () => { commitDraft(key); promoteTask(item); });
      promote.title = 'Promote to main task (Alt+←)';
      tools.append(promote);
    } else if (canIndent(item)) {
      const indentBtn = iconButton('indent', 'Indent', () => { commitDraft(key); indentTask(item); });
      indentBtn.title = 'Make subtask of task above (Alt+→)';
      tools.append(indentBtn);
    }
  }
  if ((isOpen(item) || ghosts.has(keyOf(item))) && item.section !== 'suggested') tools.append(iconButton('top', 'Top', () => { commitDraft(key); toTop(item); }));
  if (isOpen(item) && item.section !== 'suggested') {
    if (item.section === 'inbox') tools.append(iconButton('move', 'To Queue', () => change(item, 'move', { section: 'queue' }, 'Moved to Queue'), 'primary'));
    if (item.section === 'queue') tools.append(iconButton('move', 'To Inbox', () => change(item, 'move', { section: 'inbox' }, 'Moved to Inbox')));
    if (item.expired) tools.append(iconButton('keep', 'Keep', () => act('keep', item, {}, 'Kept: won\'t expire'), 'primary'));
  }
  tools.append(element('span', undefined, 'spacer'));
  tools.append(iconButton('history', 'History', () => toggleHistory(item)));
  tools.append(iconButton('link', 'Copy link', () => copyLink(item)));
  tools.append(iconButton('trash', 'Delete', () => { dropDraft(key); act('delete', item, {}, 'Deleted'); openKey = editingKey = undefined; openHow = 'delete'; }, 'danger'));
  nodes.push(tools);
  if (historyKey === key) nodes.push(historyList(item));
  return nodes;
}

// "Done, with a result": Enter saves the #RESULT and marks the task done.
function resultControls(item) {
  const key = keyOf(item);
  const done = item.state === 'x';
  const input = element('input');
  input.type = 'text';
  input.dataset.field = 'result';
  input.autocomplete = 'off';
  input.ariaLabel = '#RESULT: what came of it';
  input.placeholder = done ? 'What came of it? (optional)' : 'Done, with a result…';
  input.value = resultOf(item.text);
  input.enterKeyHint = 'done';
  let saved = resultOf(item.text);
  const note = keepTyped(input, key, saved);
  const save = (finish) => {
    const value = input.value.trim();
    takeTyped(keyOn(input, key), 'result');
    if (value === saved) persistDrafts();
    else {
      saved = input.was = value;
      if (item.isNew) change(item, 'result', { value });
      else change(item, 'edit', { text: setResult(item.text, value) + source(item).slice(item.text.length), base_text: source(item) },
        value ? 'Result saved' : 'Result removed');
    }
    if (finish && value && item.state !== 'x') setState(item, 'x');
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(true); input.blur(); } });
  input.addEventListener('blur', () => { if (!rendering && input.isConnected) save(false); });
  const wrap = element('div', undefined, 'result');
  wrap.append(input, note);
  return wrap;
}

function skipControls(item, reject = false) {
  const wrap = element('div', undefined, 'skip');
  const key = keyOf(item);
  if (!reject) {
    const toggle = element('button', item.skip ? (item.skip === 'DROP' ? 'Dropped' : 'Skipped') : 'Skip', 'chip skip-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-pressed', String(!!item.skip));
    toggle.title = item.skip ? 'Un-skip' : 'Deliberately not doing it (#SKIP)';
    toggle.onclick = (e) => {
      e.stopPropagation(); commitDraft(key); rememberGhost(item);
      if (item.skip) act('unskip', item, {}, 'Back to to-do');
      else act('skip', item, { reason: '', tag: 'SKIP' }, 'Skipped');
    };
    wrap.append(toggle);
  }
  if (item.skip || reject) {
    const reason = element('input');
    reason.type = 'text';
    reason.placeholder = reject ? 'Why reject? (teaches the audit)' : 'Why? (optional)';
    reason.value = item.reason || '';
    reason.ariaLabel = 'Reason';
    reason.dataset.field = 'reason';
    reason.autocomplete = 'off';  // browser autofill would insert old values while you type
    let saved = item.reason || '';
    const note = keepTyped(reason, key, saved);
    const save = () => {
      const value = reason.value.trim();
      takeTyped(keyOn(reason, key), 'reason');
      if (reject) { act('reject', item, { reason: value }, 'Rejected'); return; }
      if (value === saved) persistDrafts();
      else { saved = reason.was = value; act('skip', item, { reason: value, tag: item.skip }, 'Reason saved'); }
    };
    reason.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); reason.blur(); } });
    // A box removed by a re-render fires change/blur as it goes: never save half-typed text from it.
    if (!reject) reason.addEventListener('blur', () => { if (!rendering && reason.isConnected) save(); });
    wrap.append(reason, note);
    if (reject) {
      const b = element('button', 'Reject');
      b.type = 'button';
      b.onclick = (e) => { e.stopPropagation(); save(); };
      wrap.append(b);
    }
  }
  return wrap;
}

function historyList(item) {
  if (!item.id) return element('p', 'History starts when the app first acts on this task.', 'hint');
  const list = element('ol', undefined, 'history');
  const rows = histories[item.id];
  if (!rows) list.append(element('li', 'Loading…'));
  else if (!rows.length) list.append(element('li', 'No app history yet. Edits made in VS Code show here once the app acts on the task.'));
  for (const h of rows || []) {
    const li = element('li');
    li.append(element('b', new Date(h.time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })), ' ',
      `${h.change || h.type || h.kind}${h.status && h.status !== 'applied' ? ` (${h.status})` : ''}${h.device ? ` · ${h.device}` : ''}${h.agent ? ` · ${h.agent}` : ''}${h.summary ? ': ' + h.summary : ''}${h.error ? ': ' + h.error : ''}`);
    list.append(li);
  }
  return list;
}

async function toggleHistory(item) {
  historyKey = historyKey === keyOf(item) ? undefined : keyOf(item);
  render();
  if (historyKey && item.id) {
    try { histories[item.id] = await fetchHistory(item.id); } catch { histories[item.id] = []; }
    render();
  }
}

function copyLink(item) {
  if (!item.id) act('edit', item, { text: source(item), base_text: source(item) });  // assigns a durable ID
  const url = `${location.origin}/todo/#/t/${item.id}`;
  navigator.clipboard?.writeText(url).then(() => toast('Link copied'), () => toast(url));
}

// ------------------------------------------------------------------ gestures

function enableSwipe(row, main, item) {
  let start, dx = 0, active = false;
  main.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || e.target.closest('a, button, textarea, input')) return;
    start = { x: e.clientX, y: e.clientY };
    dx = 0;
    active = false;
  });
  main.addEventListener('pointermove', (e) => {
    if (!start) return;
    const x = e.clientX - start.x, y = e.clientY - start.y;
    if (!active && Math.abs(x) > 14 && Math.abs(x) > Math.abs(y) * 1.6) { active = true; main.setPointerCapture(e.pointerId); row.classList.add('swiping'); }
    if (!active) { if (Math.abs(y) > 12) start = null; return; }
    dx = x;
    main.style.translate = `${dx * 0.85}px 0`;
    const to = dx > 80 ? stepTo(item, 1) : dx < -80 ? stepTo(item, -1) : undefined;
    row.classList.toggle('swipe-right', dx > 80 && to !== undefined);
    row.classList.toggle('swipe-left', dx < -80 && to !== undefined);
    row.dataset.swipe = to === undefined ? '' : STATE_NAMES[to];
  });
  const end = () => {
    if (!start) return;
    start = null;
    main.style.translate = '';
    row.classList.remove('swiping', 'swipe-right', 'swipe-left');
    delete row.dataset.swipe;
    if (!active || Math.abs(dx) <= 80) return;
    const to = stepTo(item, dx > 0 ? 1 : -1);
    if (to === undefined) return;
    as('swipe', () => setState(item, to));
    buzz();
  };
  main.addEventListener('pointerup', end);
  main.addEventListener('pointercancel', end);
}

// Swiping right moves a task one state forward (To do → Started → Partly done → Done), left one back. A skipped task
// goes back to To do, or on to Done. Undefined: no further step (or the task has no state to change).
const STEPS = [' ', '>', '.', 'x'];
const STATE_NAMES = { ' ': 'To do', '>': 'Started', '.': 'Partly done', x: 'Done' };
function stepTo(item, dir) {
  if (item.state == null || item.section === 'suggested') return;
  if (item.skip) return dir > 0 ? 'x' : ' ';
  return STEPS[STEPS.indexOf(item.state) + dir];
}

const itemOfRow = (r) => r && (items.find((i) => keyOf(i) === r.dataset.key) ?? (ghosts.has(r.dataset.key) && items.find((i) => i.id === r.dataset.key)));

function prevMainAbove(item) {
  if (item.parent || !isOpen(item) || items.some((i) => i.parent === keyOf(item))) return null;
  const row = document.querySelector(`#content .task[data-key="${CSS.escape(keyOf(item))}"]`);
  if (row?.parentElement) {
    for (let prev = row.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev.classList.contains('ghost')) continue;
      const it = itemOfRow(prev);
      if (it && isOpen(it)) return it.parent ? items.find((x) => keyOf(x) === it.parent) : it;
    }
    return null;
  }
  const idx = items.indexOf(item);
  for (let i = idx - 1; i >= 0; i--) {
    const it = items[i];
    if (!it.parent && it.section === item.section && isOpen(it)) return it;
  }
  return null;
}

const canIndent = (item) => !!prevMainAbove(item);

function indentTask(item) {
  if (items.some((i) => i.parent === keyOf(item))) return toast('Promote its subtasks first');
  const p = prevMainAbove(item);
  if (!p) return toast('No task above to nest under');
  clearGhost(keyOf(item));
  act('move', item, { section: p.section, parent: ref(p, local.state?.rev) }, 'Made subtask');
  requestAnimationFrame(() => focusTask(keyOf(item)));
}

function promoteTask(item) {
  if (!item.parent) return;
  const p = items.find((i) => keyOf(i) === item.parent);
  clearGhost(keyOf(item));
  act('move', item, { section: p?.section || item.section, ...(p ? { after: ref(p, local.state?.rev) } : {}) }, 'Promoted to task');
  requestAnimationFrame(() => focusTask(keyOf(item)));
}

function startDrag(e, row, item) {
  e.preventDefault();
  const list = row.parentElement;
  const k = keyOf(item);
  const hasKids = !item.parent && items.some((i) => i.parent === k);
  const kidRows = hasKids ? [...list.querySelectorAll('.task')].filter((r) => itemOfRow(r)?.parent === k) : [];
  const moving = [row, ...kidRows];
  const movingSet = new Set(moving);
  const allOther = () => [...list.querySelectorAll('.task')].filter((r) => !movingSet.has(r));
  const siblings = () => hasKids ? allOther().filter((r) => !r.classList.contains('subtask')) : allOther();
  const startX = e.clientX, startY = e.clientY;
  let target = null, asSubOf = null;
  for (const m of moving) m.classList.add('dragging');
  row.setPointerCapture(e.pointerId);
  const clearDrop = () => {
    for (const r of list.querySelectorAll('.task')) r.classList.remove('drop-before', 'drop-after', 'drop-sub');
  };
  const move = (ev) => {
    const dx = ev.clientX - startX, dy = ev.clientY - startY;
    const xShift = isOpen(item) && !hasKids ? Math.max(-28, Math.min(28, dx * 0.35)) : 0;
    for (const m of moving) m.style.translate = `${xShift}px ${dy}px`;
    clearDrop();
    const rows = siblings();
    target = null;
    for (const r of rows) {
      const box = r.getBoundingClientRect();
      if (!target && ev.clientY < box.top + box.height / 2) target = r;
    }
    const idx = target ? rows.indexOf(target) : rows.length;
    const aboveItem = idx > 0 ? itemOfRow(rows[idx - 1]) : null;
    const belowItem = target ? itemOfRow(target) : null;
    const aboveMain = aboveItem && (aboveItem.parent ? items.find((i) => keyOf(i) === aboveItem.parent) : aboveItem);
    if (!isOpen(item) || hasKids || !aboveMain || !isOpen(aboveMain)) asSubOf = null;
    else if (belowItem?.parent && belowItem.parent === keyOf(aboveMain)) asSubOf = aboveMain;
    else if (dx <= -28) asSubOf = null;
    else if (dx >= 28) asSubOf = aboveMain;
    else asSubOf = item.parent ? aboveMain : null;
    const markRow = target || rows.at(-1);
    if (markRow) {
      markRow.classList.add(target ? 'drop-before' : 'drop-after');
      if (asSubOf) markRow.classList.add('drop-sub');
    }
    if (ev.clientY < 80) scrollBy(0, -12);
    if (ev.clientY > innerHeight - 120) scrollBy(0, 12);
  };
  const up = () => {
    row.removeEventListener('pointermove', move);
    for (const m of moving) { m.classList.remove('dragging'); m.style.translate = ''; }
    clearDrop();
    const rows = siblings();
    const idx = target ? rows.indexOf(target) : rows.length;
    if (!isOpen(item)) {
      if (target === row.nextElementSibling || (!target && !row.nextElementSibling)) return;
      as('drag', () => place(item, rows, idx));
      return;
    }
    if (asSubOf) {
      const pKey = keyOf(asSubOf);
      const belowItem = target ? itemOfRow(target) : null;
      const aboveItem = idx > 0 ? itemOfRow(rows[idx - 1]) : null;
      const beforeSub = belowItem && !target.classList.contains('ghost') && belowItem.parent === pKey ? belowItem : null;
      const afterSub = !beforeSub && aboveItem && !rows[idx - 1].classList.contains('ghost') && aboveItem.parent === pKey ? aboveItem : null;
      if (item.parent === pKey && (target === row.nextElementSibling || (!target && !row.nextElementSibling))) return;
      ghosts.delete(k);
      as('drag', () => act('move', item, {
        section: asSubOf.section, parent: ref(asSubOf, local.state?.rev),
        ...(beforeSub ? { before: ref(beforeSub, local.state?.rev) } : afterSub ? { after: ref(afterSub, local.state?.rev) } : !beforeSub && !afterSub && aboveItem === asSubOf ? { at: 'top' } : {}),
      }, item.parent ? 'Moved' : 'Made subtask'));
      return;
    }
    const afterMoving = moving.at(-1)?.nextElementSibling ?? null;
    if (!item.parent && target === afterMoving) return;
    const realMain = (r) => { const it = !r.classList.contains('ghost') && itemOfRow(r); return it && !it.parent ? it : null; };
    const beforeMain = rows.slice(idx).map(realMain).find(Boolean);
    const afterMain = !beforeMain && rows.slice(0, idx).map(realMain).findLast(Boolean);
    ghosts.delete(k);
    as('drag', () => act('move', item, {
      section: item.section,
      ...(beforeMain ? { before: ref(beforeMain, local.state?.rev) } : afterMain ? { after: ref(afterMain, local.state?.rev) } : {}),
    }, item.parent ? 'Promoted to task' : 'Moved'));
  };
  row.addEventListener('pointermove', move);
  row.addEventListener('pointerup', up, { once: true });
  row.addEventListener('pointercancel', up, { once: true });
}

// A row you just changed stays put on screen (a ghost) until you move it yourself. Moving an open one moves it in
// the file too. A done or skipped one is already in the Done log, so only its place on screen changes; reopening it
// then puts it there. `rows` is its list without it; it lands before rows[at].
function place(item, rows, at) {
  const key = keyOf(item);
  if (isOpen(item)) return moveAmong(item, rows, at);
  const ghost = ghosts.get(key);
  if (!ghost) return;
  ghosts.delete(key);  // re-added last, so the row it now follows is already laid out when ghosts are placed
  ghosts.set(key, { ...ghost, afterKey: rows[at - 1]?.dataset.key ?? null, moved: true });
  render();
  toast('Moved');
}

// Moves a task in the file next to the open tasks around rows[at] (done rows on screen are not in its section).
function moveAmong(item, rows, at, section = item.section) {
  ghosts.delete(keyOf(item));
  const real = (r) => !r.classList.contains('ghost');
  const find = (r) => r && items.find((i) => keyOf(i) === r.dataset.key);
  const before = find(rows.slice(at).find(real));
  const after = !before && find(rows.slice(0, at).findLast(real));
  moveRelative(item, before ? { before } : after ? { after } : {}, section);
}

// Where a row sits on screen among its peers (main tasks among main tasks, subtasks among subtasks).
function spotOf(item) {
  const row = document.querySelector(`#content .task[data-key="${CSS.escape(keyOf(item))}"]`);
  if (!row) return;
  const peers = item.parent
    ? [...row.parentElement.querySelectorAll('.task')].filter((r) => r === row || itemOfRow(r)?.parent === item.parent)
    : [...row.parentElement.querySelectorAll('.task:not(.subtask)')];
  return [peers.filter((r) => r !== row), peers.indexOf(row)];
}

function stepVertical(item, delta) {
  const row = document.querySelector(`#content .task[data-key="${CSS.escape(keyOf(item))}"]`);
  if (!row?.parentElement) return;
  if (!isOpen(item)) {
    const key = keyOf(item);
    const ghost = ghosts.get(key);
    if (!ghost) return;
    const [peers, index] = spotOf(item);
    const at = index + delta;
    if (index < 0 || at < 0 || at > peers.length) return;
    let afterKey = null;
    if (at === 0) {
      if (item.parent) afterKey = item.parent;
      else afterKey = peers[0]?.previousElementSibling?.dataset.key ?? null;
    } else {
      let anchor = peers[at - 1];
      if (!item.parent) while (anchor.nextElementSibling?.classList.contains('subtask')) anchor = anchor.nextElementSibling;
      afterKey = anchor?.dataset.key ?? null;
    }
    ghosts.delete(key);
    ghosts.set(key, { ...ghost, afterKey, moved: true });
    render();
    focusTask(key);
    toast('Moved');
    return;
  }
  if (item.parent) {
    const p = items.find((i) => keyOf(i) === item.parent);
    if (!p) return;
    const sibs = [...row.parentElement.querySelectorAll('.task:not(.ghost)')].map(itemOfRow).filter((i) => i && i.parent === item.parent);
    const idx = sibs.indexOf(item), targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= sibs.length) return;
    ghosts.delete(keyOf(item));
    act('move', item, {
      section: p.section, parent: ref(p, local.state?.rev),
      ...(delta < 0 ? { before: ref(sibs[targetIdx], local.state?.rev) } : { after: ref(sibs[targetIdx], local.state?.rev) }),
    }, 'Moved');
    requestAnimationFrame(() => focusTask(keyOf(item)));
    return;
  }
  const mains = [...row.parentElement.querySelectorAll('.task:not(.ghost)')].map(itemOfRow).filter((i) => i && !i.parent);
  const idx = mains.indexOf(item), targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= mains.length) return;
  moveRelative(item, delta < 0 ? { before: mains[targetIdx] } : { after: mains[targetIdx] });
  requestAnimationFrame(() => focusTask(keyOf(item)));
}

function toTop(item) {
  if (!isOpen(item)) return place(item, [], 0);
  clearGhost(keyOf(item));
  if (item.parent) {
    const p = items.find((i) => keyOf(i) === item.parent);
    if (p) return act('move', item, { section: p.section, parent: ref(p, local.state?.rev), at: 'top' }, 'Moved to top of subtasks');
  }
  act('move', item, { section: item.section }, 'Moved to top');
}

function moveRelative(item, { before, after }, section = item.section) {
  clearGhost(keyOf(item));
  const extra = { section };
  if (before) extra.before = ref(before, local.state?.rev);
  else if (after) extra.after = ref(after, local.state?.rev);
  act('move', item, extra, 'Moved');
}

// ------------------------------------------------------------------ adding

$('add').onclick = () => openNew(undefined, '', 'button');

// The main task being added, open at the top of its list (subtask drafts render indented under their parent instead).
function newRow(view) {
  if (!newTask || newTask.parent || newTask.section !== view) return null;
  return taskRow(newItem(view));
}

for (const d of document.querySelectorAll('dialog')) {
  new MutationObserver(() => d.open && track('dialog', { name: d.id, how: how() })).observe(d, { attributes: true, attributeFilter: ['open'] });
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  for (const c of d.querySelectorAll('[data-close]')) c.onclick = () => d.close();
}

// ------------------------------------------------------------------ views

function button(parent, label, fn, cls = '') {
  const btn = element('button', label, cls);
  btn.type = 'button';
  btn.onclick = fn;
  parent.append(btn);
  return btn;
}

function section(title, count, extra) {
  const h = element('h2', undefined, 'section');
  h.append(element('span', title));
  if (count != null) h.append(element('span', String(count), 'count'));
  if (extra) h.append(extra);
  return h;
}

function appendRows(ul, rows, opts = {}) {
  let activeParent = null;
  const hasAfter = newTask?.parent && newTask.after && rows.some((r) => keyOf(r) === newTask.after);
  for (const item of rows) {
    const k = keyOf(item);
    if (!item.parent) {
      activeParent = opts.flat ? null : k;
      ul.append(taskRow(item, { ...opts, ghost: !!item.__ghost, indented: false, standalone: false }));
      if (!opts.flat && newTask?.parent === k && !hasAfter) {
        ul.append(taskRow(newItem(item.section), { indented: true }));
      }
    } else {
      const underParent = !opts.flat && item.parent === activeParent;
      ul.append(taskRow(item, { ...opts, ghost: !!item.__ghost, indented: underParent, standalone: !underParent }));
      if (!opts.flat && newTask?.parent === item.parent && newTask.after === k) {
        ul.append(taskRow(newItem(item.section), { indented: underParent }));
      }
    }
  }
}

function list(rows, opts = {}) {
  const ul = element('ul', undefined, 'tasks');
  appendRows(ul, rows, opts);
  return ul;
}

function emptyNote(title, text) {
  const p = element('div', undefined, 'empty');
  p.append(element('strong', title), text);
  return p;
}

function withGhosts(rows, view, list = '') {
  const out = [...rows];
  for (const [key, ghost] of ghosts) {
    if (ghost.view !== view || (ghost.list || '') !== list) continue;
    const item = items.find((i) => keyOf(i) === key || i.id === key);
    if (!item) continue;
    const at = out.findIndex((i) => i === item);
    if (at >= 0) out.splice(at, 1);  // it is still in this list: keep it where it was, not where it moved to
    const after = ghost.afterKey ? out.findIndex((i) => keyOf(i) === ghost.afterKey) + 1 : 0;
    out.splice(after > 0 ? after : 0, 0, { ...item, __ghost: true, __parentGhost: !!ghost.fromParent });
  }
  return out;
}

function listWithGhosts(rows, view, opts = {}) {
  const ul = element('ul', undefined, 'tasks');
  ul.dataset.list = opts.list || '';
  appendRows(ul, withGhosts(rows, view, opts.list || ''), opts);
  return ul;
}

function clearButton() {
  const view = currentView();
  const finished = [...ghosts].filter(([k, g]) => g.view === view && items.some((i) => (keyOf(i) === k || i.id === k) && (i.state === 'x' || i.skip)));
  const btn = element('button', 'Clear completed', 'quiet');
  btn.type = 'button';
  btn.onclick = () => { track('clear', { view, n: finished.length }); for (const [k, g] of ghosts) if (g.view === view) ghosts.delete(k); render(); };
  // Always present (hidden when empty) so the header never changes height.
  btn.style.visibility = finished.length ? '' : 'hidden';
  return btn;
}

// A labelled <select> styled like Sort; highlighted while it narrows the list.
function dropdown(label, options, value, onchange, active) {
  const wrap = element('label', undefined, 'sort' + (active ? ' active' : ''));
  wrap.append(element('span', label, 'sr-only'));
  const select = element('select');
  select.ariaLabel = label;
  for (const [v, text] of options) { const o = element('option', text); o.value = v; select.append(o); }
  select.value = value;
  select.onchange = () => onchange(select.value);
  wrap.append(select);
  return wrap;
}

// rows: the tasks in the chosen state, before the #tag and @tag filters, so each dropdown counts what it can narrow.
function toolbar(view, rows) {
  const bar = $('toolbar');
  bar.replaceChildren();
  if (!['queue', 'inbox', 'search'].includes(view)) return;
  const searching = view === 'search', chosen = searching ? searchBy : { ...filters, sort };
  // Sort first and set apart: it changes only what you see, never the file.
  const sortWrap = element('label', undefined, 'sort');
  sortWrap.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4v12M3 13l3 3 3-3M14 16V4M11 7l3-3 3 3"/></svg>';
  const select = element('select');
  select.ariaLabel = 'Sort (does not change the file)';
  for (const [value, label] of [searching ? ['relevance', 'Relevance'] : ['manual', 'Your order'], ['priority', 'Priority'], ['due', 'Date'], ['newest', 'Newest']]) {
    const o = element('option', label); o.value = value; select.append(o);
  }
  select.value = chosen.sort;
  select.onchange = () => {
    if (searching) searchBy = { ...searchBy, sort: select.value }; else sort = select.value;
    track('sort', { sort: select.value, view });
    ghosts.clear(); render();
  };
  sortWrap.append(select);
  bar.append(sortWrap, element('span', undefined, 'divider'));
  const set = (key, value) => {
    if (searching) searchBy = { ...searchBy, [key]: value }; else filters = { ...filters, [key]: value };
    track('filter', { chip: key + ':' + value, on: !!value, view });
    if (key === 'state' && !searching) history.replaceState(null, '', `#/${view}${value === 'open' ? '' : '?s=' + value}`);
    ghosts.clear(); render();
  };
  // Inbox never expires; finished subtasks stay under their Inbox parent, so Skipped and Completed work in Inbox too.
  const states = searching ? [['', 'Any state'], ...STATES] : view === 'inbox' ? STATES.filter(([s]) => s !== 'expired') : STATES;
  bar.append(dropdown('State', states, chosen.state, (v) => set('state', v), chosen.state !== (searching ? '' : 'open')));
  for (const [key, mark, of] of [['tag', '#', (i) => i.tags || []], ['at', '@', (i) => i.mentions || i.agents || []]]) {
    const n = {};
    for (const i of rows) for (const v of of(i)) n[v] = (n[v] || 0) + 1;
    if (chosen[key] && !n[chosen[key]]) n[chosen[key]] = 0;
    const options = Object.entries(n).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([v, c]) => [v, `${mark}${v} (${c})`]);
    bar.append(dropdown(`${mark}tag`, [['', `All ${mark}tags`], ...options], chosen[key], (v) => set(key, v), !!chosen[key]));
  }
}

const EMPTY = { queue: ['Queue is clear.', ' Add with + or N.'], inbox: ['Nothing to sort.', ' Ideas and captures land here; they never expire.'] };

// Queue and Inbox: tasks in the chosen state, narrowed by #tag and @tag. Finished tasks live in the Done log, grouped by day.
function renderList(view, t) {
  const frag = document.createDocumentFragment();
  const { state, tag, at } = filters;
  const suggested = items.filter((i) => i.section === 'suggested' && isOpen(i));
  if (view === 'queue' && suggested.length && state === 'open') {
    const banner = element('div', undefined, 'banner info');
    const link = element('a', `Review ${suggested.length} suggestion${suggested.length > 1 ? 's' : ''}`);
    link.href = '#/suggested';
    banner.append(link, ' from the pending-actions audit and agents.');
    frag.append(banner);
  }
  const here = (i) => (view === 'inbox' ? i.section === 'inbox' : ['queue', 'done'].includes(i.section));
  const pool = items.filter((i) => here(i) && i.state !== null && inState(i, state, t));
  toolbar(view, pool);
  const rows = filterSort(pool, { tag, at, sort });
  let listed = rows.filter((i) => i.section !== 'done');
  if (sort === 'manual' && state === 'open') {
    const expanded = [], seen = new Set();
    for (const i of listed) {
      if (seen.has(i)) continue;
      expanded.push(i);
      seen.add(i);
      const pk = !i.parent && keyOf(i);
      if (pk && expandedDoneSubtasks.has(pk)) {
        for (const sub of filterSort(items.filter((c) => c.parent === pk), { tag, at, sort: 'manual' })) {
          if (!seen.has(sub)) { expanded.push(sub); seen.add(sub); }
        }
      }
    }
    listed = expanded;
  }
  const logged = rows.filter((i) => i.section === 'done');
  const title = state === 'open' ? { queue: 'Queue', inbox: 'Inbox' }[view] : STATES.find(([s]) => s === state)[1];
  frag.append(section(title, rows.length, clearButton()));
  if (state === 'deferred') frag.append(element('p', 'Tasks dated in the future. Each one joins its list on its date, and its 10 days before expiry start then.', 'empty'));
  if (state === 'expired') frag.append(element('p', 'Queued ideas with only a capture date expire after 10 days, unless they are among the first 20 in Queue. They stay in @todo.md. Move one to the top of Queue (Top) or Keep it (adds #KEEP) to bring it back, or skip it.', 'empty'));
  if (!rows.length && !ghosts.size) frag.append(state === 'open' && !tag && !at ? emptyNote(...EMPTY[view]) : emptyNote('Nothing here.', ''));
  const ul = listWithGhosts(listed, view, {
    draggable: sort === 'manual' && state === 'open' && !tag && !at,
    flat: sort !== 'manual',
    showSubToggle: state === 'open' && sort === 'manual',
  });
  const added = newRow(view);
  if (added) ul.prepend(added);
  if (ul.children.length || !logged.length) frag.append(ul);
  if (logged.length) frag.append(doneLog(logged, view, t));
  if (view === 'queue' && state === 'open') {
    const expired = items.filter((i) => i.section === 'queue' && inState(i, 'expired', t)).length;
    const deferred = items.filter((i) => i.section === 'queue' && inState(i, 'deferred', t)).length;
    const p = element('p', undefined, 'empty');
    const link = (n, text, s) => { const a = element('a', `${n} ${text}`); a.href = `#/queue?s=${s}`; return a; };
    if (deferred) p.append(link(deferred, 'deferred', 'deferred'), ' until their date. ');
    if (expired) p.append(link(expired, 'optional ideas expired', 'expired'), ' after 10 days below the top 20. They stay in @todo.md and can be brought back.');
    if (p.childNodes.length) frag.append(p);
  }
  return frag;
}

const renderQueue = (t) => renderList('queue', t);
const renderInbox = (t) => renderList('inbox', t);

// Finished tasks, grouped by the day they were logged; a task reopened from here stays visible in its day until you leave.
function doneLog(rows, view, t) {
  const frag = document.createDocumentFragment();
  const limit = showMore.done || 120;
  const days = [];
  for (const item of rows.slice(0, limit)) {
    const day = item.done || item.group;
    if (days.at(-1)?.day !== day) days.push({ day, item, rows: [] });
    days.at(-1).rows.push(item);
  }
  for (const [k, g] of ghosts) {
    if (g.view !== view || !g.list || days.some((d) => d.day === g.list)) continue;
    const it = items.find((i) => keyOf(i) === k || i.id === k);
    if (it) days.push({ day: g.list, item: it, rows: [] });
  }
  for (const { day, item, rows: dayRows } of days) {
    let shown = dayRows;
    if (sort === 'manual' && filters.state === 'completed' && !filters.tag && !filters.at) {
      const seen = new Set();
      shown = [];
      for (const r of dayRows) {
        if (seen.has(r)) continue;
        shown.push(r);
        seen.add(r);
        if (!r.parent) {
          for (const sub of items.filter((c) => c.parent === keyOf(r))) {
            if (!seen.has(sub)) { shown.push(sub); seen.add(sub); }
          }
        }
      }
    }
    frag.append(section(item.done && day === item.done ? `${relDay(item.done, t)} · ${fmtDate(item.done)}` : day, dayRows.length));
    frag.append(listWithGhosts(shown, view, { list: day, flat: sort !== 'manual' }));
  }
  if (rows.length > limit) frag.append(moreButton('done', rows.length));
  frag.append(element('p', 'Older months are in archive/todo-archive.md: search finds them.', 'empty'));
  return frag;
}

function renderSuggested() {
  $('toolbar').replaceChildren();
  const frag = document.createDocumentFragment();
  const rows = items.filter((i) => i.section === 'suggested' && isOpen(i));
  frag.append(section('Suggested', rows.length));
  frag.append(element('p', 'Proposals from the pending-actions audit and agents. Accepting puts a task at the top of Queue; an agent tag only authorises work once you accept. Rejection reasons teach the audit.', 'empty'));
  if (!rows.length) frag.append(emptyNote('No suggestions waiting.', ''));
  frag.append(listWithGhosts(rows, 'suggested'));
  return frag;
}

function habitRows(t) {
  const wrap = element('div', undefined, 'habits');
  const toggles = new Map(local.outbox.filter((op) => op.type === 'habit').map((op) => [`${op.habit}|${op.date}`, op.done]));
  for (const habit of local.state?.habits || []) {
    const row = element('div', undefined, 'habit');
    const done = toggles.get(`${habit.id}|${t}`) ?? habit.days.find((d) => d.date === t)?.done;
    const box = element('button', undefined, 'box');
    box.type = 'button';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(!!done));
    box.ariaLabel = `${habit.name} today`;
    box.onclick = () => { act('habit', null, { habit: habit.id, date: t, done: !done }); buzz(); };
    const label = element('div');
    label.append(element('div', habit.name, 'name'), element('div', habit.rule, 'rule'));
    const dots = element('div', undefined, 'dots');
    dots.ariaLabel = 'Last 14 days';
    for (const d of habit.days) {
      const on = d.date === t ? done : d.done;
      const dot = element('i', undefined, (on ? 'done' : '') + (d.due ? '' : ' off'));
      dot.title = `${d.date}${on ? ' ✓' : ''}`;
      dots.append(dot);
    }
    row.dataset.state = done ? 'x' : ' ';
    row.append(box, label, dots);
    wrap.append(row);
  }
  return wrap;
}

function renderToday(t) {
  $('toolbar').replaceChildren();
  const frag = document.createDocumentFragment();
  const open = items.filter((i) => isOpen(i) && i.section !== 'suggested' && !isDeferred(i, t));
  const overdue = open.filter((i) => i.by && i.by < t && !i.estimated);
  const dueSoon = open.filter((i) => i.by && i.by >= t && daysBetween(t, i.by) <= 2 && !overdue.includes(i));
  const reminders = open.filter((i) => i.on && i.on <= t && !overdue.includes(i) && !dueSoon.includes(i));
  const lateEstimates = open.filter((i) => i.by && i.by < t && i.estimated && !reminders.includes(i));
  const prep = open.filter((i) => i.prep && i.by && daysBetween(t, i.by) <= 7 && ![...overdue, ...dueSoon, ...reminders].includes(i));
  const attention = items.filter((i) => i.run && ['review', 'blocked', 'failed', 'handoff'].includes(i.run.status) && isOpen(i));
  // What you have under way, in file order, unless it already shows above for its date or an agent's result.
  const shown = [...overdue, ...dueSoon, ...reminders, ...prep, ...lateEstimates, ...attention];
  const underway = open.filter((i) => (i.state === '>' || i.state === '.') && !shown.includes(i));
  const inbox = items.filter((i) => i.section === 'inbox' && isOpen(i)).length;
  const suggested = items.filter((i) => i.section === 'suggested' && isOpen(i)).length;
  const tiles = element('div', undefined, 'tiles');
  const tile = (n, label, href, hot) => { if (!n) return; const a = element('a', undefined, 'tile' + (hot && n ? ' hot' : '')); a.href = href; a.append(element('b', String(n)), element('span', label)); tiles.append(a); };
  tile(overdue.length, 'overdue', '#/today', true);
  tile(dueSoon.length + reminders.length, 'due or reminding', '#/today');
  tile(attention.length, 'agent results need you', '#/agents', true);
  tile(inbox, 'in Inbox', '#/inbox');
  tile(suggested, 'suggested', '#/suggested');
  if (tiles.children.length) frag.append(tiles);
  const block = (title, rows, note) => {
    if (!rows.length && !ghostsFor('today', title).length) return;
    frag.append(section(title, rows.length));
    if (note) frag.append(element('p', note, 'empty'));
    frag.append(listWithGhosts(rows, 'today', { list: title }));
  };
  block('Overdue', overdue);
  block('Due soon', dueSoon);
  block('Reminders', reminders);
  block('In progress', underway);
  block('Prepare', prep, 'Upcoming events with #PREP notes.');
  block('Estimated deadlines passed', lateEstimates);
  block('Agents need you', attention);
  if (local.state?.habits?.length) { frag.append(section('Habits')); frag.append(habitRows(t)); }
  const lists = (local.state?.lists || []).filter((l) => l.file === 'checklists');
  if (lists.length) {
    const a = element('a', 'Open');
    a.href = '#/lists';
    frag.append(section('Checklists', lists.length, a));
    const p = element('p', lists.map((l) => `${l.list} (${l.items.filter((i) => i.state === 'x').length}/${l.items.filter((i) => i.state !== null).length})`).join(' · '), 'empty');
    frag.append(p);
  }
  if (!overdue.length && !dueSoon.length && !reminders.length && !prep.length && !attention.length) {
    frag.append(emptyNote('Nothing urgent today.', ' Reminders, deadlines and #PREP show here.'));
  }
  return frag;
}

function ghostsFor(view, list = '') { return [...ghosts.values()].filter((g) => g.view === view && (g.list || '') === list); }

function renderAgents(t) {
  $('toolbar').replaceChildren();
  const frag = document.createDocumentFragment();
  const open = items.filter((i) => isOpen(i) && i.section === 'queue' && !isDeferred(i, t));
  const needs = items.filter((i) => i.run && ['review', 'blocked', 'failed', 'handoff', 'partial'].includes(i.run.status) && isOpen(i));
  const running = open.filter((i) => i.claim);
  const ready = open.filter((i) => i.agents?.length && !i.claim && !i.expired && !needs.includes(i));
  frag.append(element('p', AGENT_NOTE, 'empty'));
  frag.append(section('Needs you', needs.length));
  frag.append(needs.length || ghostsFor('agents', 'needs').length ? listWithGhosts(needs, 'agents', { list: 'needs' }) : emptyNote('Nothing waiting.', ''));
  frag.append(section('Running', running.length));
  if (running.length) frag.append(listWithGhosts(running, 'agents', { list: 'running' }));
  frag.append(section('Ready for agents', ready.length));
  frag.append(ready.length || ghostsFor('agents', 'ready').length ? listWithGhosts(ready, 'agents', { list: 'ready' }) : emptyNote('No tagged tasks.', ' Add @Codex, @Claude or @ChatGPT to a task.'));
  const runs = local.state?.runs || [];
  if (runs.length) {
    frag.append(section('Recent runs', runs.length));
    const ul = element('ul', undefined, 'notice-list');
    for (const r of runs.slice(0, 20)) {
      const li = element('li');
      li.append(element('time', new Date(r.time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })),
        element('b', `${r.agent} · ${r.status}`), ' ', r.summary || r.text || '');
      if (r.url) li.append(' ', reference('result', r.url));
      if (r.task) { const a = element('a', ' task'); a.href = `#/t/${r.task}`; li.append(a); }
      ul.append(li);
    }
    frag.append(ul);
  }
  return frag;
}

function moreButton(key, total) {
  const btn = element('button', `Show more (${total - (showMore[key] || (key === 'done' ? 120 : 150))} left)`);
  btn.type = 'button';
  btn.onclick = () => { showMore[key] = (showMore[key] || 120) + 200; render(); };
  return btn;
}

function renderLists() {
  $('toolbar').replaceChildren();
  const frag = document.createDocumentFragment();
  const lists = local.state?.lists || [];
  if (!lists.length) frag.append(emptyNote('No lists yet.', ' Add ## sections with - [ ] items to ~/Dropbox/notes/checklists.md.'));
  for (const l of lists) {
    const extra = l.reset ? element('button', 'Reset', 'quiet') : null;
    if (extra) { extra.type = 'button'; extra.onclick = () => { act('reset', null, { file: l.file, list: l.list }, `Reset ${l.list}`); }; }
    frag.append(section(l.list, l.items.filter((i) => i.state !== null).length, extra));
    if (l.file === 'Agent queue') frag.append(element('p', 'Read-only here: the dispatcher reads this file for batch work.', 'empty'));
    const ul = element('ul', undefined, 'checklist');
    const toggles = new Map(local.outbox.filter((op) => op.type === 'check' && op.file === l.file).map((op) => [op.fp, op.done]));
    for (const it of l.items) {
      const li = element('li', undefined, `depth-${Math.min(it.depth, 2)}${it.state === null ? ' note' : ''}`);
      const done = toggles.has(it.fp) ? toggles.get(it.fp) : it.state === 'x';
      li.dataset.state = done ? 'x' : it.state ?? '';
      if (it.state !== null && l.editable) {
        const box = element('button', undefined, 'box');
        box.type = 'button';
        box.setAttribute('role', 'checkbox');
        box.setAttribute('aria-checked', String(done));
        box.ariaLabel = it.text;
        box.onclick = () => act('check', null, { file: l.file, fp: it.fp, done: !done });
        li.append(box);
      }
      li.append(inline(it.text));
      ul.append(li);
    }
    frag.append(ul);
  }
  return frag;
}

function renderNotifications() {
  $('toolbar').replaceChildren();
  const frag = document.createDocumentFragment();
  const rows = local.state?.notifications || [];
  frag.append(section('Notifications', rows.length));
  const ul = element('ul', undefined, 'notice-list');
  for (const n of rows) {
    const li = element('li');
    li.append(element('time', new Date(n.time).toLocaleString()), element('b', n.title), ' ', n.body || '');
    if (n.task) { const a = element('a', ' open'); a.href = `#/t/${n.task}`; li.append(a); }
    ul.append(li);
  }
  frag.append(rows.length ? ul : emptyNote('No notifications yet.', ''));
  return frag;
}

function renderSearch(t) {
  const frag = document.createDocumentFragment();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const { state } = searchBy;
  const pool = items.filter((i) => i.state !== null && matches(i, words) && inState(i, state, t));
  // An unfinished task filed in the archive is not open work: only Any state shows it.
  const archived = archive.q === query ? archive.items.filter((i) => !state || (!isOpen(i) && inState(i, state, t))) : [];
  toolbar('search', [...pool, ...archived]);
  const found = filterSort(byRelevance(pool, words), searchBy);
  frag.append(section(`Matches in @todo.md`, found.length));
  frag.append(found.length || ghostsFor('search', 'current').length ? listWithGhosts(found.slice(0, 200), 'search', { list: 'current', flat: true }) : emptyNote('No current tasks match.', ''));
  if (archive.q === query) {
    const old = filterSort(byRelevance(archived, words), searchBy);
    frag.append(section('Archive', old.length));
    if (old.length) frag.append(list(old.slice(0, 200), { flat: true }));
  } else frag.append(element('p', 'Searching the archive…', 'empty'));
  return frag;
}

// A search is logged once you pause, with what it found: searches that find nothing, or that you repeat, are the
// filters and views the app is missing.
let archiveTimer, searchTimer;
$('search').addEventListener('input', () => {
  query = $('search').value.trim();
  if (!query) clearSearch();
  // Tasks finished in the last search stay in place there, not in this one.
  for (const [k, g] of ghosts) if (g.view === 'search') ghosts.delete(k);
  render();
  clearTimeout(searchTimer);
  if (query) searchTimer = setTimeout(() => track('search', { q: query.slice(0, 80), hits: content.querySelectorAll('.task').length,
    archive: archive.q === query ? archive.items.length : null }), 2000);
  clearTimeout(archiveTimer);
  if (query) archiveTimer = setTimeout(async () => {
    const q = query;
    try { archive = { q, items: await searchArchive(q) }; } catch { archive = { q, items: [] }; }
    if (q === query) render();
  }, 250);
});
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { clearSearch(); render(); $('search').blur(); }
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); }
});

let recovery;

function recoveryTask(version) {
  const [first, ...body] = version.markdown.trimEnd().split(/\r?\n/);
  const indent = first.match(/^ */)[0].length;
  const title = first.trimStart().replace(/^-\s+\[[ x.>]\]\s+/, '').replace(/\s*<!-- id:[a-z0-9]+ -->\s*$/, '');
  return { title, body: body.map((line) => line.slice(indent + 2)).join('\n') };
}

function recoveryPreview(parent, version) {
  const { title, body } = recoveryTask(version);
  const preview = element('div', undefined, 'recovery-preview');
  preview.append(element('small', [version.month, version.group].filter(Boolean).join(' · ')), markdown(title));
  if (body) preview.append(markdown(body));
  parent.append(preview);
}

// A change an external save undid, shown as two versions side by side: the state, the place and every word that
// differs are marked, so "done in one, open in the other" is visible at a glance.
const STATE_WORDS = { x: 'done', '>': 'started', '.': 'partly done', ' ': 'open' };
const STATE_MARKS = { done: '☑', started: '▶', 'partly done': '◐', open: '☐', skipped: '⊘' };

function versionState(version) {
  const m = version?.markdown?.match(/^\s*-\s+\[([ x.>])\]\s+(#(?:SKIP|DROP)\b)?/i);
  return !m ? '' : m[2] ? 'skipped' : STATE_WORDS[m[1]];
}

function versionPlace(version) {
  if (!version) return '';
  if (version.section === 'done') return `Done · ${version.group}`;
  return [version.group || version.section, version.month].filter(Boolean).join(' · ');
}

function differenceSummary(app, file) {
  if (!file) return 'Missing from the file now.';
  if (!app) return 'The app change removed it.';
  const a = recoveryTask(app), f = recoveryTask(file);
  const appBits = [], fileBits = [];
  if (versionState(app) !== versionState(file)) { appBits.push(versionState(app)); fileBits.push(versionState(file)); }
  if (versionPlace(app) !== versionPlace(file)) { appBits.push(versionPlace(app)); fileBits.push(versionPlace(file)); }
  if (a.title.replace(/^#(SKIP|DROP)\b.*?\.\s*/i, '') !== f.title.replace(/^#(SKIP|DROP)\b.*?\.\s*/i, '')) fileBits.push('wording differs');
  if (a.body.trim() !== f.body.trim()) fileBits.push('details differ');
  if (!fileBits.length) return 'Same in both.';
  return (appBits.length ? `In the app: ${appBits.join(', ')}. ` : '') + `In the file: ${fileBits.join(', ')}.`;
}

function keptTokens(a, b) {
  const n = a.length, m = b.length;
  if (n * m > 250000) return [new Set(), new Set()];
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const keepA = new Set(), keepB = new Set();
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { keepA.add(i++); keepB.add(j++); } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return [keepA, keepB];
}

function marked(parent, tokens, kept, other) {
  tokens.forEach((token, i) => parent.append(!other || kept.has(i) || !token.trim() ? token : element('mark', token)));
}

function versionCard(label, version, other, missing) {
  const card = element('section', undefined, 'version-card');
  card.append(element('h3', label));
  if (!version) { card.append(element('p', missing, 'recovery-note')); return card; }
  const state = versionState(version), place = versionPlace(version);
  const chips = element('div', undefined, 'version-chips');
  const stateChip = element(other && state !== versionState(other) ? 'mark' : 'span', `${STATE_MARKS[state] || ''} ${state}`.trim(), 'chip');
  const placeChip = element(other && place !== versionPlace(other) ? 'mark' : 'span', place, 'chip');
  chips.append(stateChip, placeChip);
  const mine = recoveryTask(version), theirs = other ? recoveryTask(other) : null;
  const words = mine.title.split(/(\s+)/), otherWords = theirs ? theirs.title.split(/(\s+)/) : [];
  const title = element('p', undefined, 'version-title');
  marked(title, words, keptTokens(words, otherWords)[0], theirs);
  card.append(chips, title);
  if (mine.body.trim()) {
    const lines = mine.body.split('\n'), otherLines = theirs ? theirs.body.split('\n') : [];
    const kept = keptTokens(lines, otherLines)[0];
    const body = element('div', undefined, 'version-body');
    lines.forEach((line, i) => body.append(element(theirs && !kept.has(i) && line.trim() ? 'mark' : 'div', line || ' ')));
    card.append(body);
  }
  return card;
}

function compareVersions(app, file, labels = ['Your app change', 'In the file now'], result) {
  const wrap = element('div', undefined, 'version-compare');
  wrap.append(versionCard(labels[0], app, file, 'The app change removed it.'), versionCard(labels[1], file, app, 'Not in the file.'));
  // What the suggested choice would write, marked against the file
  if (result) wrap.append(versionCard(result.label, result.version, file, ''));
  return wrap;
}

function resolveChange(conflict, change, choice) {
  const extra = choice === 'restore' ? { markdown: (change.after || change.last_seen).markdown } : {};
  act('resolve', null, { conflict: conflict.conflict, original: change.op, base: local.state.rev, choice, ...extra },
    change.recommend?.label);
}

const AUTOS_SEEN = 'todo-autos-seen';

function recoveryDisclosure(parent, title) {
  const details = element('details', undefined, 'recovery-disclosure');
  details.name = 'recovery-options';
  details.append(element('summary', title));
  parent.append(details);
  return details;
}

function openRecovery(conflict, change) {
  const dialog = $('recovery');
  const body = $('recovery-body');
  const base = local.state.rev;
  const sameId = change.current.filter((version) => version.match === 'Same task ID');
  const current = sameId.length === 1 ? sameId[0] : null;
  const saved = change.last_seen || change.after || change.before;
  const latest = current || saved;
  const actions = element('div', undefined, 'row recovery-actions');
  const status = $('recovery-status');
  const rec = change.recommend || { choice: 'keep', label: 'Keep the file' };
  const message = element('p', sameId.length > 1 ? 'More than one task uses the original ID.'
    : !saved ? 'The original task text is unavailable.' : `Suggested: ${rec.label}. ${rec.why || ''}`);
  const preview = compareVersions(change.after || saved, change.file || current, undefined,
    rec.result && { label: `After “${rec.label}”`, version: rec.result });
  body.replaceChildren(status, message, preview, actions);

  const previous = local.failed.findLast((f) => f.op.original === change.op);
  const pending = local.outbox.find((op) => op.original === change.op)?.id
    || (recovery?.original === change.op && recovery.pending);
  const writeButton = (parent, label, run, cls) => {
    button(parent, label, run, cls).dataset.recoveryWrite = '';
  };
  const decide = (choice, extra = {}) => {
    if (local.state.rev !== base || recovery.pending) return;
    const op = act('resolve', null, { conflict: conflict.conflict, original: change.op, base, choice, ...extra });
    recovery.pending = op.id;
    recovery.error = '';
    updateRecovery();
  };
  const primary = button(actions, rec.label, () => decide(rec.choice, rec.choice === 'restore'
    ? { markdown: (change.after || saved).markdown } : {}), 'primary');
  primary.dataset.recoveryWrite = '';
  const keep = rec.choice === 'keep' ? primary : button(actions, 'Keep the file', () => decide('keep'));
  if (rec.choice === 'keep' && change.action && (change.file || current)) writeButton(actions, 'Apply my change again', () => decide('reapply'));
  let editing;
  const editHere = (host, source, destination, trigger, related = false) => {
    editing?.remove();
    const key = related ? change.op + ':' + (destination.id || destination.line + ':' + recoveryTask(destination).title) : change.op;
    const editor = element('div', undefined, 'recovery-editor');
    const label = element('label', destination
      ? related ? 'Edit the related task' : 'Edit the current task'
      : 'Edit the task to restore');
    const area = element('textarea');
    label.htmlFor = area.id = 'recovery-markdown';
    area.spellcheck = false;
    area.value = recoveryDrafts[key] ?? source.markdown;
    area.rows = Math.max(14, area.value.split('\n').length + 2);
    area.oninput = () => { recoveryDrafts[key] = area.value; persistDrafts(); };
    editing = editor;
    editor.append(label, area);
    if (related && saved) {
      const copy = element('details');
      copy.append(element('summary', 'Saved task text to copy'), element('pre', saved.markdown));
      editor.append(copy);
    }
    const row = element('div', undefined, 'row');
    if (destination) {
      writeButton(row, 'Save to this task', () => decide('replace', { line: destination.line, markdown: area.value }), 'primary');
    } else {
      writeButton(row, 'Restore task', () => decide('restore', { markdown: area.value }), 'primary');
    }
    button(row, 'Cancel', () => { editor.remove(); trigger.focus(); });
    editor.append(row);
    host.append(editor);
    updateRecovery();
    area.focus();
  };
  const offerEdit = (row, host, label, version, destination, related = false) => {
    const edit = button(row, label, () => editHere(host, version, destination, edit, related));
  };
  const allowEdit = change.manual && sameId.length < 2;
  const inline = element('div');
  body.append(inline);
  if (allowEdit && latest) {
    offerEdit(actions, inline, recoveryDrafts[change.op] != null ? 'Resume draft…' : current ? 'Edit task…' : 'Review & restore…', latest, current);
  }

  const versions = [
    ['Last seen with its original ID', change.last_seen],
    ['After the app change', change.after],
    ['Before the app change', change.before],
  ].filter(([, version], i) => i > 0 || (version && version.markdown !== change.after?.markdown));
  if (change.action || versions.some(([, version]) => version)) {
    const history = recoveryDisclosure(body, 'Earlier versions');
    const pickerLabel = element('label', 'Version');
    const picker = element('select');
    pickerLabel.htmlFor = picker.id = 'recovery-version';
    const view = element('div');
    for (const [label, version] of versions) {
      const option = element('option', label + (version ? '' : ' (no task)'));
      picker.append(option);
    }
    const showVersion = () => {
      const [label, version] = versions[picker.selectedIndex];
      view.replaceChildren();
      if (version) recoveryPreview(view, version);
      else view.append(element('p', 'There was no task in this version.'));
      const options = element('div', undefined, 'row');
      view.append(options);
      if (allowEdit && version) offerEdit(options, view, 'Edit this version…', version, current);
      if (label === 'After the app change' && change.action) {
        writeButton(options, 'Retry original action', () => decide('reapply'));
        if (change.retry_error) view.append(element('p', change.retry_error, 'recovery-note'));
      }
      updateRecovery();
    };
    history.append(pickerLabel, picker, view);
    picker.onchange = showVersion;
    history.addEventListener('toggle', () => { if (history.open && !view.childElementCount) showVersion(); });
  }

  if (change.manual) {
    const suggestions = change.current.filter((version) => version !== current);
    const related = recoveryDisclosure(body, 'Related tasks' + (suggestions.length ? ' (' + suggestions.length + ')' : ''));
    const matchesBox = element('div');
    const search = element('input');
    search.type = 'search';
    search.placeholder = 'Find another task';
    search.setAttribute('aria-label', search.placeholder);
    const showMatches = () => {
      const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const found = words.length ? local.state.items.filter((item) => matches(item, words)).slice(0, 20) : [];
      const rows = words.length ? found.map((item) => change.current.find((v) => v.line === item.line) || ({
        ...item, match: 'Search result',
        markdown: ' '.repeat(item.indent) + '- [' + item.state + '] ' + item.text + '\n' + item.body,
      })) : suggestions;
      matchesBox.replaceChildren();
      const showMatch = (parent, version) => {
        parent.append(element('small', version.match, 'recovery-note'));
        recoveryPreview(parent, version);
        const options = element('div', undefined, 'row');
        parent.append(options);
        offerEdit(options, parent, 'Edit this task…', version, version, true);
      };
      if (rows.length === 1) {
        showMatch(matchesBox, rows[0]);
        return;
      }
      const list = element('div', undefined, 'recovery-matches');
      matchesBox.append(list);
      const selected = element('div');
      for (const version of rows) {
        const { title } = recoveryTask(version);
        const link = button(list, title, () => {
          const expand = link.getAttribute('aria-expanded') === 'false';
          for (const control of list.querySelectorAll(':scope > button')) {
            control.setAttribute('aria-expanded', String(control === link && expand));
          }
          selected.remove();
          selected.replaceChildren();
          if (!expand) return;
          link.after(selected);
          showMatch(selected, version);
        });
        link.setAttribute('aria-expanded', 'false');
      }
      if (!rows.length) matchesBox.append(element('p', words.length ? 'No matching tasks.' : 'No suggested matches.'));
    };
    search.oninput = showMatches;
    related.append(matchesBox, search);
    related.addEventListener('toggle', () => { if (related.open && !matchesBox.childElementCount) showMatches(); });
  }

  const refresh = button(body, 'Review latest file', () => {
    for (const c of local.state.conflicts) {
      const latest = c.changes?.find((v) => v.op === change.op);
      if (latest) { openRecovery(c, latest); return; }
    }
  });
  status.after(refresh);
  recovery = { base, conflict: conflict.conflict, original: change.op, keep, refresh, pending,
    error: previous?.error };
  updateRecovery();
  if (!dialog.open) dialog.showModal();
}

function updateRecovery() {
  if (!recovery || !local.state) return;
  const { base, conflict, original, keep, refresh, pending } = recovery;
  const open = local.state.conflicts.some((c) => c.changes?.some((v) => v.op === original));
  if (!open) {
    for (const key of Object.keys(recoveryDrafts)) {
      if (key === original || key.startsWith(original + ':')) delete recoveryDrafts[key];
    }
    persistDrafts();
    if ($('recovery').open) $('recovery').close();
    recovery = undefined;
    return;
  }
  const failed = pending && local.failed.find((f) => f.op.id === pending);
  if (failed) { recovery.error = failed.error; recovery.pending = null; }
  const stale = base !== local.state.rev || !local.state.conflicts.some((c) => c.conflict === conflict);
  keep.disabled = stale || !!recovery.pending;
  for (const control of $('recovery').querySelectorAll('[data-recovery-write]')) {
    control.disabled = keep.disabled || !local.state.writes;
  }
  refresh.hidden = !stale;
  $('recovery-status').textContent = recovery.pending ? 'Saving your decision…'
    : stale ? 'The file changed. Review the latest version. Your draft is saved.' : recovery.error || '';
}

function renderBanners() {
  updateRecovery();
  const wrap = $('banners');
  wrap.replaceChildren();
  const state = local.state;
  if (!state) return;
  if (state.readonly) {
    const b = element('div', undefined, 'banner');
    b.append(element('strong', 'Read-only. '), state.readonly);
    wrap.append(b);
  }
  unsavedBanners(wrap);
  for (const c of state.conflicts || []) {
    const b = element('details', undefined, 'banner');
    const summary = element('summary');
    summary.append(element('strong', 'Needs attention. '), c.message || c.type);
    b.append(summary);
    const row = element('div', undefined, 'row');
    const choice = (label, value) => button(row, label, () => act('resolve', null, { conflict: c.conflict, choice: value }, label));
    if (c.type === 'overwritten' && c.changes) {
      const changes = element('ul', undefined, 'recovery-changes');
      for (const change of c.changes) {
        const entry = element('li');
        const shown = change.file || change.after || change.last_seen || change.before;
        entry.append(element('b', shown ? recoveryTask(shown).title : change.task || 'App change'),
          element('div', differenceSummary(change.after, change.file), 'recovery-note'));
        const actions = element('div', undefined, 'row');
        if (change.recommend) {
          const suggested = button(actions, change.recommend.label, () => resolveChange(c, change, change.recommend.choice), 'primary');
          suggested.disabled = !state.writes || local.outbox.some((op) => op.original === change.op);
          suggested.title = change.recommend.why || '';
        }
        button(actions, 'Compare', () => openRecovery(c, change));
        entry.append(actions);
        changes.append(entry);
      }
      b.open = true;
      b.append(changes);
    } else if (c.type === 'overwritten') {
      choice('Reapply my changes', 'reapply');
      choice('Keep the file', 'keep');
    }
    if (c.type === 'shrunk') { choice('Restore previous version', 'restore'); choice('The file is right', 'confirm'); }
    if (c.type === 'dropbox-copy') choice('I merged it: archive the copy', 'archive');
    if (c.type === 'result') choice('Dismiss (the result stays saved)', 'dismiss');
    if (c.url) row.append(reference('Open result', c.url));
    if (!c.changes && c.tasks?.length) { const a = element('a', 'Show task', 'button-link'); a.href = `#/t/${c.tasks[0]}`; row.append(a); }
    if (row.childElementCount) b.append(row);
    if (c.diff) { const pre = element('pre', c.diff); b.append(pre); }
    wrap.append(b);
  }
  const seen = Number(localStorage.getItem(AUTOS_SEEN) || 0);
  const autos = (state.autos || []).filter((a) => a.seq > seen);
  if (autos.length) {
    const b = element('details', undefined, 'banner info');
    const summary = element('summary');
    summary.append(element('strong', 'Sorted out. '), autos.length === 1 ? 'An external save undid an app change; the app settled it.'
      : `External saves undid ${autos.length} app changes; the app settled them.`);
    const list = element('ul', undefined, 'recovery-changes');
    for (const a of autos) {
      const entry = element('li');
      entry.append(element('b', recoveryTask(a.file || a.app).title), element('div', a.summary, 'recovery-note'));
      const actions = element('div', undefined, 'row');
      const holder = element('div');
      const toggle = button(actions, 'Differences', () => {
        const show = !holder.childElementCount;
        holder.replaceChildren(...(show ? [compareVersions(a.app, a.file, ['App change', a.choice === 'keep' ? 'File (kept)' : 'File had (older copy)'])] : []));
        toggle.setAttribute('aria-expanded', String(show));
      });
      toggle.setAttribute('aria-expanded', 'false');
      const link = element('a', 'Show task', 'button-link');
      link.href = `#/t/${a.task}`;
      actions.append(link);
      entry.append(actions, holder);
      list.append(entry);
    }
    const row = element('div', undefined, 'row');
    button(row, 'Dismiss', () => { localStorage.setItem(AUTOS_SEEN, String(Math.max(...autos.map((a) => a.seq)))); renderBanners(); });
    b.append(summary, list, row);
    wrap.append(b);
  }
  const failed = local.failed.filter((f) => !f.dismissed).slice(-3);
  if (failed.length) {
    const b = element('div', undefined, 'banner');
    b.append(element('strong', `${failed.length} change(s) not applied. `));
    for (const f of failed) b.append(element('div', `${f.op.type}${f.op.task ? ' “' + (f.op.task.text || '').slice(0, 60) + '”' : ''}: ${f.error}`));
    const row = element('div', undefined, 'row');
    button(row, 'Dismiss', () => save((s) => ({ ...s, failed: s.failed.map((x) => ({ ...x, dismissed: true })) })));
    b.append(row);
    wrap.append(b);
  }
  if (!navigator.onLine && local.outbox.length) {
    const b = element('div', `Offline: ${local.outbox.length} change(s) are saved on this device and will sync when you reconnect.`, 'banner info');
    wrap.append(b);
  }
}

function counts(t) {
  const open = items.filter((i) => isOpen(i) && !isDeferred(i, t));
  const today = open.filter((i) => i.section !== 'suggested' && ((i.by && i.by <= addDays(t, 2) && !i.estimated) || (i.on && i.on <= t))).length;
  const queue = open.filter((i) => i.section === 'queue' && !i.expired).length;
  const inbox = open.filter((i) => i.section === 'inbox').length;
  const agents = items.filter((i) => i.run && ['review', 'blocked', 'failed', 'handoff'].includes(i.run.status) && isOpen(i)).length;
  return { today, queue, inbox, agents };
}

// Opening and collapsing a task, noticed at render so that every path counts: how it was opened and closed, how long
// it stayed open, how far the page scrolled meanwhile (a control out of reach shows up here) and how many changes.
function noteOpen() {
  if (opened) track('close', { task: opened.key, how: openHow || how(), ms: Date.now() - opened.at, scrolled: opened.scrolled, ops: opened.ops });
  opened = openKey && openKey !== NEW ? { key: openKey, at: Date.now(), y: scrollY, scrolled: 0, ops: 0 } : null;
  if (opened) track('open', { task: openKey, how: openHow || how() });
  openHow = '';
}
addEventListener('scroll', () => { if (opened) opened.scrolled = Math.max(opened.scrolled, Math.round(Math.abs(scrollY - opened.y))); }, { passive: true });

function render(now = false) {
  if (pointerHeld && !now) { renderPending = true; return; }
  const began = performance.now();
  if ((opened?.key ?? undefined) !== (openKey === NEW ? undefined : openKey)) noteOpen();
  const t = today();
  items = project(local.state, local.outbox, t);
  if (local.state) followIds();
  const r = route();
  const view = query ? 'search' : r.view;
  const c = counts(t);
  for (const a of document.querySelectorAll('#tabs a')) {
    a.querySelector('b').textContent = c[a.dataset.view] || '';
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  document.title = c.today ? `TODO (${c.today})` : 'TODO';
  renderStatus();
  renderBanners();
  if (!local.state) return;
  const active = document.activeElement;
  const focused = active?.closest?.('.task')?.dataset.key;
  const fieldName = active?.dataset?.field;
  const typing = fieldName && (active.tagName === 'TEXTAREA' || active.type === 'text');
  const caret = typing ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  const builders = { today: renderToday, queue: renderQueue, inbox: renderInbox, agents: renderAgents,
    suggested: renderSuggested, lists: renderLists, notifications: renderNotifications, search: renderSearch };
  const frag = (builders[view] || renderQueue)(t);
  // The box being typed in moves into the new list as it is (same element, value, caret and listeners), so a sync
  // never interrupts typing or saves half-typed text.
  let kept = null;
  if (typing && focused) {
    const field = `[data-field="${fieldName}"]`;
    const twin = frag.querySelector(`.task[data-key="${CSS.escape(focused)}"] ${field}`)
      ?? (openKey ? frag.querySelector(`.task[data-key="${CSS.escape(openKey)}"] ${field}`) : null);
    if (twin) { rendering = true; twin.replaceWith(active); kept = active; }
  }
  rendering = true;
  content.replaceChildren(frag);
  rendering = false;
  updateLists();
  if (focused && fieldName) {
    // A re-render (a sync, another device's change) must never disturb what you are typing: keep the text and the caret.
    // The row's key may have changed meanwhile (a task gets its ID on first action), so fall back to the open task.
    const field = `[data-field="${fieldName}"]`;
    const again = kept ?? document.querySelector(`.task[data-key="${CSS.escape(focused)}"] ${field}`)
      ?? (openKey ? document.querySelector(`.task[data-key="${CSS.escape(openKey)}"] ${field}`) : null);
    if (again) {
      again.focus({ preventScroll: true });
      if (caret) try { again.setSelectionRange(...caret); } catch {}
    }
  } else if (focused) focusTask(focused, false, true);
  const ms = performance.now() - began;
  if (ms > 100) track('slow-render', { ms: Math.round(ms), view, rows: content.querySelectorAll('.task').length });
}

// Typeahead for @ tags, from what the file already uses.
function updateLists() {
  const counts = {};
  for (const name of ['Claude', 'ChatGPT', 'Codex', 'Pi']) counts[name] = 0.5;
  for (const i of items) for (const m of i.mentions || []) counts[m] = (counts[m] || 0) + 1;
  const names = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const ml = $('mention-list');
  if (ml.dataset.sig !== names.join()) { ml.dataset.sig = names.join(); ml.replaceChildren(...names.map((n) => { const o = element('option'); o.value = n; return o; })); }
}

function focusTask(key, scroll = true, quiet = false) {
  const row = document.querySelector(`.task[data-key="${CSS.escape(key)}"]`);
  if (!row) return;
  row.focus({ preventScroll: true });
  if (scroll && !quiet) row.scrollIntoView({ block: 'nearest', behavior: motion() ? 'smooth' : 'auto' });
}

function markSelected() {
  for (const row of document.querySelectorAll('.task')) row.setAttribute('aria-selected', String(row.dataset.key === selectedKey));
}

function visibleRows() { return [...document.querySelectorAll('#content .task')]; }

function moveSelection(delta) {
  const rows = visibleRows();
  if (!rows.length) return;
  const index = rows.findIndex((r) => r.dataset.key === selectedKey);
  const next = rows[Math.max(0, Math.min(rows.length - 1, index < 0 ? 0 : index + delta))];
  selectedKey = next.dataset.key;
  markSelected();
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest' });
}

function selected() { return items.find((i) => keyOf(i) === selectedKey) ?? (ghosts.has(selectedKey) && items.find((i) => i.id === selectedKey)); }

// ------------------------------------------------------------------ keyboard

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || document.querySelector('dialog[open]') || e.target.closest('input, textarea, select')) {
    if (e.key === 'Escape' && e.target.id === 'search') return;
    return;
  }
  if (e.ctrlKey || e.metaKey) return;
  const item = selected();
  const key = e.key;
  const row = item && document.querySelector(`#content .task[data-key="${CSS.escape(keyOf(item))}"]`);
  if (e.altKey && (key === 'ArrowUp' || key === 'ArrowDown') && row?.parentElement.querySelector('.handle')) {
    e.preventDefault();
    stepVertical(item, key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (e.altKey && (key === 'ArrowRight' || key === 'ArrowLeft') && item && isOpen(item)) {
    e.preventDefault();
    if (key === 'ArrowRight') indentTask(item);
    else promoteTask(item);
    return;
  }
  if (e.altKey) return;
  const map = {
    j: () => moveSelection(1), ArrowDown: () => moveSelection(1), k: () => moveSelection(-1), ArrowUp: () => moveSelection(-1),
    n: () => openNew(), N: () => (item && isOpen(item) && item.section !== 'suggested' ? openNew(item.section, '', 'key', item) : openNew()),
    a: () => openNew(), '/': () => $('search').focus(), '?': () => $('help').showModal(),
    u: () => undo(), c: () => { ghosts.clear(); render(); },
    1: () => go('#/queue'), 2: () => go('#/today'), 3: () => go('#/inbox'), 4: () => go('#/agents'),
    Escape: () => { if (openKey) { const k = openKey; commitDraft(k); openKey = editingKey = undefined; openHow = 'esc'; render(); focusTask(k); } },
  };
  const itemMap = item ? {
    x: () => complete(item), ' ': () => complete(item), Enter: () => toggleOpen(keyOf(item)),
    e: () => (openKey === keyOf(item) ? startEditing(keyOf(item)) : toggleOpen(keyOf(item), 'text')),
    s: () => { if (isOpen(item)) { rememberGhost(item); act('skip', item, { reason: '', tag: 'SKIP' }, 'Skipped'); } },
    d: () => openKey !== keyOf(item) && toggleOpen(keyOf(item), 'date'),
    t: () => (isOpen(item) || ghosts.has(keyOf(item))) && toTop(item),
    ']': () => isOpen(item) && indentTask(item),
    '[': () => isOpen(item) && promoteTask(item),
    '>': () => isOpen(item) && setState(item, item.state === '>' ? ' ' : '>'),
    '.': () => isOpen(item) && setState(item, item.state === '.' ? ' ' : '.'),
  } : {};
  const fn = itemMap[key] || map[key];
  if (fn) { e.preventDefault(); fn(); }
});

// ------------------------------------------------------------------ toast, theme, settings, push

function toast(message, undoTarget) {
  $('toast').hidden = false;
  $('toast').firstChild.textContent = message;
  toastUndo = undoTarget;
  $('toast-undo').hidden = !undoTarget;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, undoTarget ? 6000 : 2500);
}
$('toast-undo').onclick = () => { $('toast').hidden = true; void undo(toastUndo); };

const showTheme = (theme) => { $('theme').title = $('theme').ariaLabel = `Theme: ${window.theme.names[theme]} (change)`; };
showTheme(window.theme.get());
$('theme').onclick = () => { const theme = window.theme.next(); showTheme(theme); toast(`Theme: ${window.theme.names[theme]}`); };
const showDevice = () => { $('device-name-current').textContent = deviceName() || 'Not named'; };
void initializeDevice().then(showDevice);
addEventListener('device-name-changed', showDevice);
$('rename-device').onclick = () => openDeviceNameDialog();

$('open-settings').onclick = async () => {
  const prefs = local.state?.prefs || {};
  for (const input of document.querySelectorAll('[data-pref]')) {
    if (input.type === 'checkbox') input.checked = !!prefs[input.dataset.pref];
    else input.value = prefs[input.dataset.pref] || '';
  }
  $('settings').showModal();
  await showPushStatus();
};
for (const input of document.querySelectorAll('[data-pref]')) {
  input.onchange = () => act('prefs', null, { prefs: { [input.dataset.pref]: input.type === 'checkbox' ? input.checked : input.value } });
}

async function showPushStatus() {
  const status = $('push-status');
  if (!('PushManager' in window) || !navigator.serviceWorker) { status.textContent = 'This browser does not support push notifications.'; return; }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  status.textContent = Notification.permission === 'denied' ? 'Notifications are blocked for this site in browser settings.' :
    sub ? 'Enabled on this device.' : 'Not enabled on this device.';
  $('push-enable').textContent = sub ? 'Re-register this device' : 'Enable on this device';
  $('push-disable').hidden = !sub;
}

$('push-disable').onclick = async () => {
  try {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) { await postJSON('push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
    toast('Notifications off on this device');
  } catch (error) { toast(`Could not turn off: ${error.message}`); }
  await showPushStatus();
};

$('push-enable').onclick = async () => {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Permission not granted');
    const { key } = await getJSON('push/key');
    const reg = await navigator.serviceWorker.ready;
    const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - key.length % 4) % 4)), (c) => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    await postJSON('push/subscribe', { subscription: sub.toJSON(), name: deviceName() });
    toast('Notifications enabled');
  } catch (error) {
    toast(`Could not enable: ${error.message}`);
  }
  await showPushStatus();
};
$('push-test').onclick = async () => {
  try { const r = await postJSON('push/test', {}); toast(r.devices ? `Test sent to ${r.devices} device(s)` : 'No devices registered'); } catch (error) { toast(error.message); }
};

// ------------------------------------------------------------------ start

(async () => {
  local = (await db()) ?? empty();
  // The app always starts on Queue, also where an installed copy still has its old start page, Today. Reloading Today
  // stays on it, and the Today shortcut says so in its link (#/today?open=1).
  if (!sessionStorage.getItem('todo-tab') && location.hash === '#/today') history.replaceState(null, '', `${location.pathname}${location.search}#/queue`);
  // One tab at a time: after a crash the browser reopens them together, and each entry must go to one of them.
  await (navigator.locks ? navigator.locks.request('todo-drafts', restoreDrafts) : restoreDrafts()).catch(() => {});
  // Android share target: text and URLs arrive as query parameters.
  const shared = new URLSearchParams(location.search);
  const sharedText = ['title', 'text', 'url'].map((k) => shared.get(k)).filter(Boolean);
  if (sharedText.length) {
    history.replaceState(null, '', location.pathname + '#/inbox');
  }
  // A task still being added when the page closed reopens in its list.
  if (newTask && route().view !== newTask.section) history.replaceState(null, '', `${location.pathname}#/${newTask.section}`);
  const r = route();
  if (r.params.get('s')) filters.state = r.params.get('s');
  render();
  if (r.view === 't' && local.state) openTask(r.arg);
  if (sharedText.length) openNew('inbox', [...new Set(sharedText)].join(' '), 'share');
  // The "Add a task" app shortcut.
  else if (r.params.get('add')) { history.replaceState(null, '', location.pathname + '#/' + r.view); openNew(undefined, '', 'shortcut'); }
  // An edit left unsaved by a reload or a crash: show it, in the list it belongs to.
  else if (openKey && openKey !== NEW && r.view !== 't' && itemAt(openKey) && !document.querySelector(`#content .task[data-key="${CSS.escape(openKey)}"]`)) openTask(openKey);
  else if (openKey) requestAnimationFrame(() => document.querySelector(`#content .task[data-key="${CSS.escape(openKey)}"]`)?.scrollIntoView({ block: 'center' }));
  await runSync();
  if (r.view === 't') openTask(r.arg);
})();

// How the app is used, to find what gets in the way: which actions, by which input (touch, mouse, key, swipe, drag)
// and from where (an open task, a row, the toolbar), how long things take, what was undone or abandoned, repeated taps
// and errors. Events wait in local storage and go in batches to Plutonium's private TODO folder (never Dropbox).
// They hold task IDs, never task text. todo/usage-review.md is the prompt that reads them.
const KEY = 'todo-usage';
const MAX = 3000;
const session = Math.random().toString(36).slice(2, 10);
let queue = [];
try { queue = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch {}
let n = 0, timer, sending = false;
let input = 'touch', region = 'page', override = '';

export function track(event, data = {}) {
  queue.push({ t: new Date().toISOString(), s: session, n: n++, e: event, ...data });
  if (queue.length > MAX) queue = queue.slice(-MAX);
  save();
  clearTimeout(timer);
  timer = setTimeout(flush, queue.length >= 40 ? 0 : 30000);
}

// How the current action was made: "touch:panel", "mouse:row", "key", or what `as()` says (swipe, drag).
export const how = () => override || (input === 'key' ? 'key' : `${input}:${region}`);
export function as(kind, fn) {
  const before = override;
  override = kind;
  try { return fn(); } finally { override = before; }
}

const save = () => { try { localStorage.setItem(KEY, JSON.stringify(queue)); } catch {} };

async function flush() {
  if (sending || !queue.length || !navigator.onLine) return;
  sending = true;
  const batch = queue.slice(0, 500);
  try {
    const response = await fetch('/todo/api/usage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: batch }), cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (response.ok) { queue = queue.slice(batch.length); save(); }
  } catch {} finally { sending = false; }
  if (queue.length) timer = setTimeout(flush, 60000);
}

// Leaving the page sends what is left. The server drops repeats by session and number, so a beacon that overlaps a
// fetch costs nothing.
function beacon() {
  if (!queue.length || !navigator.sendBeacon) return;
  const batch = queue.slice(0, 500);
  if (navigator.sendBeacon('/todo/api/usage', new Blob([JSON.stringify({ events: batch })], { type: 'application/json' }))) {
    queue = queue.slice(batch.length);
    save();
  }
}

// What a target is, without its text (task rows and checkboxes carry task text in their labels).
function describe(el) {
  const target = el.closest?.('button, a, input, textarea, select, label, .task, .text, .body, h2, nav, header') || el;
  const cls = [...(target.classList || [])].filter((c) => !/^(open|ghost|skipped|expired)$/.test(c)).join('.');
  const label = target.tagName === 'BUTTON' && !target.closest('.box, .task:not(.open) .main') ? (target.title || target.textContent).trim().slice(0, 30) : '';
  return `${target.tagName?.toLowerCase()}${cls ? '.' + cls : ''}${label ? ` "${label}"` : ''}`;
}

let taps = [];
addEventListener('keydown', () => { input = 'key'; }, true);
addEventListener('pointerdown', (e) => {
  input = e.pointerType === 'mouse' ? 'mouse' : 'touch';
  const t = e.target;
  region = t.closest?.('.task.open') ? 'panel' : t.closest?.('.task') ? 'row' : t.closest?.('#toast') ? 'toast' :
    t.closest?.('#toolbar') ? 'toolbar' : t.closest?.('#tabs') ? 'tabs' : t.closest?.('header') ? 'header' : 'page';
  // Three taps on the same thing within 1.5 s: something did not respond the way it was expected to.
  const now = Date.now();
  taps = taps.filter((tap) => now - tap.at < 1500 && tap.el === t);
  taps.push({ el: t, at: now });
  if (taps.length === 3) track('rage', { target: describe(t), region });
}, true);
addEventListener('error', (e) => track('error', { msg: String(e.message).slice(0, 200), src: `${(e.filename || '').split('/').pop()}:${e.lineno}` }));
addEventListener('unhandledrejection', (e) => track('error', { msg: String(e.reason?.message || e.reason).slice(0, 200), src: 'promise' }));
let shown = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { track('hide', { ms: Date.now() - shown }); beacon(); } else { shown = Date.now(); track('show'); flush(); }
});
addEventListener('pagehide', beacon);
addEventListener('online', flush);
track('session', { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: matchMedia('(pointer: coarse)').matches,
  standalone: matchMedia('(display-mode: standalone)').matches, load: Math.round(performance.now()) });

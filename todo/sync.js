// Local first: every action lands in IndexedDB before anything else, then syncs as idempotent operations.
// The server answers each operation (applied, noop, conflict…) and returns the file as it now is.
import { documentStore } from '/shared/idb.js';
import { deviceNameForSync } from '/shared/device.js';

export const db = (update) => access('todo', update);
const access = documentStore('personal-apps-todo');
const api = '/todo/api/';
const signal = typeof BroadcastChannel === 'function' ? new BroadcastChannel('todo') : null;
export const empty = () => ({ state: null, etag: '', outbox: [], failed: [], undo: [], syncedAt: 0 });

// Text typed and not yet saved, one entry per browser tab (app.js, persistDrafts). A write reads nothing first, so it
// needs no further turn of the page and lands even if the page dies right after the key press.
let draftDb;
const drafts = async (mode) => {
  draftDb ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('personal-apps-todo-drafts', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('tabs');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = (await draftDb).transaction('tabs', mode, { durability: 'strict' });
  const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
  return { tx, done, store: tx.objectStore('tabs') };
};
export async function writeDrafts(tab, entry, stale = []) {
  const { tx, done, store } = await drafts('readwrite');
  if (entry) store.put(entry, tab); else store.delete(tab);
  for (const old of stale) store.delete(old);
  tx.commit();
  return done;
}
export async function readDrafts() {
  const { done, store } = await drafts('readonly');
  const tabs = store.getAllKeys(), entries = store.getAll();
  await done;
  return tabs.result.map((tab, i) => [tab, entries.result[i]]);
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!response.ok && response.status !== 304) {
    const message = await response.json().catch(() => null);
    throw Object.assign(new Error(message?.error || `Server returned ${response.status}`), { server: response.status < 500 });
  }
  return response;
}

// An answered operation stays in the outbox, marked acked, until pull() has the file it led to. Dropping it sooner would
// show the old file without the change to anything that renders in between: a task just added would vanish.
async function push(force) {
  for (let round = 0; round < 20; round++) {
    const local = await db();
    const batch = local.outbox.filter((op) => !op.acked).slice(0, 50);
    if (!batch.length) return;
    const response = await request(api + 'ops', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: batch, ...await deviceNameForSync() }),
    });
    const { results } = await response.json();
    const byId = new Map(results.map((r) => [r.id, r]));
    await db((latest) => {
      const failed = [...latest.failed];
      const outbox = latest.outbox.flatMap((op) => {
        const result = byId.get(op.id);
        if (!result || result.status === 'retry') return [op];
        if (['applied', 'noop'].includes(result.status)) return [{ ...op, acked: true }];
        failed.push({ op, error: result.error || result.status, time: Date.now() });
        return [];
      });
      const undo = latest.undo.map((u) => byId.has(u.op) ? { ...u, acked: byId.get(u.op).status } : u);
      return { ...latest, outbox, failed: failed.slice(-30), undo };
    });
    if (results.some((r) => r.status === 'retry')) throw new Error('The file is busy; retrying');
  }
}

async function pull() {
  const local = await db();
  const response = await request(api + 'state', { headers: local.etag ? { 'If-None-Match': local.etag } : {} });
  const fresh = response.status === 304 ? {} : { state: await response.json(), etag: response.headers.get('ETag') || '' };
  await db((latest) => ({ ...latest, ...fresh, outbox: latest.outbox.filter((op) => !op.acked) }));
}

let running;
export function sync(force = false) {
  const work = async () => {
    await db((state) => state ?? empty());
    try {
      await push(force);
      await pull();
      await db((state) => ({ ...state, syncedAt: Date.now() }));
    } finally {
      signal?.postMessage('sync');
    }
  };
  running ??= (navigator.locks ? navigator.locks.request('todo-sync', work) : work()).finally(() => { running = undefined; });
  return running;
}

// Long poll: resolves when the server's version differs from ours, or after about 25 s.
export async function waitForChange(version) {
  const response = await fetch(`${api}wait?v=${encodeURIComponent(version || '')}`, { cache: 'no-store', signal: AbortSignal.timeout(35000) });
  if (!response.ok) throw new Error(`wait ${response.status}`);
  return (await response.json()).v;
}

export function onRemoteSync(callback) {
  signal?.addEventListener('message', callback);
}

export async function history(task) {
  const response = await request(`${api}history?task=${encodeURIComponent(task)}`);
  return (await response.json()).history;
}

export async function searchArchive(q) {
  const response = await request(`${api}search?q=${encodeURIComponent(q)}`);
  return (await response.json()).items;
}

export async function postJSON(path, body) {
  const response = await request(api + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return response.json();
}

export async function getJSON(path) {
  return (await request(api + path)).json();
}

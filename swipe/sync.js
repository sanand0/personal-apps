import { documentStore } from '/shared/idb.js';
import { empty } from './model.js';
import { deviceNameForSync } from '/shared/device.js';

export const db = (update) => access('swipe', update);
const access = documentStore('personal-apps-swipe');
export const mediaUrl = (card, name) => `/swipe/api/media/${card.mediaRevs[name]}/${encodeURIComponent(name)}`;
export const MEDIA_CACHE = 'swipe-media-v1';
const api = '/swipe/api/';
const signal = typeof BroadcastChannel === 'function' ? new BroadcastChannel('swipe') : null;

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, cache: 'no-store', signal: AbortSignal.timeout(12000) });
  if (!response.ok && response.status !== 304) {
    const message = await response.json().catch(() => null);
    // A server's answer needs attention. A missing answer only needs a retry.
    throw Object.assign(new Error(message?.error || `Server returned ${response.status}`), { server: response.status < 500 });
  }
  return response;
}

async function updateDeck() {
  const current = await db();
  const response = await request(api + 'deck', { headers: current.etag ? { 'If-None-Match': current.etag } : {} });
  if (response.status === 304) return;
  const deck = await response.json();
  const cache = await caches.open(MEDIA_CACHE);
  const urls = new Set(deck.cards.flatMap((card) => (card.media ?? []).map((name) => mediaUrl(card, name))));
  for (const url of urls) {
    if (!await cache.match(url)) {
      const image = await request(url);
      if (!image.headers.get('Content-Type')?.startsWith('image/')) throw new Error('Invalid attachment');
      await cache.put(url, image);
    }
  }
  await db((state) => ({ ...state, cards: deck.cards, warning: deck.warning, etag: response.headers.get('ETag') }));
}

async function updateEvents() {
  for (let page = 0; page < 80; page++) {
    const state = await db();
    const outgoing = state.pending.filter((event) => !event.acked).slice(0, 25);
    const url = `${api}events?since=${state.cursor}&head=${encodeURIComponent(state.head ?? '')}`;
    let options = {};
    if (outgoing.length) {
      options = {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: outgoing, ...await deviceNameForSync() }),
      };
    }
    const response = await request(url, options);
    const update = await response.json();
    await db((latest) => {
      // Other tabs and the service worker can complete sync while this request is in flight.
      if (latest.cursor !== state.cursor || latest.head !== state.head) return latest;
      const arrived = new Set(update.events.map((event) => event.id));
      const acks = new Set(update.ack);
      const events = update.reset ? update.events : [...latest.events, ...update.events];
      return { ...latest, cursor: update.cursor, head: update.head, events,
        pending: latest.pending.filter((event) => !arrived.has(event.id) && !(update.reset && event.acked))
          .map((event) => acks.has(event.id) ? { ...event, acked: true } : event) };
    });
    if (!update.more && outgoing.length < 25) return;
  }
  throw new Error('More events are waiting to sync');
}

let running;
export function sync() {
  const work = async () => {
    await db((state) => state ?? empty());
    // A broken deck cannot prevent the decision outbox from reaching durable storage.
    try {
      const [events, deck] = await Promise.allSettled([updateEvents(), updateDeck()]);
      if (events.status === 'rejected') throw events.reason;
      await db((state) => ({ ...state, syncedAt: Date.now() }));
      if (deck.status === 'rejected') throw deck.reason;
    } finally {
      signal?.postMessage('sync');
    }
  };
  running ??= (navigator.locks ? navigator.locks.request('swipe-sync', work) : work())
    .finally(() => { running = undefined; });
  return running;
}

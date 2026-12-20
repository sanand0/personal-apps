import { sync } from './sync.js';

const CACHE = 'todo-shell-__VERSION__';
const SHELL = [
  '/todo/', '/todo/style.css', '/todo/app.js', '/todo/sync.js', '/todo/model.js', '/todo/usage.js', '/todo/manifest.webmanifest', '/todo/icon.svg',
  '/swipe/markdown.js', '/shared/idb.js', '/shared/theme.css', '/shared/theme.js', '/shared/device.js', '/shared/vendor/marked.esm.js',
  '/shared/fonts/literata-latin-wght-normal.woff2', '/shared/fonts/literata-latin-ext-wght-normal.woff2',
  '/shared/fonts/literata-latin-wght-italic.woff2', '/shared/fonts/ibm-plex-sans-latin-wght-normal.woff2',
  '/shared/fonts/jetbrains-mono-latin-wght-normal.woff2',
];

self.addEventListener('install', (event) => event.waitUntil(
  caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()),
));
self.addEventListener('activate', (event) => event.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('todo-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()),
));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  // The shell is served from cache (the share target adds a query string to /todo/).
  if (SHELL.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(url.pathname)) ?? fetch(event.request)));
  }
});
self.addEventListener('sync', (event) => {
  if (event.tag === 'todo-outbox') event.waitUntil(sync(true));
});

// Notifications come from Plutonium's scheduler, so they arrive with the app closed.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { data = { title: 'TODO', body: event.data?.text() }; }
  const actions = [];
  if (data.type === 'reminder' || data.type === 'deadline') actions.push({ action: 'snooze', title: 'Snooze 1 hour' });
  actions.push({ action: 'open', title: data.type === 'agent' ? 'Open result' : 'Open' });
  event.waitUntil(self.registration.showNotification(data.title || 'TODO', {
    body: data.body || '', tag: data.tag, data, icon: '/todo/icon.svg', badge: '/todo/icon.svg', actions, renotify: false,
  }));
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  event.notification.close();
  if (event.action === 'snooze' && data.task) {
    // Snooze checks the task by ID on the server; a changed or finished task is refused there.
    const at = new Date(Date.now() + 3600e3);
    const pad = (n) => String(n).padStart(2, '0');
    const k = data.task, sep = k.lastIndexOf(':');
    const task = !k.startsWith('fp:') ? { id: k } : sep > 2 ? { fp: k.slice(sep + 1), parent: k.slice(3, sep) } : { fp: k.slice(3) };
    const op = { id: `sn-${data.tag}-${at.getTime()}`, type: 'schedule', on: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
      at: `${pad(at.getHours())}:${pad(at.getMinutes())}`, task };
    event.waitUntil(fetch('/todo/api/ops', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: [op] }) }).catch(() => {}));
    return;
  }
  const url = new URL(data.url || '/todo/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    const client = clients.find((c) => c.url.startsWith(self.location.origin + '/todo/'));
    if (client) return client.navigate(url).then((c) => (c || client).focus());
    return self.clients.openWindow(url);
  }));
});

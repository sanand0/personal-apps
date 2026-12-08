// Service worker: precache the app shell so the PWA opens offline.
// Data APIs are never cached here: the app keeps it in IndexedDB and decides freshness itself.
// The server replaces __VERSION__ with a hash of app/ so every deploy installs a fresh shell.
const VERSION = '__VERSION__';
const CACHE = `acv-shell-${VERSION}`;
const SHELL = [
  '/chats/', '/chats/app.css', '/chats/app.js', '/chats/boot.js', '/chats/db.js', '/chats/fuzzy.js', '/chats/parse.js', '/chats/worker.js',
  '/chats/vendor/marked.esm.js', '/chats/vendor/rich-to-markdown.js', '/chats/vendor/scraper-format.js', '/chats/vendor/acorn.esm.js', '/chats/icons.svg', '/chats/icon.svg', '/chats/icon-192.png', '/chats/manifest.webmanifest',
  '/chats/fonts/literata-latin-wght-normal.woff2', '/chats/fonts/literata-latin-wght-italic.woff2',
  '/chats/fonts/literata-latin-ext-wght-normal.woff2', '/chats/fonts/jetbrains-mono-latin-wght-normal.woff2', '/chats/fonts/ibm-plex-sans-latin-wght-normal.woff2',
  '/chats/listen.html', '/chats/listen.js', '/chats/listen.css', '/chats/speech.js', '/chats/speech-data.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('acv-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.registration.scope.endsWith('/chats/') && self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith('/chats/') || url.pathname.startsWith('/chats/api/')) return;
  const key = url.pathname === '/chats/index.html' ? '/chats/' : url.pathname; // hash routes never reach the server
  e.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(key)) ?? fetch(e.request)));
});

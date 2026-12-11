import { MEDIA_CACHE, sync } from './sync.js';

const CACHE = 'swipe-shell-__VERSION__';
const SHELL = [
  '/swipe/', '/swipe/style.css', '/swipe/app.js', '/swipe/sync.js', '/swipe/model.js',
  '/swipe/markdown.js', '/swipe/manifest.webmanifest', '/swipe/icon.svg',
  '/shared/idb.js', '/shared/theme.css', '/shared/theme.js', '/shared/device.js', '/shared/vendor/marked.esm.js',
  '/shared/fonts/literata-latin-wght-normal.woff2', '/shared/fonts/literata-latin-ext-wght-normal.woff2',
  '/shared/fonts/literata-latin-wght-italic.woff2', '/shared/fonts/ibm-plex-sans-latin-wght-normal.woff2',
];

self.addEventListener('install', (event) => event.waitUntil(
  caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()),
));
self.addEventListener('activate', (event) => event.waitUntil(
  caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key.startsWith('swipe-shell-') && key !== CACHE).map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()),
));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/swipe/api/media/')) {
    event.respondWith(caches.open(MEDIA_CACHE).then(async (cache) => (await cache.match(event.request)) ?? fetch(event.request)));
  } else if (SHELL.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(url.pathname)) ?? fetch(event.request)));
  }
});
self.addEventListener('sync', (event) => {
  if (event.tag === 'swipe-outbox') event.waitUntil(sync());
});

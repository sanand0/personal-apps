// Offline launch bridge for shortcuts installed with the pre-/chats/ start URL.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || url.origin !== location.origin || !url.pathname.startsWith('/app/')) return;
  url.pathname = '/chats/' + url.pathname.slice('/app/'.length);
  event.respondWith(Response.redirect(url.href, 302));
});

// coven の service worker。いまはプッシュ通知を出すことだけをする（オフラインのキャッシュはしない）。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let msg = {};
  try {
    msg = e.data ? e.data.json() : {};
  } catch (_) {
    msg = {};
  }
  const title = typeof msg.title === 'string' && msg.title ? msg.title : 'coven';
  const url = typeof msg.url === 'string' && msg.url.startsWith('/') ? msg.url : '/';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: typeof msg.body === 'string' ? msg.body : '',
      tag: typeof msg.tag === 'string' ? msg.tag : undefined,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url },
    }),
  );
});

// 通知を押したら: 開いている coven があれば、そこで発言を開く。なければ新しく開く
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin !== self.location.origin) continue;
        w.postMessage({ type: 'open', url });
        if ('focus' in w) return w.focus();
        return undefined;
      }
      return self.clients.openWindow(url);
    })(),
  );
});

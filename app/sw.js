/* Områdets Bødekasse – service worker. Den bruges kun til push-notifikationer
   (den gemmer ikke appen offline, så man altid får den nyeste version). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Tallet på app-ikonet (iPhone 16.4+ og Android/Chrome). Serveren sender det med hver besked.
async function setBadge(n) {
  if (typeof n !== 'number' || !self.navigator || !('setAppBadge' in self.navigator)) return;
  try { if (n > 0) await self.navigator.setAppBadge(n); else await self.navigator.clearAppBadge(); } catch (_) { /* ikke understøttet */ }
}

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  const opts = { body: d.body || '', icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', data: { url: d.url || './' }, lang: 'da' };
  if (d.tag) { opts.tag = d.tag; opts.renotify = true; }
  e.waitUntil(Promise.all([self.registration.showNotification(d.title || 'Områdets Bødekasse', opts), setBadge(d.badge)]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find(c => c.url.startsWith(self.registration.scope));
    if (open) {
      await open.focus();
      open.postMessage({ type: 'open', url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});

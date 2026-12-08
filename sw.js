// Pohotovost – service worker: upozornění + fungování bez signálu.
const CACHE = 'pohotovost-v4';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png', './favicon-48.png'];
const CDN = /^https:\/\/(www\.gstatic\.com\/firebasejs\/|cdnjs\.cloudflare\.com\/|fonts\.googleapis\.com\/|fonts\.gstatic\.com\/)/;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const timeout = (p, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const url = new URL(r.url);
  // stránka aplikace: nejdřív internet (ať je vždy nejnovější verze), bez signálu uložená kopie
  if (r.mode === 'navigate' && url.origin === location.origin) {
    // no-cache: vždy se zeptat serveru, jestli není nová verze (jinak ji prohlížeč drží až 10 minut)
    e.respondWith(timeout(fetch(new Request(r.url, { cache: 'no-cache', credentials: 'same-origin' })).catch(() => fetch(r)), 6000).then(res => {
      if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', cp)); }
      return res;
    }).catch(() => caches.match('./index.html').then(m => m || caches.match('./'))));
    return;
  }
  // ikony a manifest: uložená kopie, na pozadí obnovit
  if (url.origin === location.origin && /\.(png|webmanifest|json)$/.test(url.pathname)) {
    e.respondWith(caches.match(r).then(m => {
      const net = fetch(r).then(res => { if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); } return res; }).catch(() => m);
      return m || net;
    }));
    return;
  }
  // knihovny a písma (s pevnou verzí v adrese): stačí stáhnout jednou
  if (CDN.test(r.url)) {
    e.respondWith(caches.match(r).then(m => m || fetch(r).then(res => {
      if (res && (res.ok || res.type === 'opaque')) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); }
      return res;
    })));
  }
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Pohotovost', {
    body: d.body || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || '' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const hash = String((e.notification.data && e.notification.data.url) || '').replace(/^#/, '');
  const url = new URL('./' + (hash ? '#' + hash : ''), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const w of list) {
      if (w.url.startsWith(self.registration.scope) && 'focus' in w) {
        if (hash) w.postMessage({ go: hash });
        return w.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});

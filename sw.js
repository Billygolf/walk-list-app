// Keeps the app working without signal: serve saved copies first, refresh them in the background.
const CACHE = 'walk-lists-v12';
const FILES = ['./', 'index.html', 'styles.css', 'manifest.webmanifest', 'logo.png', 'favicon.png', 'apple-touch-icon.png', 'icon-192.png',
  'app.js', 'build.js', 'practice-voters.csv', 'db.js', 'layout.js', 'scan.js', 'sheet.js', 'jsQR.js', 'qrcode.js'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});

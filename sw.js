// Service worker for Site Note — lets the app keep working offline on a phone
// once it has been opened successfully at least once.
const CACHE_NAME = 'sitenote-cache-v4';
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;500;600;700;800&display=swap';
const CDN_URLS = [
  'https://unpkg.com/react@18/umd/react.production.min.js',
  'https://unpkg.com/react-dom@18/umd/react-dom.production.min.js',
  'https://unpkg.com/@babel/standalone@7/babel.min.js',
  'https://unpkg.com/@azure/msal-browser@3/lib/msal-browser.min.js',
  'https://unpkg.com/exceljs@4/dist/exceljs.min.js',
];
// Same-origin static assets (manifest + icons) — also never change for a
// given version, so they get the same cache-first treatment as the CDN URLs.
const STATIC_SUFFIXES = ['/manifest.json', '/icon-192.png', '/icon-512.png', '/icon-512-maskable.png'];
function isStaticAsset(url) {
  return STATIC_SUFFIXES.some((suffix) => url.endsWith(suffix));
}
function isFont(url) {
  return url.startsWith('https://fonts.googleapis.com/') || url.startsWith('https://fonts.gstatic.com/');
}

// One file at a time: a single failed download must not leave the cache empty.
async function precache() {
  const cache = await caches.open(CACHE_NAME);
  const add = (url) => cache.add(url).catch(() => {});
  await Promise.all(CDN_URLS.concat(STATIC_SUFFIXES.map((s) => '.' + s), './site_note.html').map(add));
  try {
    const res = await fetch(FONT_CSS);
    if (!res.ok) return;
    await cache.put(FONT_CSS, res.clone());
    const files = (await res.text()).match(/https:\/\/fonts\.gstatic\.com\/[^)]+/g) || [];
    await Promise.all(files.map(add));
  } catch (e) { /* no font offline: the system font is used */ }
}

function remember(req, res) {
  if (res.ok || res.type === 'opaque') {
    const clone = res.clone();
    caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
  }
  return res;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(precache());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('sitenote-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // Pinned vendor scripts and fonts never change for a given version — serve from
  // cache immediately once cached, only hitting the network the first time.
  if (CDN_URLS.includes(req.url) || isStaticAsset(req.url) || isFont(req.url)) {
    event.respondWith(
      caches.match(req, { ignoreVary: true }).then((cached) => cached || fetch(req).then((res) => remember(req, res)))
    );
    return;
  }

  // The app page itself: prefer the network (so updates are picked up while
  // online), falling back to whatever was last cached when offline.
  if (req.mode === 'navigate' || req.destination === 'document') {
    event.respondWith(
      fetch(req).then((res) => remember(req, res))
        .catch(() => caches.match(req, { ignoreSearch: true }))
    );
  }
});

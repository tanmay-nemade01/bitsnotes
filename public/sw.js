/* BitsNotes Offline PWA Service Worker */
const STATIC_CACHE = 'bitsnotes-static-v1';
const PAGE_CACHE = 'bitsnotes-pages-v1';

const STATIC_EXT_RE = /\.(css|js|woff2?|ttf|otf|png|jpg|jpeg|svg|webp|ico|webmanifest)$/i;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  const keep = new Set([STATIC_CACHE, PAGE_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isCacheablePage(pathname) {
  return (
    pathname === '/' ||
    pathname.startsWith('/subject/') ||
    pathname.startsWith('/view/') ||
    pathname.startsWith('/revise/')
  );
}

function isStaticAsset(pathname) {
  return (
    pathname.startsWith('/_astro/') ||
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/vendor/') ||
    STATIC_EXT_RE.test(pathname)
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const pathname = url.pathname;
  if (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/auth/') ||
    pathname.startsWith('/backstage')
  ) {
    return;
  }

  // Static assets: cache-first with background refresh
  if (isStaticAsset(pathname)) {
    event.respondWith(
      caches.open(STATIC_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          const networkPromise = fetch(req)
            .then((res) => {
              if (res && res.status === 200 && res.type === 'basic') {
                cache.put(req, res.clone()).catch(() => {});
              }
              return res;
            })
            .catch(() => cached);
          return cached || networkPromise;
        })
      )
    );
    return;
  }

  // Study pages: network-first with offline cache fallback
  if (isCacheablePage(pathname)) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const ct = res.headers.get('content-type') || '';
            if (ct.includes('text/html')) {
              const copy = res.clone();
              caches.open(PAGE_CACHE).then((cache) => cache.put(req, copy).catch(() => {}));
            }
          }
          return res;
        })
        .catch(() =>
          caches.open(PAGE_CACHE).then((cache) =>
            cache.match(req).then(
              (cached) =>
                cached ||
                new Response(
                  '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — BitsNotes</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;"><h1>You are offline</h1><p>This lecture has not been cached yet. Connect to the internet to open it once, and it will stay available offline.</p><p><a href="/">Back to Home</a></p></body></html>',
                  { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
                )
            )
          )
        )
    );
  }
});

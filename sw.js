/* quadra-sw-build: 0.10.0-1798026220894 */
/* Quadra PDF PWA Service Worker — offline completo + cache-first su navigazione */
const CACHE_PREFIX = 'quadra-pdf-web-';
let ACTIVE_CACHE = `${CACHE_PREFIX}0.10.0-1798026220894`;

async function precacheFromManifest() {
  try {
    const manifestUrl = new URL('./precache-manifest.json', self.registration.scope).href;
    const res = await fetch(manifestUrl, { cache: 'no-store' });
    if (!res.ok) return;
    const manifestClone = res.clone();
    const data = await res.json();
    const version = String(data.version || 'v1');
    ACTIVE_CACHE = `${CACHE_PREFIX}${version}`;
    const cache = await caches.open(ACTIVE_CACHE);
    await cache.put(manifestUrl, manifestClone);
    const urls = Array.isArray(data.assets) ? data.assets : [];
    const baseSet = new Set(['./', './index.html', ...urls]);
    const resolved = Array.from(baseSet).map((u) => new URL(u, self.registration.scope).href);

    // Precache critico compatto (< 20 MB): librerie pesanti (OpenCV, Tesseract, font Liberation)
    // vengono messe in cache automaticamente alla prima richiesta d'uso.
    const batchSize = 6;
    for (let i = 0; i < resolved.length; i += batchSize) {
      const slice = resolved.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (url) => {
          try {
            const existing = await cache.match(url);
            if (!existing) {
              const r = await fetch(url, { cache: 'reload' });
              if (r && r.ok) await cache.put(url, r);
            }
          } catch {
            // Non blocca installazione se un singolo asset opzionale non risponde
          }
        }),
      );
    }
  } catch {
    // Fallback offline silenzioso
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheFromManifest());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const manifestUrl = new URL('./precache-manifest.json', self.registration.scope).href;
        const cachedManifest = await caches.match(manifestUrl);
        if (cachedManifest) {
          const data = await cachedManifest.json();
          if (data?.version) ACTIVE_CACHE = `${CACHE_PREFIX}${data.version}`;
        }
      } catch {
        // keep default
      }
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== ACTIVE_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

async function resolveActiveCacheName() {
  try {
    const manifestUrl = new URL('./precache-manifest.json', self.registration.scope).href;
    const cachedManifest = await caches.match(manifestUrl);
    if (cachedManifest) {
      const data = await cachedManifest.json();
      if (data?.version) ACTIVE_CACHE = `${CACHE_PREFIX}${data.version}`;
    }
  } catch {
    // keep current ACTIVE_CACHE
  }
  return ACTIVE_CACHE;
}

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (event.data.type === 'PREWARM_OSD') {
    const urls = Array.isArray(event.data.urls) ? event.data.urls : [];
    const replyPort = event.ports && event.ports[0];
    event.waitUntil(
      (async () => {
        let warmed = 0;
        try {
          const cacheName = await resolveActiveCacheName();
          const cache = await caches.open(cacheName);
          for (const rawUrl of urls) {
            try {
              const absUrl = new URL(String(rawUrl), self.registration.scope).href;
              const existing = await cache.match(absUrl, { ignoreSearch: true });
              if (existing) {
                warmed += 1;
                continue;
              }
              const res = await fetch(absUrl);
              if (res && res.ok) {
                await cache.put(absUrl, res.clone());
                warmed += 1;
              }
            } catch {
              // Ignore single asset failure during idle prewarm
            }
          }
        } catch {
          // Ignore cache error
        }
        if (replyPort) {
          try {
            replyPort.postMessage({ ok: true, warmed });
          } catch {
            // Ignore closed port
          }
        }
      })(),
    );
  }
});

function isValidHtml(res) {
  if (!res || !res.ok) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('text/html');
}

const SHARE_TARGET_CACHE = 'quadra-share-target-v1';

self.addEventListener('fetch', (event) => {
  const req = event.request;

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return;
  }

  // Solo stessa origine: zero richieste esterne
  if (reqUrl.origin !== self.location.origin) return;

  // Web Share Target POST -> salva file in cache locale e reindirizza alla PWA
  if (req.method === 'POST' && reqUrl.searchParams.has('share-target')) {
    event.respondWith(
      (async () => {
        try {
          const formData = await req.formData();
          const rawFiles = formData.getAll('files');
          const cache = await caches.open(SHARE_TARGET_CACHE);
          const existingKeys = await cache.keys();
          await Promise.all(existingKeys.map((k) => cache.delete(k)));
          let idx = 0;
          for (const entry of rawFiles) {
            if (entry && typeof entry === 'object' && typeof entry.arrayBuffer === 'function') {
              const name = entry.name || `condiviso_${idx + 1}.pdf`;
              const buf = await entry.arrayBuffer();
              const headers = new Headers();
              headers.set('Content-Type', entry.type || 'application/octet-stream');
              headers.set('X-Quadra-Filename', encodeURIComponent(name));
              const cacheUrl = new URL(
                `./__shared__/${idx}/${encodeURIComponent(name)}`,
                self.registration.scope,
              ).href;
              await cache.put(cacheUrl, new Response(buf, { headers }));
              idx += 1;
            }
          }
        } catch {
          // Anche su errore reindirizza l'app, che mostrerà fallback pulito
        }
        return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
      })(),
    );
    return;
  }

  if (req.method !== 'GET') return;
  if (reqUrl.origin !== self.location.origin) return;

  // Lascia passare direttamente la pagina di download multipiattaforma senza interferenze PWA
  if (reqUrl.pathname.includes('/scarica')) return;

  // Ignora precache-manifest durante controllo aggiornamenti per vedere nuove build
  if (reqUrl.pathname.endsWith('precache-manifest.json')) {
    event.respondWith(fetch(req, { cache: 'no-store' }).catch(() => caches.match(req)));
    return;
  }

  // Navigazione: fallback HTML validato; network-first con timeout su ?fresh, altrimenti stale-while-revalidate.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const scopePath = new URL('./', self.registration.scope).pathname;
        const indexFallback = new URL('./index.html', self.registration.scope).href;
        const isScopeRoot = reqUrl.pathname === scopePath || reqUrl.pathname === `${scopePath}index.html`;
        const rawCached = (await caches.match(req)) || (await caches.match(indexFallback));
        const cached = isValidHtml(rawCached) ? rawCached : null;

        const saveIfValidHtml = async (net) => {
          if (!isValidHtml(net)) return net;
          const cache = await caches.open(ACTIVE_CACHE);
          await cache.put(req, net.clone()).catch(() => {});
          if (isScopeRoot) {
            await cache.put(indexFallback, net.clone()).catch(() => {});
          }
          return net;
        };

        if (reqUrl.searchParams.has('fresh')) {
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
          try {
            const net = await fetch(req, {
              cache: 'no-store',
              signal: ctrl ? ctrl.signal : undefined,
            });
            if (timer) clearTimeout(timer);
            if (isValidHtml(net)) {
              await saveIfValidHtml(net);
              return net;
            }
          } catch {
            if (timer) clearTimeout(timer);
          }
          if (cached) return cached;
          return Response.error();
        }

        const netPromise = fetch(req)
          .then(saveIfValidHtml)
          .catch(() => null);

        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        const net = await netPromise;
        return net || Response.error();
      })(),
    );
    return;
  }

  // Cache-first con salvataggio runtime per OpenCV.js, core Tesseract, ita.traineddata.gz e font Liberation
  event.respondWith(
    (async () => {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const net = await fetch(req);
        if (net && net.ok && reqUrl.protocol.startsWith('http')) {
          const cache = await caches.open(ACTIVE_CACHE);
          cache.put(req, net.clone()).catch(() => {});
        }
        return net;
      } catch {
        return Response.error();
      }
    })(),
  );
});

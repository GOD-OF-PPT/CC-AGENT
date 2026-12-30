const CACHE_VERSION = 43;
const CACHE_NAME = `cc-agent-shell-v${CACHE_VERSION}`;
const HTML_TYPES = ['text/html'];
const SHELL_URLS = [
  '/manifest.webmanifest',
  '/icon.svg?v=2',
  '/icons/apple-touch-icon.v2.png',
  '/icons/icon-192.v2.png',
  '/fonts/geist-latin.v1.woff2',
  '/fonts/geist-mono-latin.v1.woff2',
];

const JAVASCRIPT_TYPES = ['application/javascript', 'text/javascript'];
const ASSET_TYPES = new Map([
  ['js', JAVASCRIPT_TYPES],
  ['mjs', JAVASCRIPT_TYPES],
  ['css', ['text/css']],
  ['json', ['application/json']],
  ['map', ['application/json']],
  ['webmanifest', ['application/manifest+json', 'application/json']],
  ['wasm', ['application/wasm']],
  ['woff2', ['font/woff2']],
  ['woff', ['font/woff', 'application/font-woff']],
  ['ttf', ['font/ttf']],
  ['svg', ['image/svg+xml']],
  ['png', ['image/png']],
  ['webp', ['image/webp']],
  ['jpg', ['image/jpeg']],
  ['jpeg', ['image/jpeg']],
  ['ico', ['image/x-icon', 'image/vnd.microsoft.icon']],
]);

function assetTypes(pathname) {
  if (!/^\/(?:assets|fonts|icons|vendor)\//.test(pathname) &&
      !['/icon.svg', '/favicon.ico', '/manifest.webmanifest'].includes(pathname)) {
    return undefined;
  }
  return ASSET_TYPES.get(pathname.split('.').pop().toLowerCase());
}

function isUsable(response, types) {
  if (!response?.ok || response.status === 206 ||
      (response.url && new URL(response.url).origin !== self.location.origin)) {
    return false;
  }
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  return types ? types.includes(contentType) : !HTML_TYPES.includes(contentType);
}

async function matchCurrentCache(request, types) {
  const response = await caches.match(request, { cacheName: CACHE_NAME }).catch(() => undefined);
  return isUsable(response, types) ? response : undefined;
}

function saveResponse(event, request, response) {
  const copy = response.clone();
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {}));
}

async function precacheAsset(cache, path) {
  const url = new URL(path, self.location.origin);
  const types = assetTypes(url.pathname);
  if (!types) return false;
  try {
    if (isUsable(await cache.match(url.href), types)) return true;
    const response = await fetch(url.href);
    if (!isUsable(response, types)) return false;
    await cache.put(url.href, response);
    return true;
  } catch {
    return false;
  }
}

async function cacheHome(cache, response) {
  // Cache the Vite entry assets before the HTML that depends on them.
  const html = await response.clone().text();
  const paths = new Set(Array.from(
    html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="(\/assets\/[^"<>]+)"/g),
    ([, path]) => path,
  ));
  const cached = await Promise.all(Array.from(paths, (path) => precacheAsset(cache, path)));
  if (cached.length && cached.every(Boolean)) await cache.put('/', response);
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME)
    .then((cache) => Promise.all([
      fetch('/', { cache: 'no-store' }).then((response) => {
        if (isUsable(response, HTML_TYPES)) return cacheHome(cache, response);
      }).catch(() => {}),
      ...SHELL_URLS.map((path) => precacheAsset(cache, path)),
    ]))
    .catch(() => {})
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => {
        const version = /^cc-agent-shell-v(\d+)$/.exec(key);
        if (version && Number(version[1]) < CACHE_VERSION) return caches.delete(key);
      })))
      .catch(() => {})
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || /^\/(?:api|ws)(?:\/|$)/.test(url.pathname) ||
      url.pathname === '/sw.js') {
    return;
  }
  if (req.mode === 'navigate' || req.destination === 'document') {
    event.respondWith(
      fetch(req, { cache: 'no-store' }).then(
        (response) => {
          if (url.pathname === '/' && !url.search && isUsable(response, HTML_TYPES)) {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cacheHome(cache, copy)).catch(() => {}));
          }
          return response;
        },
        async () => (await matchCurrentCache(req, HTML_TYPES)) ||
          (await matchCurrentCache('/', HTML_TYPES)) || Response.error(),
      ),
    );
    return;
  }

  const types = assetTypes(url.pathname);
  const fallback = async () => (await matchCurrentCache(req, types)) || Response.error();
  event.respondWith(
    fetch(req).then((response) => {
      if (!types) return response;
      if (!isUsable(response, types)) return fallback();
      saveResponse(event, req, response);
      return response;
    }, fallback),
  );
});

// Web Push notification handler with deep-link payload (FR-NTF-01 / FR-NTF-03)
self.addEventListener('push', (event) => {
  let data = { title: 'CC-AGENT 通知', body: '有新的待审批请求', url: '/' };
  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch {
      data.body = event.data.text() || data.body;
    }
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192.v2.png',
      badge: '/icons/favicon-48.v2.png',
      tag: data.tag || 'cc-agent-alert',
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});

const BUILD_ID = new URL(self.location.href).searchParams.get('v') ?? 'unversioned';
const CACHE = `midnight-prism-shell-v3-${BUILD_ID.replaceAll(/[^a-z0-9_-]/giu, '')}`;
const PRECACHE = ["/assets/index-SOAG775G.js","/assets/chunk-QNYJU7HR.js","/assets/chunk-ACAKWRI4.js","/assets/chunk-CR7I32MX.js","/assets/chunk-2W3CPQ2S.js","/assets/chunk-DOZG6YAG.js","/assets/chunk-HE2UOKTQ.js","/assets/chunk-SYU75NGE.js","/assets/index-bb504f5431.css"];
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/prism-mark.svg',
  '/offline-launch.html',
  '/offline-launch.js',
  '/offline-launch.css',
  '/offline-permission.js',
  ...PRECACHE,
];
const DISCOVERY_DB = 'midnight-prism-discovery';
const DISCOVERY_STORE = 'observations-v1';
const DISCOVERY_CONTEXT_STORE = 'launch-context-v1';
const DISCOVERY_CONTEXT_TTL_MS = 2 * 60 * 60 * 1000;
const NAVIGATION_NETWORK_TIMEOUT_MS = 2_500;
const launchContexts = new Map();

function gameIdFromPath(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'games' && parts[1]) return decodeURIComponent(parts[1]);
  if (parts[0] !== 'runtime') return null;
  if (parts[1] === 'curated' && parts[2])
    return decodeURIComponent(parts[2]).replace(/\.[^.]+$/u, '');
  return parts[1] ? decodeURIComponent(parts[1]) : null;
}

function openDiscoveryDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DISCOVERY_DB, 2);
    request.onerror = () => reject(request.error || new Error('Discovery storage did not open.'));
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(DISCOVERY_STORE))
        request.result.createObjectStore(DISCOVERY_STORE, { keyPath: 'id' });
      if (!request.result.objectStoreNames.contains(DISCOVERY_CONTEXT_STORE))
        request.result.createObjectStore(DISCOVERY_CONTEXT_STORE, { keyPath: 'url' });
    };
    request.onsuccess = () => resolve(request.result);
  });
}

function normalizedLaunchUrl(rawUrl) {
  try {
    const url = new URL(rawUrl, self.location.origin);
    if (url.origin !== self.location.origin) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

async function putLaunchContext(value) {
  const database = await openDiscoveryDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(DISCOVERY_CONTEXT_STORE, 'readwrite');
    transaction.objectStore(DISCOVERY_CONTEXT_STORE).put(value);
    transaction.onerror = () =>
      reject(transaction.error || new Error('Launch context storage failed.'));
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
  });
}

async function storedLaunchContext(url) {
  const database = await openDiscoveryDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(DISCOVERY_CONTEXT_STORE, 'readonly');
    const request = transaction.objectStore(DISCOVERY_CONTEXT_STORE).get(url);
    request.onerror = () =>
      reject(request.error || new Error('Launch context storage could not be read.'));
    request.onsuccess = () => resolve(request.result || null);
    transaction.oncomplete = () => database.close();
  });
}

async function launchContextForUrl(rawUrl) {
  const url = normalizedLaunchUrl(rawUrl);
  if (!url) return null;
  const memory = launchContexts.get(url);
  if (memory && memory.expiresAt > Date.now()) return memory.gameId;
  const stored = await storedLaunchContext(url).catch(() => null);
  if (!stored || stored.expiresAt <= Date.now()) return null;
  launchContexts.set(url, stored);
  return stored.gameId;
}

async function resolveDiscoveryGameId(event) {
  const exact = await launchContextForUrl(event.request.url);
  if (exact) return exact;
  if (event.clientId) {
    const client = await self.clients.get(event.clientId).catch(() => null);
    const contextual = client ? await launchContextForUrl(client.url) : null;
    if (contextual) return contextual;
  }
  return gameIdFromPath(new URL(event.request.url).pathname);
}

async function recordGameResponse(request, response, gameId) {
  const url = new URL(request.url);
  if (
    !gameId ||
    !/^[A-Za-z0-9._:-]{1,160}$/u.test(gameId) ||
    url.origin !== self.location.origin ||
    response.status < 100 ||
    response.status > 599
  )
    return;
  url.hash = '';
  const rawLength = response.headers.get('content-length');
  const length = rawLength === null ? null : Number(rawLength);
  const observedSizeBytes =
    length !== null && Number.isSafeInteger(length) && length >= 0 && length <= 536_870_912
      ? length
      : null;
  const database = await openDiscoveryDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(DISCOVERY_STORE, 'readwrite');
    transaction.objectStore(DISCOVERY_STORE).put({
      id: `${gameId}\n${url.toString()}`,
      gameId,
      url: url.toString(),
      responseStatus: response.status,
      contentType: response.headers.get('content-type')?.slice(0, 200) || null,
      observedSizeBytes,
      observedAt: new Date().toISOString(),
    });
    transaction.onerror = () => reject(transaction.error || new Error('Discovery storage failed.'));
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key !== CACHE &&
                (key.startsWith('midnight-prism-') ||
                  key === 'hub-v4-cache' ||
                  key.startsWith('hub-pwa-')),
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type !== 'OFFLINE_LAUNCH_CONTEXT') return;
  const url = normalizedLaunchUrl(event.data.url);
  const gameId = event.data.gameId;
  if (!url || !/^[A-Za-z0-9._:-]{1,160}$/u.test(gameId)) return;
  const context = { url, gameId, expiresAt: Date.now() + DISCOVERY_CONTEXT_TTL_MS };
  launchContexts.set(url, context);
  event.waitUntil?.(putLaunchContext(context).catch(() => undefined));
});

async function appNavigationResponse(request) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NAVIGATION_NETWORK_TIMEOUT_MS);
  try {
    const response = await fetch(request, { signal: controller.signal });
    return response;
  } catch {
    const cache = await caches.open(CACHE).catch(() => null);
    return (
      (await cache?.match('/').catch(() => null)) ??
      new Response('The Hub shell is not available offline yet.', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    );
  } finally {
    clearTimeout(timeout);
  }
}

self.__midnightPrismAppNavigationResponse = appNavigationResponse;

async function shellAssetResponse(request, event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request).catch(() => null);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(cache.put(request, copy));
    }
    return response;
  } catch {
    return (
      (await cache.match(request).catch(() => null)) ??
      new Response('This part of the Hub is not available offline yet.', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    );
  }
}

self.__midnightPrismShellAssetResponse = shellAssetResponse;

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Game files go straight to the network. They used to pass through here so each response could be
  // logged for the offline packager, which has been retired; that cost an IndexedDB write per file.
  if (url.pathname.startsWith('/games/') || url.pathname.startsWith('/runtime/')) return;
  if (request.mode === 'navigate') {
    if (!['/', '/hub', '/hub/', '/index.html', '/members', '/members/', '/loggedin', '/loggedin/', '/launcher.html', '/offline-launch.html'].includes(url.pathname))
      return;
    if (url.pathname === '/offline-launch.html') {
      event.respondWith(
        caches.match('/offline-launch.html').then(
          (cached) =>
            cached ??
            fetch(request).then((response) => {
              if (response.ok) {
                const copy = response.clone();
                event.waitUntil(
                  caches.open(CACHE).then((cache) => cache.put('/offline-launch.html', copy)),
                );
              }
              return response;
            }),
        ),
      );
      return;
    }
    event.respondWith(appNavigationResponse(request, event));
    return;
  }
  if (!url.pathname.startsWith('/assets/') && !SHELL.includes(url.pathname)) return;
  event.respondWith(shellAssetResponse(request, event));
});

self.__midnightPrismResolveDiscoveryGameId = resolveDiscoveryGameId;

const SHELL_CACHE = 'midnight-prism-offline-shell-v1-combined-address';
const SHELL_PATHS = [
  '/offline-installer.html',
  '/offline-installer.js',
  '/offline-player.html',
  '/offline-vault-player.html',
  '/offline-player.js',
  '/offline-player.css',
];
const PRODUCTION_HUB_ORIGINS = new Set(['https://dmti14yk22czi.cloudfront.net', 'https://d3bvawr3exndxa.cloudfront.net', 'https://d3g3bgr0evam14.cloudfront.net']);
const LOCAL_PACKAGE_HOSTS = new Set(['localhost', '127.0.0.1']);
const LOCAL_HUB_ORIGINS = new Set([
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:4174',
  'http://127.0.0.1:4174',
]);
const INSTALLER_CAPABILITY = /^cap_[a-f0-9]{32}$/u;
const authorizedInstallers = new Map();

function trustedHubOrigin(origin) {
  try {
    const packageHostname = new URL(self.location.origin).hostname;
    return (
      PRODUCTION_HUB_ORIGINS.has(origin) ||
      (LOCAL_PACKAGE_HOSTS.has(packageHostname) && LOCAL_HUB_ORIGINS.has(origin))
    );
  } catch {
    return false;
  }
}

self.__midnightPrismTrustedHubOrigin = trustedHubOrigin;

async function rangedCachedResponse(cached, range) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range.trim());
  const body = await cached.arrayBuffer();
  const length = body.byteLength;
  const invalid = () =>
    new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${length}`, 'accept-ranges': 'bytes' },
    });
  if (!match || (!match[1] && !match[2]) || length === 0) return invalid();
  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return invalid();
    start = Math.max(0, length - suffixLength);
    end = length - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : length - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= length ||
      end < start
    )
      return invalid();
    end = Math.min(end, length - 1);
  }
  const headers = new Headers(cached.headers);
  headers.set('accept-ranges', 'bytes');
  headers.set('content-range', `bytes ${start}-${end}/${length}`);
  headers.set('content-length', String(end - start + 1));
  return new Response(body.slice(start, end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers,
  });
}

async function cachedGameResponse(request) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (!cached) return null;
  const range = request.headers.get('range');
  return range ? rangedCachedResponse(cached, range) : cached;
}

self.__midnightPrismCachedGameResponse = cachedGameResponse;

async function cachedGameHeadResponse(request) {
  // A HEAD probe must refer to the exact immutable object. Ignore only the
  // method so a cached GET can answer it; unlike game runtime GETs, never
  // discard the query string here.
  const cached = await caches.match(request, { ignoreMethod: true });
  if (!cached) return null;
  const range = request.headers.get('range');
  if (!range)
    return new Response(null, {
      status: cached.status,
      statusText: cached.statusText,
      headers: new Headers(cached.headers),
    });

  const ranged = await rangedCachedResponse(cached, range);
  return new Response(null, {
    status: ranged.status,
    statusText: ranged.statusText,
    headers: new Headers(ranged.headers),
  });
}

self.__midnightPrismCachedGameHeadResponse = cachedGameHeadResponse;

function unavailableResponse(message) {
  return new Response(message, {
    status: 503,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    },
  });
}

async function controlledInstallerClient(event) {
  if (!event.clientId) return false;
  const capability = authorizedInstallers.get(event.clientId);
  if (!capability) return false;
  const client = await self.clients.get(event.clientId).catch(() => null);
  if (!client) return false;
  try {
    const url = new URL(client.url);
    return (
      url.origin === self.location.origin &&
      url.pathname === '/offline-installer.html' &&
      url.searchParams.get('capability') === capability
    );
  } catch {
    return false;
  }
}

function authorizeInstallerNavigation(event, url) {
  if (
    url.pathname !== '/offline-installer.html' ||
    typeof event.resultingClientId !== 'string' ||
    !event.resultingClientId
  )
    return false;
  const capability = url.searchParams.get('capability');
  if (!INSTALLER_CAPABILITY.test(String(capability || ''))) return false;
  let referrerOrigin;
  try {
    referrerOrigin = new URL(event.request.referrer).origin;
  } catch {
    return false;
  }
  if (!trustedHubOrigin(referrerOrigin) || url.searchParams.get('parentOrigin') !== referrerOrigin)
    return false;
  authorizedInstallers.set(event.resultingClientId, capability);
  return true;
}

self.__midnightPrismAuthorizeInstallerNavigation = authorizeInstallerNavigation;

async function packageResponse(event) {
  const cached = await cachedGameResponse(event.request);
  if (cached) return cached;
  if (await controlledInstallerClient(event)) return fetch(event.request, { credentials: 'omit' });
  return unavailableResponse(
    'This saved game is incomplete. Reconnect and repair it from Settings.',
  );
}

self.__midnightPrismPackageResponse = packageResponse;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_PATHS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) => key.startsWith('midnight-prism-offline-shell-v1-') && key !== SHELL_CACHE,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' && request.method !== 'HEAD') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === 'HEAD') {
    if (!url.pathname.startsWith('/game-packages/')) return;
    event.respondWith(
      cachedGameHeadResponse(request).then(
        (cached) =>
          cached ??
          unavailableResponse(
            'This saved game is incomplete. Reconnect and repair it from Settings.',
          ),
      ),
    );
    return;
  }
  if (SHELL_PATHS.includes(url.pathname)) {
    if (url.pathname === '/offline-installer.html') authorizeInstallerNavigation(event, url);
    event.respondWith(
      caches
        .open(SHELL_CACHE)
        .then((cache) => cache.match(url.pathname))
        .then(
          (cached) =>
            cached ??
            unavailableResponse(
              'Offline game files are missing. Reconnect and repair the saved game.',
            ),
        ),
    );
    return;
  }
  if (!url.pathname.startsWith('/game-packages/')) return;
  event.respondWith(packageResponse(event));
});

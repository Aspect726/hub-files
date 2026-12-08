// The Hub play origin: serves uploaded custom games from Cache Storage under /p/<game-id>/.
// run.html writes the files after the Hub hands them over; nothing here touches the network.
const VERSION = 'hub-play-sw-1';
const PREFIX = 'hub-play-game-';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function keyFor(id, path, origin) {
  return new URL(`/p/${id}/${path.split('/').map(encodeURIComponent).join('/')}`, origin).href;
}

// Unity and Godot builds ship .gz/.br files that a web server would normally decode.
// Decode them here so the loader receives the bytes it expects.
async function decodeCompressed(response, path) {
  const lower = path.toLowerCase();
  const format = lower.endsWith('.gz') ? 'gzip' : lower.endsWith('.br') ? 'brotli' : null;
  if (!format || typeof DecompressionStream === 'undefined') return response;
  const bytes = new Uint8Array(await response.clone().arrayBuffer());
  if (format === 'gzip' && !(bytes[0] === 0x1f && bytes[1] === 0x8b)) return response;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    const body = await new Response(stream).arrayBuffer();
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(body, { status: 200, headers });
  } catch {
    return response;
  }
}

async function serve(request) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/');
  const id = parts[2];
  if (!id) return new Response('Missing game.', { status: 404 });
  const cache = await caches.open(PREFIX + id);
  let path = parts.slice(3).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  }).join('/');
  let hit = await cache.match(keyFor(id, path, url.origin), { ignoreSearch: true });
  if (!hit && (path === '' || path.endsWith('/'))) {
    path += 'index.html';
    hit = await cache.match(keyFor(id, path, url.origin), { ignoreSearch: true });
  }
  if (!hit) {
    // Case-insensitive fallback: games built on Windows often reference files with the wrong case.
    const wanted = keyFor(id, path, url.origin).toLowerCase();
    for (const key of await cache.keys()) {
      if (key.url.toLowerCase() === wanted) {
        hit = await cache.match(key);
        break;
      }
    }
  }
  if (!hit) {
    return new Response(`This file is not part of the uploaded game: ${path}`, {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  return decodeCompressed(hit, path);
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/p/')) return;
  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') return;
  event.respondWith(serve(event.request));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'VERSION') event.source?.postMessage({ type: 'VERSION', version: VERSION });
});

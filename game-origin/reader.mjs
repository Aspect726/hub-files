// CloudFront keeps the existing player and offline origins. Only cache misses read GitHub.
// The deployment includes a pinned index of [archive, offset, length, sha256, mime, encoding].
import { createHash } from 'node:crypto';

const downloads = new Map();
const releaseRoot = 'https://github.com/Aspect726/hub-files/releases/download/';
const allowedHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

async function locate(tag, part) {
  const name = 'hub-' + String(part).padStart(3, '0') + '.tar';
  const path = releaseRoot + encodeURIComponent(tag) + '/' + name;
  const cached = downloads.get(path);
  if (cached && cached.until > Date.now()) return cached.url;
  const response = await fetch(path, { redirect: 'manual', signal: AbortSignal.timeout(9000) });
  await response.body?.cancel();
  if (response.status !== 302) throw new Error('Release lookup failed');
  const url = new URL(response.headers.get('location'));
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) throw new Error('Invalid release location');
  downloads.set(path, { url, until: Date.now() + 10 * 60 * 1000 });
  return url;
}

async function readFile(tag, entry) {
  const [part, start, length, hash] = entry;
  if (length === 0) return Buffer.alloc(0);
  const end = start + length - 1;
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = await locate(tag, part);
    const response = await fetch(url, {
      headers: { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(35000),
      redirect: 'error',
    });
    const range = response.headers.get('content-range');
    if (response.status !== 206 || !range?.startsWith('bytes ' + start + '-' + end + '/') ||
        Number(response.headers.get('content-length')) !== length) {
      await response.body?.cancel();
      downloads.clear();
      if (attempt === 0) continue;
      throw new Error('Unexpected archive range');
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length !== length || createHash('sha256').update(data).digest('hex') !== hash)
      throw new Error('Release file checksum mismatch');
    return data;
  }
}

export function byteRange(value, length) {
  if (!value) return [0, length - 1];
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  return start <= end ? [start, end] : null;
}

function failure(statusCode, headers = {}) {
  return { statusCode, headers: { 'cache-control': 'no-store', ...headers }, data: Buffer.alloc(0) };
}

export async function serve(event, index) {
  const method = event.requestContext.http.method;
  if (method === 'OPTIONS') return failure(204);
  if (method !== 'GET' && method !== 'HEAD') return failure(405);
  const headers = event.headers || {};
  let key;
  try {
    key = decodeURIComponent(event.rawPath.slice(1));
  } catch {
    return failure(400);
  }
  const library = headers['x-hub-library'];
  const allowed = library === 'play' ? /^(games|runtime)\//.test(key)
    : library === 'offline' && key.startsWith('game-packages/');
  if (!allowed || !Object.hasOwn(index.files, key)) return failure(404);
  const entry = index.files[key];
  const [, , length, hash, type, encoding] = entry;
  const etag = '"' + hash + '"';
  const metadata = {
    'content-type': type,
    'cache-control': 'public, max-age=300, s-maxage=604800, stale-if-error=86400',
    'accept-ranges': 'bytes',
    etag,
  };
  if (encoding) metadata['content-encoding'] = encoding;
  if (headers['if-none-match'] === etag) return { statusCode: 304, headers: metadata, data: Buffer.alloc(0) };
  const range = headers['if-range'] && headers['if-range'] !== etag ? null : headers.range;
  const bounds = byteRange(range, length);
  if (!bounds) return failure(416, { 'content-range': 'bytes */' + length });
  const [start, end] = bounds;
  metadata['content-length'] = String(end - start + 1);
  if (range) metadata['content-range'] = 'bytes ' + start + '-' + end + '/' + length;
  const data = method === 'HEAD' ? Buffer.alloc(0) : (await readFile(index.tag, entry)).subarray(start, end + 1);
  return { statusCode: range ? 206 : 200, headers: metadata, data };
}

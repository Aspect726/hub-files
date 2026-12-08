(() => {
  'use strict';

  const CHANNEL = 'midnight-prism-offline-v1';
  const CACHE_PREFIX = 'midnight-prism-offline-game-v1';
  const DB_NAME = 'midnight-prism-package-installer';
  const DB_VERSION = 6;
  const PROGRESS_STORE = 'progress-v1';
  const ACTIVE_STORE = 'active-owner-v1';
  const LEGACY_PERMISSION_STORE = 'permission-v1';
  const LEGACY_TRUST_STORE = 'trust-v1';
  const LEGACY_ACTIVE_STORE = 'active-viewer-v1';
  const PRODUCTION_HUB_ORIGINS = new Set(['https://dmti14yk22czi.cloudfront.net', 'https://d3bvawr3exndxa.cloudfront.net', 'https://d3g3bgr0evam14.cloudfront.net']);
  const LOCAL_PACKAGE_HOSTS = new Set(['localhost', '127.0.0.1']);
  const LOCAL_HUB_ORIGINS = new Set([
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    'http://localhost:4174',
    'http://127.0.0.1:4174',
  ]);
  const MAX_PACKAGE_FILE_BYTES = 128 * 1024 * 1024;
  const MAX_PACKAGE_FILES = 20_000;
  const SHA256_HEX = /^[a-f0-9]{64}$/u;
  const GAME_ID = /^[A-Za-z0-9._:-]{1,160}$/u;
  const VAULT_RUNTIME_BOUNDARY = 'opaque-cached-package-v2';
  const CURATED_RUNTIME_BOUNDARY = 'curated-package-v1';
  const parameters = new URLSearchParams(location.search);
  const parentOrigin = parameters.get('parentOrigin');
  const installerCapability = parameters.get('capability');
  const operations = new Map();

  function validParentOrigin(value) {
    if (!value) return false;
    try {
      const url = new URL(value);
      return (
        url.origin === value &&
        (PRODUCTION_HUB_ORIGINS.has(url.origin) ||
          (LOCAL_PACKAGE_HOSTS.has(location.hostname) && LOCAL_HUB_ORIGINS.has(url.origin)))
      );
    } catch {
      return false;
    }
  }

  if (
    !validParentOrigin(parentOrigin) ||
    !/^cap_[a-f0-9]{32}$/u.test(String(installerCapability || ''))
  )
    return;

  function safePart(value) {
    return String(value)
      .replace(/[^a-z0-9_-]/giu, '-')
      .slice(0, 120);
  }

  function cacheName(gameId, version) {
    return `${CACHE_PREFIX}-${safePart(gameId)}-${safePart(version)}`;
  }

  function packageUrl(raw) {
    const url = new URL(raw, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/game-packages/'))
      throw Object.assign(new Error('This saved game used an unexpected address.'), {
        code: 'PACKAGE_INVALID',
      });
    url.hash = '';
    return url.toString();
  }

  function invalidManifest(message = 'This saved game did not match its verified release.') {
    return Object.assign(new Error(message), { code: 'PACKAGE_INVALID' });
  }

  function validPackagePath(value) {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 1024 &&
      !value.startsWith('/') &&
      !value.includes('\\') &&
      value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    );
  }

  function validAbsoluteUrl(value) {
    if (typeof value !== 'string') return false;
    try {
      return new URL(value).toString().length > 0;
    } catch {
      return false;
    }
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error || new Error('Storage could not open.'));
      request.onupgradeneeded = () => {
        const database = request.result;
        if (database.objectStoreNames.contains(LEGACY_PERMISSION_STORE))
          database.deleteObjectStore(LEGACY_PERMISSION_STORE);
        if (database.objectStoreNames.contains(LEGACY_TRUST_STORE))
          database.deleteObjectStore(LEGACY_TRUST_STORE);
        if (database.objectStoreNames.contains(LEGACY_ACTIVE_STORE))
          database.deleteObjectStore(LEGACY_ACTIVE_STORE);
        if (!database.objectStoreNames.contains(PROGRESS_STORE))
          database.createObjectStore(PROGRESS_STORE, { keyPath: 'id' });
        if (!database.objectStoreNames.contains(ACTIVE_STORE))
          database.createObjectStore(ACTIVE_STORE, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
    });
  }

  async function getRecord(storeName, key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readonly');
      const request = transaction.objectStore(storeName).get(key);
      request.onerror = () => reject(request.error || new Error('Storage could not be read.'));
      request.onsuccess = () => resolve(request.result || null);
      transaction.oncomplete = () => database.close();
    });
  }

  async function putRecord(storeName, value) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      transaction.objectStore(storeName).put(value);
      transaction.onerror = () => reject(transaction.error || new Error('Storage is full.'));
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    });
  }

  async function deleteRecord(storeName, key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      transaction.objectStore(storeName).delete(key);
      transaction.onerror = () =>
        reject(transaction.error || new Error('Storage could not remove the copy.'));
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    });
  }

  function response(requestId, type, result) {
    parent.postMessage({ channel: CHANNEL, requestId, type, result }, parentOrigin);
  }

  function progress(requestId, completedUrls, downloadedBytes) {
    parent.postMessage(
      { channel: CHANNEL, requestId, type: 'PROGRESS', completedUrls, downloadedBytes },
      parentOrigin,
    );
  }

  function failure(requestId, caught) {
    document.body.dataset.offlineInstallerState = 'error';
    const quota = caught instanceof DOMException && caught.name === 'QuotaExceededError';
    parent.postMessage(
      {
        channel: CHANNEL,
        requestId,
        type: 'ERROR',
        error: {
          code: quota ? 'QUOTA_EXCEEDED' : caught?.code || 'DOWNLOAD_FAILED',
          message: quota
            ? 'Browser storage filled up. The previous offline copy is still safe.'
            : caught?.message || 'The offline copy could not finish.',
        },
      },
      parentOrigin,
    );
  }

  async function digest(value) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', value));
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return { hex };
  }

  function checksumMatches(expected, actual) {
    return typeof expected === 'string' && SHA256_HEX.test(expected) && expected === actual.hex;
  }

  function validateManifest(manifest, expected) {
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      manifest.schemaVersion !== 1 ||
      !GAME_ID.test(String(manifest.gameId || '')) ||
      manifest.gameId !== expected.gameId ||
      !SHA256_HEX.test(String(manifest.version || '')) ||
      manifest.version !== expected.version ||
      !validPackagePath(manifest.entryFile) ||
      !validAbsoluteUrl(manifest.originalSourceUrl) ||
      typeof manifest.verifiedAt !== 'string' ||
      Number.isNaN(Date.parse(manifest.verifiedAt)) ||
      !Number.isSafeInteger(manifest.totalSizeBytes) ||
      manifest.totalSizeBytes < 0 ||
      manifest.totalSizeBytes !== expected.totalSizeBytes ||
      !Array.isArray(manifest.files) ||
      manifest.files.length > MAX_PACKAGE_FILES ||
      manifest.files.length !== expected.fileCount
    )
      throw invalidManifest();
    const paths = new Set();
    const urls = new Set();
    let totalSizeBytes = 0;
    for (const file of manifest.files) {
      if (
        !file ||
        typeof file !== 'object' ||
        !validPackagePath(file.path) ||
        !validAbsoluteUrl(file.originalUrl) ||
        !Number.isSafeInteger(file.sizeBytes) ||
        file.sizeBytes < 0 ||
        file.sizeBytes > MAX_PACKAGE_FILE_BYTES ||
        typeof file.contentType !== 'string' ||
        file.contentType.length < 1 ||
        file.contentType.length > 200 ||
        !SHA256_HEX.test(String(file.sha256 || '')) ||
        typeof file.required !== 'boolean'
      )
        throw invalidManifest();
      const url = packageUrl(file.url);
      if (paths.has(file.path) || urls.has(url)) throw invalidManifest();
      paths.add(file.path);
      urls.add(url);
      totalSizeBytes += file.sizeBytes;
      if (!Number.isSafeInteger(totalSizeBytes)) throw invalidManifest();
    }
    if (totalSizeBytes !== manifest.totalSizeBytes) throw invalidManifest();
    const entry = manifest.files.find((file) => file.path === manifest.entryFile);
    if (!entry || packageUrl(entry.url) !== packageUrl(expected.entryUrl))
      throw invalidManifest('This saved game has no verified starting page.');
    return manifest;
  }

  function htmlContentType(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split(';').map((part) => part.trim().toLowerCase());
    if (parts[0] !== 'text/html') return false;
    const charset = parts.find((part) => part.startsWith('charset='));
    return !charset || /^charset=["']?utf-?8["']?$/u.test(charset);
  }

  function runtimeForManifest(manifest, source) {
    if (source === 'curated')
      return { sourceType: source, runtimeBoundary: CURATED_RUNTIME_BOUNDARY };
    if (source !== 'vault') throw invalidManifest('This saved game has no approved runtime.');
    const entry = manifest.files.find((file) => file.path === manifest.entryFile);
    if (
      manifest.files.length < 1 ||
      !entry ||
      entry.required !== true ||
      entry.sizeBytes <= 0 ||
      entry.sizeBytes > MAX_PACKAGE_FILE_BYTES ||
      manifest.totalSizeBytes < entry.sizeBytes ||
      !htmlContentType(entry.contentType)
    )
      throw invalidManifest('This Vault title does not have a verified HTML starting page.');
    return {
      sourceType: source,
      runtimeBoundary: VAULT_RUNTIME_BOUNDARY,
      fileCount: manifest.files.length,
      totalSizeBytes: manifest.totalSizeBytes,
      entrySha256: entry.sha256,
      entrySizeBytes: entry.sizeBytes,
      entryContentType: entry.contentType,
    };
  }

  async function fetchManifest(payload, signal) {
    const source = payload?.source;
    const version = payload?.version;
    if (
      !['curated', 'vault'].includes(source) ||
      !version ||
      typeof version !== 'object' ||
      !GAME_ID.test(String(version.gameId || '')) ||
      !SHA256_HEX.test(String(version.version || '')) ||
      !SHA256_HEX.test(String(version.manifestSha256 || '')) ||
      !Number.isSafeInteger(version.totalSizeBytes) ||
      version.totalSizeBytes < 0 ||
      !Number.isSafeInteger(version.fileCount) ||
      version.fileCount < 0 ||
      version.fileCount > MAX_PACKAGE_FILES
    )
      throw invalidManifest();
    const response = await fetch(packageUrl(version.manifestUrl), {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('The saved game details were unavailable.');
    const body = await response.arrayBuffer();
    const actual = await digest(body);
    if (actual.hex !== version.manifestSha256)
      throw Object.assign(new Error('The saved game details did not match the verified copy.'), {
        code: 'CHECKSUM_MISMATCH',
      });
    let manifest;
    try {
      manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      throw invalidManifest();
    }
    const validated = validateManifest(manifest, version);
    runtimeForManifest(validated, source);
    return validated;
  }

  async function inspectState(manifest, stateId, fallbackCacheName, source) {
    const runtime = runtimeForManifest(manifest, source);
    const state = await getRecord(PROGRESS_STORE, stateId);
    const legacyCurated = source === 'curated' && state?.sourceType === undefined;
    if (
      state?.complete === true &&
      !legacyCurated &&
      (state.sourceType !== runtime.sourceType || state.runtimeBoundary !== runtime.runtimeBoundary)
    )
      return { completedUrls: [], downloadedBytes: 0 };
    const cache = await caches.open(state?.cacheName || fallbackCacheName);
    const candidates = new Set(Array.isArray(state?.completedUrls) ? state.completedUrls : []);
    const completedUrls = [];
    let downloadedBytes = 0;
    for (const file of manifest.files) {
      const url = packageUrl(file.url);
      if (!candidates.has(url)) continue;
      const cached = await cache.match(url);
      if (cached?.headers.get('x-hub-sha256') !== String(file.sha256 || '')) continue;
      completedUrls.push(url);
      downloadedBytes += Number(file.sizeBytes) || 0;
    }
    return { completedUrls, downloadedBytes };
  }

  function inspect(manifest, source) {
    return inspectState(
      manifest,
      `${manifest.gameId}:${manifest.version}`,
      cacheName(manifest.gameId, manifest.version),
      source,
    );
  }

  async function install(manifest, source, requestId, signal, repair) {
    const runtime = runtimeForManifest(manifest, source);
    const baseStateId = `${manifest.gameId}:${manifest.version}`;
    const previous = await getRecord(PROGRESS_STORE, baseStateId);
    const canonicalCacheName = cacheName(manifest.gameId, manifest.version);
    const repairSlot = String(previous?.cacheName || '').endsWith('-repair-a') ? 'b' : 'a';
    const targetCacheName = repair
      ? `${canonicalCacheName}-repair-${repairSlot}`
      : previous?.cacheName || canonicalCacheName;
    const progressStateId = repair ? `${baseStateId}:repair-${repairSlot}` : baseStateId;
    const cache = await caches.open(targetCacheName);
    const inspected = repair
      ? await inspectState(manifest, progressStateId, targetCacheName, source)
      : await inspect(manifest, source);
    const completed = new Set(inspected.completedUrls);
    let downloadedBytes = inspected.downloadedBytes;
    const missingOptional = [];
    for (const file of manifest.files) {
      const url = packageUrl(file.url);
      if (completed.has(url) && (await cache.match(url))) continue;
      try {
        const fetched = await fetch(url, {
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          signal,
        });
        if (!fetched.ok) throw new Error('Part of this saved game was unavailable.');
        const body = await fetched.arrayBuffer();
        if (Number(file.sizeBytes) > 0 && body.byteLength !== Number(file.sizeBytes))
          throw Object.assign(new Error('Part of this saved game was incomplete.'), {
            code: 'PACKAGE_INVALID',
          });
        if (!checksumMatches(file.sha256, await digest(body)))
          throw Object.assign(
            new Error('Part of this saved game did not match the verified release.'),
            {
              code: 'CHECKSUM_MISMATCH',
            },
          );
        const headers = new Headers(fetched.headers);
        headers.set('content-type', file.contentType || 'application/octet-stream');
        headers.set('content-length', String(body.byteLength));
        headers.set('x-hub-sha256', String(file.sha256 || ''));
        await cache.put(url, new Response(body, { status: 200, headers }));
        completed.add(url);
        downloadedBytes += Number(file.sizeBytes) || body.byteLength;
        await putRecord(PROGRESS_STORE, {
          id: progressStateId,
          gameId: manifest.gameId,
          version: manifest.version,
          cacheName: targetCacheName,
          completedUrls: [...completed],
          downloadedBytes,
          complete: false,
          ...runtime,
          updatedAt: new Date().toISOString(),
        });
        progress(requestId, [...completed], downloadedBytes);
      } catch (caught) {
        if (!file.required && !(caught instanceof DOMException && caught.name === 'AbortError')) {
          missingOptional.push(file.path);
          continue;
        }
        throw caught;
      }
    }
    for (const file of manifest.files.filter((item) => item.required)) {
      const url = packageUrl(file.url);
      if (!completed.has(url) || !(await cache.match(url)))
        throw new Error('A required part of this saved game is still missing.');
    }
    const entryUrl = packageUrl(
      manifest.files.find(
        (file) =>
          String(file.path).replace(/^\.\//u, '').replace(/^\//u, '') ===
          String(manifest.entryFile).replace(/^\.\//u, '').replace(/^\//u, ''),
      ).url,
    );
    await putRecord(PROGRESS_STORE, {
      id: baseStateId,
      gameId: manifest.gameId,
      version: manifest.version,
      cacheName: targetCacheName,
      entryUrl,
      completedUrls: [...completed],
      downloadedBytes,
      missingOptional,
      complete: true,
      ...runtime,
      ...(source === 'vault'
        ? {
            runtimeFiles: manifest.files.map((file) => ({
              url: packageUrl(file.url),
              path: file.path,
              sha256: file.sha256,
              sizeBytes: file.sizeBytes,
              contentType: file.contentType,
              required: file.required,
            })),
          }
        : {}),
      updatedAt: new Date().toISOString(),
    });
    if (progressStateId !== baseStateId) await deleteRecord(PROGRESS_STORE, progressStateId);
    if (previous?.cacheName && previous.cacheName !== targetCacheName)
      await caches.delete(previous.cacheName);
    return { completedUrls: [...completed], downloadedBytes };
  }

  async function activate({ ownerHandle, gameId, version, source }) {
    if (
      typeof ownerHandle !== 'string' ||
      !/^owner_[A-Za-z0-9_-]{20,120}$/u.test(ownerHandle) ||
      typeof gameId !== 'string' ||
      !gameId ||
      typeof version !== 'string'
    )
      throw Object.assign(new Error('Offline access could not be verified.'), {
        code: 'PACKAGE_INVALID',
      });
    const complete = await getRecord(PROGRESS_STORE, `${gameId}:${version}`);
    const legacyCurated = source === 'curated' && complete?.sourceType === undefined;
    if (
      !['curated', 'vault'].includes(source) ||
      !complete?.complete ||
      complete.version !== version ||
      (!legacyCurated && complete.sourceType !== source) ||
      (source === 'vault' &&
        (complete.runtimeBoundary !== VAULT_RUNTIME_BOUNDARY ||
          !Number.isSafeInteger(complete.fileCount) ||
          complete.fileCount < 1 ||
          !Array.isArray(complete.runtimeFiles) ||
          complete.runtimeFiles.length !== complete.fileCount ||
          !Number.isSafeInteger(complete.totalSizeBytes) ||
          complete.totalSizeBytes < complete.entrySizeBytes ||
          !SHA256_HEX.test(String(complete.entrySha256 || '')) ||
          !Number.isSafeInteger(complete.entrySizeBytes) ||
          complete.entrySizeBytes <= 0 ||
          !htmlContentType(complete.entryContentType)))
    )
      throw Object.assign(new Error('The offline copy is not complete.'), {
        code: 'PACKAGE_INVALID',
      });
    await putRecord(ACTIVE_STORE, {
      id: `${ownerHandle}:${gameId}`,
      ownerHandle,
      gameId,
      version,
      entryUrl: complete.entryUrl,
      sourceType: source,
      runtimeBoundary: source === 'vault' ? VAULT_RUNTIME_BOUNDARY : CURATED_RUNTIME_BOUNDARY,
      activatedAt: new Date().toISOString(),
    });
  }

  async function deactivate({ ownerHandle, gameId, version }) {
    if (typeof ownerHandle !== 'string' || typeof gameId !== 'string') return;
    const id = `${ownerHandle}:${gameId}`;
    const active = await getRecord(ACTIVE_STORE, id);
    if (active && (!version || active.version === version)) await deleteRecord(ACTIVE_STORE, id);
  }

  async function deactivateOwner({ ownerHandle }) {
    if (!/^owner_[A-Za-z0-9_-]{20,120}$/u.test(String(ownerHandle || ''))) return;
    const database = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(ACTIVE_STORE, 'readwrite');
      const request = transaction.objectStore(ACTIVE_STORE).openCursor();
      request.onerror = () => reject(request.error || new Error('Storage could not be read.'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (cursor.value?.ownerHandle === ownerHandle) cursor.delete();
        cursor.continue();
      };
      transaction.onerror = () =>
        reject(transaction.error || new Error('Storage could not update.'));
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    });
  }

  async function deleteActivePointers(gameId, version) {
    const database = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(ACTIVE_STORE, 'readwrite');
      const store = transaction.objectStore(ACTIVE_STORE);
      const request = store.openCursor();
      request.onerror = () => reject(request.error || new Error('Storage could not be read.'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (cursor.value?.gameId === gameId && (!version || cursor.value?.version === version))
          cursor.delete();
        cursor.continue();
      };
      transaction.onerror = () =>
        reject(transaction.error || new Error('Storage could not update.'));
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    });
  }

  async function remove({ gameId, version }) {
    const stateId = `${gameId}:${version}`;
    const state = await getRecord(PROGRESS_STORE, stateId);
    await caches.delete(state?.cacheName || cacheName(gameId, version));
    await deleteRecord(PROGRESS_STORE, stateId);
    await deleteRecord(PROGRESS_STORE, `${stateId}:repair-a`);
    await deleteRecord(PROGRESS_STORE, `${stateId}:repair-b`);
    await deleteActivePointers(gameId, version);
  }

  async function handle(event) {
    if (
      event.origin !== parentOrigin ||
      event.source !== parent ||
      event.data?.channel !== CHANNEL ||
      typeof event.data.requestId !== 'string'
    )
      return;
    const { requestId, type, payload } = event.data;
    if (type === 'CANCEL') {
      operations.get(requestId)?.abort();
      operations.delete(requestId);
      return;
    }
    const controller = new AbortController();
    operations.set(requestId, controller);
    try {
      if (type === 'SET_PERMISSION' || type === 'CLEAR_PERMISSION')
        response(requestId, 'RESULT', null);
      else if (type === 'FETCH_MANIFEST')
        response(requestId, 'RESULT', await fetchManifest(payload, controller.signal));
      else if (type === 'INSPECT')
        response(requestId, 'RESULT', await inspect(payload?.manifest || payload, payload?.source));
      else if (type === 'INSTALL') {
        document.body.dataset.offlineInstallerState = 'installing';
        const manifest = payload?.manifest || payload;
        response(
          requestId,
          'RESULT',
          await install(
            manifest,
            payload?.source,
            requestId,
            controller.signal,
            payload?.repair === true,
          ),
        );
        document.body.dataset.offlineInstallerState = 'ready';
      } else if (type === 'ACTIVATE') response(requestId, 'RESULT', await activate(payload));
      else if (type === 'DEACTIVATE') response(requestId, 'RESULT', await deactivate(payload));
      else if (type === 'DEACTIVATE_OWNER')
        response(requestId, 'RESULT', await deactivateOwner(payload));
      else if (type === 'REMOVE') response(requestId, 'RESULT', await remove(payload));
      else if (type === 'STORAGE_INFO') {
        const estimate = await navigator.storage?.estimate();
        const persistent = (await navigator.storage?.persisted?.().catch(() => false)) || false;
        const usageBytes = estimate?.usage || 0;
        const quotaBytes = estimate?.quota || 0;
        response(requestId, 'RESULT', {
          usageBytes,
          quotaBytes,
          availableBytes: Math.max(0, quotaBytes - usageBytes),
          persistent,
        });
      } else if (type === 'PERSIST')
        response(
          requestId,
          'RESULT',
          (await navigator.storage?.persist?.().catch(() => false)) || false,
        );
      else throw new Error('Unknown offline storage request.');
    } catch (caught) {
      if (!(caught instanceof DOMException && caught.name === 'AbortError'))
        failure(requestId, caught);
    } finally {
      operations.delete(requestId);
    }
  }

  addEventListener('message', (event) => void handle(event));
  const controlledAtLoad = Boolean(navigator.serviceWorker?.controller);
  const workerReady = controlledAtLoad
    ? navigator.serviceWorker.ready
    : navigator.serviceWorker
        ?.register('/offline-package-sw.js', { scope: '/' })
        .then(() => navigator.serviceWorker.ready);
  if (!workerReady) failure('ready', new Error('Offline storage is not supported.'));
  else
    void workerReady
      .then(() => {
        if (!controlledAtLoad) {
          document.body.dataset.offlineInstallerState = 'reloading';
          parent.postMessage(
            { channel: CHANNEL, requestId: 'ready', type: 'RELOAD_REQUIRED' },
            parentOrigin,
          );
          return;
        }
        document.body.dataset.offlineInstallerState = 'ready';
        parent.postMessage({ channel: CHANNEL, requestId: 'ready', type: 'READY' }, parentOrigin);
      })
      .catch((caught) => failure('ready', caught));
})();

(() => {
  'use strict';

  const CHANNEL = 'midnight-prism-offline-player-v1';
  const COMPILED_PACKAGE_ORIGIN = 'https://d29ybb0a35a86f.cloudfront.net';
  const DB_NAME = 'midnight-prism-offline';
  const DB_VERSION = 3;
  const PERMISSION_STORE = 'permission-v1';
  const TRUST_STORE = 'authority-trust-v1';
  const OWNER_STORE = 'package-owner-v1';
  const query = new URLSearchParams(location.search);
  const packageOriginValue = query.get('packageOrigin');
  const palettes = new Set(['cosmos', 'ink', 'heritage-forest', 'oxblood', 'graphite']);
  const retired = { plum: 'cosmos', 'burnished-brass': 'cosmos' };
  const themes = new Set(['night', 'daylight', 'system']);
  const motions = new Set(['full', 'reduced']);
  const palette = retired[query.get('palette')] ?? query.get('palette');
  const theme = query.get('theme');
  const motion = query.get('motion');
  const viewerId = query.get('viewerId');
  const gameId = query.get('gameId');
  const version = query.get('version');
  const sourceType = query.get('source') === 'vault' ? 'vault' : 'curated';
  document.body.dataset.palette = palettes.has(palette) ? palette : 'cosmos';
  document.body.dataset.theme = themes.has(theme) ? theme : 'night';
  document.body.dataset.motion = motions.has(motion) ? motion : 'full';
  const heading = document.querySelector('h1');
  const message = document.querySelector('.message');
  const close = document.querySelector('button');
  let frame = null;
  let expiryTimer = 0;
  let handshakeTimer = 0;

  function fail(title, detail) {
    if (expiryTimer) clearTimeout(expiryTimer);
    if (handshakeTimer) clearTimeout(handshakeTimer);
    frame?.remove();
    frame = null;
    document.body.dataset.offlineLaunchState = 'error';
    document.title = title;
    heading.textContent = title;
    message.textContent = detail;
    close.hidden = false;
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error || new Error('Offline access could not open.'));
      request.onupgradeneeded = () => {
        // A launch page must never create an incomplete Hub database. The main
        // application creates and migrates the stores while connected.
        request.transaction?.abort();
        reject(new Error('Reconnect to prepare offline access.'));
      };
      request.onsuccess = () => resolve(request.result);
    });
  }

  async function record(storeName, key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readonly');
      const request = transaction.objectStore(storeName).get(key);
      request.onerror = () =>
        reject(request.error || new Error('Offline access could not be read.'));
      request.onsuccess = () => resolve(request.result || null);
      transaction.oncomplete = () => database.close();
    });
  }

  let packageOrigin;
  try {
    const candidate = new URL(packageOriginValue);
    const local =
      candidate.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(candidate.hostname);
    if (
      (candidate.protocol !== 'https:' && !local) ||
      candidate.origin === location.origin ||
      candidate.origin !== COMPILED_PACKAGE_ORIGIN
    )
      throw new Error('Invalid protected game origin');
    packageOrigin = candidate.origin;
  } catch {
    fail('Offline player unavailable', 'Return to the Hub and open the game again.');
    return;
  }

  if (
    !viewerId ||
    viewerId.length > 256 ||
    !gameId ||
    !/^[A-Za-z0-9._:-]{1,160}$/u.test(gameId) ||
    !/^[a-f0-9]{64}$/u.test(version || '')
  ) {
    fail('This link is incomplete', 'Return to the Hub and open the game again.');
    return;
  }

  async function start() {
    const [permission, trust, owner] = await Promise.all([
      record(PERMISSION_STORE, viewerId),
      record(TRUST_STORE, 'offline-authority'),
      record(OWNER_STORE, viewerId),
    ]);
    if (
      !trust ||
      !/^owner_[A-Za-z0-9_-]{20,120}$/u.test(owner?.ownerHandle || '') ||
      !(await globalThis.MidnightPrismOfflinePermission?.verify(
        permission,
        viewerId,
        Date.now(),
        trust,
      ))
    ) {
      fail('Reconnect to the Hub', 'Offline access on this laptop needs to be renewed.');
      return;
    }

    const nonce = crypto.randomUUID();
    const protectedFrame = document.createElement('iframe');
    let authorizationSent = false;
    frame = protectedFrame;
    protectedFrame.title = 'Offline game player';
    protectedFrame.referrerPolicy = 'no-referrer';
    protectedFrame.setAttribute(
      'sandbox',
      'allow-forms allow-modals allow-pointer-lock allow-scripts allow-same-origin',
    );
    protectedFrame.allow = "fullscreen 'src'; gamepad 'src'; autoplay 'src'";
    const player = new URL(
      sourceType === 'vault' ? '/offline-vault-player.html' : '/offline-player.html',
      packageOrigin,
    );
    for (const key of ['palette', 'theme', 'motion']) {
      const value = query.get(key);
      if (value) player.searchParams.set(key, value);
    }
    player.searchParams.set('parentOrigin', location.origin);
    player.searchParams.set('nonce', nonce);

    addEventListener('message', (event) => {
      if (
        event.origin !== packageOrigin ||
        event.source !== protectedFrame.contentWindow ||
        event.data?.channel !== CHANNEL ||
        event.data?.nonce !== nonce
      )
        return;
      if (event.data.type === 'HELLO') {
        if (authorizationSent) return;
        authorizationSent = true;
        protectedFrame.contentWindow?.postMessage(
          {
            channel: CHANNEL,
            type: 'AUTHORIZE',
            nonce,
            ownerHandle: owner.ownerHandle,
            gameId,
            version,
            expiresAt: permission.expiresAt,
            source: sourceType,
          },
          packageOrigin,
        );
      } else if (event.data.type === 'READY') {
        clearTimeout(handshakeTimer);
        document.body.dataset.offlineLaunchState = 'ready';
      } else if (event.data.type === 'ERROR') {
        fail(
          typeof event.data.title === 'string' ? event.data.title : 'Offline player unavailable',
          typeof event.data.message === 'string'
            ? event.data.message
            : 'Reconnect and repair this offline copy.',
        );
      }
    });

    const checkExpiry = () => {
      const remaining = new Date(permission.expiresAt).getTime() - Date.now();
      if (remaining <= 0) {
        fail('Reconnect to the Hub', 'Offline access on this laptop needs to be renewed.');
        return;
      }
      expiryTimer = window.setTimeout(checkExpiry, Math.min(remaining + 25, 60_000));
    };
    checkExpiry();
    handshakeTimer = window.setTimeout(
      () => fail('Offline player unavailable', 'Return to the Hub and try this game again.'),
      12_000,
    );
    protectedFrame.src = player.toString();
    document.body.append(protectedFrame);
  }

  close.addEventListener('click', () => window.close());
  void start().catch(() =>
    fail('Reconnect to the Hub', 'Offline access on this laptop needs to be renewed.'),
  );
})();

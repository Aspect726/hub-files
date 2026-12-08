(() => {
  'use strict';

  const CHANNEL = 'midnight-prism-offline-player-v1';
  const DB_NAME = 'midnight-prism-package-installer';
  const DB_VERSION = 6;
  const ACTIVE_STORE = 'active-owner-v1';
  const PROGRESS_STORE = 'progress-v1';
  const LEGACY_PERMISSION_STORE = 'permission-v1';
  const LEGACY_TRUST_STORE = 'trust-v1';
  const LEGACY_ACTIVE_STORE = 'active-viewer-v1';
  const VAULT_RUNTIME_BOUNDARY = 'opaque-cached-package-v2';
  const CURATED_RUNTIME_BOUNDARY = 'curated-package-v1';
  const VAULT_DOCUMENT_CHANNEL = 'midnight-prism-vault-document-v1';
  const VAULT_DOCUMENT_READY_TIMEOUT = 2_000;
  const VAULT_DOCUMENT_SETTLE_TIME = 50;
  const SHA256_HEX = /^[a-f0-9]{64}$/u;
  const message = document.querySelector('.message');
  const heading = document.querySelector('h1');
  const close = document.querySelector('button');
  const query = new URLSearchParams(location.search);
  const parentOrigin = query.get('parentOrigin');
  const nonce = query.get('nonce');
  const PRODUCTION_HUB_ORIGINS = new Set(['https://dmti14yk22czi.cloudfront.net', 'https://d3bvawr3exndxa.cloudfront.net', 'https://d3g3bgr0evam14.cloudfront.net']);
  const LOCAL_PACKAGE_HOSTS = new Set(['localhost', '127.0.0.1']);
  const localParents = new Set([
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    'http://localhost:4174',
    'http://127.0.0.1:4174',
  ]);
  const palettes = new Set(['burnished-brass', 'heritage-forest', 'oxblood', 'graphite']);
  const themes = new Set(['night', 'daylight', 'system']);
  const motions = new Set(['full', 'reduced']);
  const palette = query.get('palette');
  const theme = query.get('theme');
  const motion = query.get('motion');
  let gameFrame = null;
  let expiryTimer = 0;
  let handshakeTimer = 0;
  let vaultDocumentTimer = 0;
  let vaultDocumentPort = null;
  let vaultDocumentListener = null;
  let authorized = false;
  const ACTIVE_CHECK_INTERVAL = 2_000;

  function validParent(value) {
    if (!value || parent === window) return false;
    try {
      const url = new URL(value);
      return (
        url.origin === value &&
        (PRODUCTION_HUB_ORIGINS.has(url.origin) ||
          (LOCAL_PACKAGE_HOSTS.has(location.hostname) && localParents.has(url.origin)))
      );
    } catch {
      return false;
    }
  }

  function notify(type, title = '', detail = '') {
    if (!validParent(parentOrigin) || !nonce) return;
    parent.postMessage({ channel: CHANNEL, type, nonce, title, message: detail }, parentOrigin);
  }
  document.body.dataset.palette = palettes.has(palette) ? palette : 'heritage-forest';
  document.body.dataset.theme = themes.has(theme) ? theme : 'night';
  document.body.dataset.motion = motions.has(motion) ? motion : 'full';
  const shellRuntime = document.body.dataset.offlineRuntime === 'vault' ? 'vault' : 'curated';

  function fail(title, detail) {
    if (expiryTimer) clearTimeout(expiryTimer);
    if (handshakeTimer) clearTimeout(handshakeTimer);
    if (vaultDocumentTimer) clearTimeout(vaultDocumentTimer);
    vaultDocumentPort?.close();
    vaultDocumentPort = null;
    if (vaultDocumentListener) removeEventListener('message', vaultDocumentListener);
    vaultDocumentListener = null;
    gameFrame?.remove();
    gameFrame = null;
    document.body.dataset.offlinePlayerState = 'error';
    document.title = title;
    heading.textContent = title;
    message.textContent = detail;
    close.hidden = false;
    notify('ERROR', title, detail);
  }

  if (!validParent(parentOrigin) || !/^[A-Za-z0-9_-]{20,128}$/u.test(nonce || '')) {
    fail('Open this game from the Hub', 'This offline player cannot be opened directly.');
    return;
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () =>
        reject(request.error || new Error('Saved game storage could not open.'));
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

  async function record(storeName, key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readonly');
      const request = transaction.objectStore(storeName).get(key);
      request.onerror = () =>
        reject(request.error || new Error('Saved game storage could not be read.'));
      request.onsuccess = () => resolve(request.result || null);
      transaction.oncomplete = () => database.close();
    });
  }

  function htmlContentType(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split(';').map((part) => part.trim().toLowerCase());
    if (parts[0] !== 'text/html') return false;
    const charset = parts.find((part) => part.startsWith('charset='));
    return !charset || /^charset=["']?utf-?8["']?$/u.test(charset);
  }

  async function sha256(value) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', value));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function base64(value) {
    const bytes = new Uint8Array(value);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  function packageAssetUrl(raw, entryUrl) {
    try {
      const url = new URL(raw, entryUrl);
      url.search = '';
      url.hash = '';
      return url.toString();
    } catch {
      return null;
    }
  }

  function assetDataUrl(asset) {
    return `data:${asset.contentType};base64,${asset.base64}`;
  }

  function rewriteStylesheet(source, baseUrl, assets) {
    return source.replace(/url\(\s*(['"]?)([^'"()]+)\1\s*\)/giu, (match, quote, raw) => {
      const target = assets.get(packageAssetUrl(raw.trim(), baseUrl));
      return target ? `url("${assetDataUrl(target)}")` : match;
    });
  }

  function stylesheetDataUrl(asset, assets) {
    if (typeof asset.text !== 'string') return assetDataUrl(asset);
    const rewritten = rewriteStylesheet(asset.text, asset.url, assets);
    return `data:text/css;charset=utf-8;base64,${base64(new TextEncoder().encode(rewritten))}`;
  }

  function isolatedVaultDocument(source, entryUrl, runtimeAssets) {
    const assets = new Map(runtimeAssets.map((asset) => [asset.url, asset]));
    const resolveAsset = (raw) => assets.get(packageAssetUrl(raw, entryUrl));
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    parsed
      .querySelectorAll(
        'base, meta[http-equiv="refresh" i], meta[http-equiv="x-dns-prefetch-control" i]',
      )
      .forEach((node) => node.remove());
    parsed.querySelectorAll('link[rel]').forEach((node) => {
      const relations = new Set(
        (node.getAttribute('rel') || '').toLowerCase().split(/\s+/u).filter(Boolean),
      );
      if (
        ['dns-prefetch', 'preconnect', 'prefetch', 'prerender', 'modulepreload'].some((relation) =>
          relations.has(relation),
        )
      ) {
        node.remove();
        return;
      }
      const href = node.getAttribute('href');
      const asset = href ? resolveAsset(href) : null;
      if (asset) {
        node.setAttribute(
          'href',
          relations.has('stylesheet') ? stylesheetDataUrl(asset, assets) : assetDataUrl(asset),
        );
        node.removeAttribute('integrity');
        node.removeAttribute('crossorigin');
      }
    });
    for (const selector of ['script[src]', 'img[src]', 'audio[src]', 'video[src]', 'source[src]']) {
      parsed.querySelectorAll(selector).forEach((node) => {
        const raw = node.getAttribute('src');
        const asset = raw ? resolveAsset(raw) : null;
        if (!asset) return;
        node.setAttribute('src', assetDataUrl(asset));
        node.removeAttribute('integrity');
        node.removeAttribute('crossorigin');
      });
    }
    parsed.querySelectorAll('video[poster]').forEach((node) => {
      const raw = node.getAttribute('poster');
      const asset = raw ? resolveAsset(raw) : null;
      if (asset) node.setAttribute('poster', assetDataUrl(asset));
    });
    parsed.querySelectorAll('style').forEach((node) => {
      node.textContent = rewriteStylesheet(node.textContent || '', entryUrl, assets);
    });
    parsed.querySelectorAll('[style]').forEach((node) => {
      node.setAttribute(
        'style',
        rewriteStylesheet(node.getAttribute('style') || '', entryUrl, assets),
      );
    });
    const vaultCsp = [
      "default-src 'none'",
      "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
      "style-src 'unsafe-inline' data:",
      'img-src data: blob:',
      'font-src data: blob:',
      'media-src data: blob:',
      "connect-src 'none'",
      'worker-src blob: data:',
      'child-src blob: data:',
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ');
    const policy = parsed.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = vaultCsp;
    const noDnsPrefetch = parsed.createElement('meta');
    noDnsPrefetch.httpEquiv = 'x-dns-prefetch-control';
    noDnsPrefetch.content = 'off';
    const boundary = parsed.createElement('script');
    const serializedAssets = JSON.stringify(
      Object.fromEntries(
        runtimeAssets.map((asset) => [
          asset.url,
          {
            body: asset.base64,
            contentType: asset.contentType,
            sizeBytes: asset.sizeBytes,
            ...(typeof asset.text === 'string'
              ? { runtimeUrl: stylesheetDataUrl(asset, assets) }
              : {}),
          },
        ]),
      ),
    ).replaceAll('<', '\\u003c');
    boundary.textContent = `(() => {
      'use strict';
      const ENTRY_URL = ${JSON.stringify(entryUrl)};
      const ASSETS = ${serializedAssets};
      const normalize = (raw) => {
        try {
          const url = new URL(typeof raw === 'string' ? raw : raw?.url, ENTRY_URL);
          url.search = '';
          url.hash = '';
          return url.toString();
        } catch {
          return '';
        }
      };
      const decode = (value) => {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        return bytes;
      };
      const dataUrl = (raw) => {
        const asset = ASSETS[normalize(raw)];
        return asset ? asset.runtimeUrl || ('data:' + asset.contentType + ';base64,' + asset.body) : String(raw);
      };
      const virtualFetch = async (input, init = {}) => {
        const asset = ASSETS[normalize(input)];
        if (!asset) throw new TypeError('Offline package request blocked');
        const method = String(init.method || input?.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') throw new TypeError('Offline package request blocked');
        const headers = new Headers({
          'accept-ranges': 'bytes',
          'content-length': String(asset.sizeBytes),
          'content-type': asset.contentType,
        });
        if (method === 'HEAD') return new Response(null, { status: 200, headers });
        const bytes = decode(asset.body);
        const requestHeaders = new Headers(init.headers || input?.headers || undefined);
        const range = /^bytes=(\\d*)-(\\d*)$/u.exec(requestHeaders.get('range') || '');
        if (!range) return new Response(bytes, { status: 200, headers });
        let start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
        let end = range[2] && range[1] ? Number(range[2]) : bytes.length - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= bytes.length) {
          return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + bytes.length } });
        }
        end = Math.min(end, bytes.length - 1);
        headers.set('content-range', 'bytes ' + start + '-' + end + '/' + bytes.length);
        headers.set('content-length', String(end - start + 1));
        return new Response(bytes.slice(start, end + 1), { status: 206, headers });
      };
      class VirtualXMLHttpRequest extends EventTarget {
        readyState = 0;
        response = null;
        responseText = '';
        responseType = '';
        responseURL = '';
        status = 0;
        statusText = '';
        timeout = 0;
        upload = new EventTarget();
        withCredentials = false;
        #headers = new Headers();
        #method = 'GET';
        #url = '';
        #responseHeaders = new Headers();
        open(method, url, async = true) {
          if (async === false) throw new DOMException('Synchronous requests are unavailable', 'InvalidAccessError');
          this.#method = String(method || 'GET');
          this.#url = String(url);
          this.readyState = 1;
          this.dispatchEvent(new Event('readystatechange'));
        }
        setRequestHeader(name, value) { this.#headers.append(name, value); }
        getResponseHeader(name) { return this.#responseHeaders.get(name); }
        getAllResponseHeaders() { return [...this.#responseHeaders].map(([key, value]) => key + ': ' + value).join('\\r\\n'); }
        overrideMimeType() {}
        abort() { this.dispatchEvent(new Event('abort')); this.dispatchEvent(new Event('loadend')); }
        async send() {
          try {
            const response = await virtualFetch(this.#url, { method: this.#method, headers: this.#headers });
            const body = await response.arrayBuffer();
            this.status = response.status;
            this.statusText = response.statusText;
            this.responseURL = normalize(this.#url);
            this.#responseHeaders = response.headers;
            this.readyState = 4;
            if (this.responseType === 'arraybuffer') this.response = body;
            else if (this.responseType === 'blob') this.response = new Blob([body], { type: response.headers.get('content-type') || '' });
            else {
              this.responseText = new TextDecoder().decode(body);
              this.response = this.responseType === 'json' ? JSON.parse(this.responseText) : this.responseText;
            }
            this.dispatchEvent(new Event('readystatechange'));
            this.dispatchEvent(new ProgressEvent('progress', { loaded: body.byteLength, total: body.byteLength, lengthComputable: true }));
            this.dispatchEvent(new Event('load'));
            this.dispatchEvent(new Event('loadend'));
          } catch (error) {
            this.readyState = 4;
            this.dispatchEvent(new Event('readystatechange'));
            this.dispatchEvent(new Event('error'));
            this.dispatchEvent(new Event('loadend'));
          }
        }
      }
      for (const name of ['load', 'error', 'abort', 'loadend', 'progress', 'readystatechange']) {
        Object.defineProperty(VirtualXMLHttpRequest.prototype, 'on' + name, {
          configurable: true,
          get() { return this['_on' + name] || null; },
          set(listener) {
            const previous = this['_on' + name];
            if (previous) this.removeEventListener(name, previous);
            this['_on' + name] = typeof listener === 'function' ? listener : null;
            if (this['_on' + name]) this.addEventListener(name, this['_on' + name]);
          },
        });
      }
      globalThis.fetch = virtualFetch;
      globalThis.XMLHttpRequest = VirtualXMLHttpRequest;
      const nativeSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function(name, value) {
        const lower = String(name).toLowerCase();
        const mapped = ['src', 'href', 'poster'].includes(lower) ? dataUrl(value) : value;
        return nativeSetAttribute.call(this, name, mapped);
      };
      for (const [constructor, property] of [
        [globalThis.HTMLImageElement, 'src'],
        [globalThis.HTMLScriptElement, 'src'],
        [globalThis.HTMLAudioElement, 'src'],
        [globalThis.HTMLVideoElement, 'src'],
        [globalThis.HTMLSourceElement, 'src'],
        [globalThis.HTMLLinkElement, 'href'],
      ]) {
        const descriptor = constructor && Object.getOwnPropertyDescriptor(constructor.prototype, property);
        if (!descriptor?.set || !descriptor?.get) continue;
        Object.defineProperty(constructor.prototype, property, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          get: descriptor.get,
          set(value) { descriptor.set.call(this, dataUrl(value)); },
        });
      }
      const NativeWorker = globalThis.Worker;
      if (NativeWorker) {
        globalThis.Worker = class VaultWorker extends NativeWorker {
          constructor(url, options) { super(dataUrl(url), options); }
        };
      }
      const hide = (name) => {
        try {
          Object.defineProperty(globalThis, name, {
            value: undefined,
            configurable: false,
            enumerable: false,
            writable: false,
          });
        } catch {}
      };
      hide('RTCPeerConnection');
      hide('webkitRTCPeerConnection');
      hide('WebSocket');
      try { navigator.sendBeacon = () => false; } catch {}
      const navigationApi = globalThis.navigation;
      if (navigationApi?.addEventListener) {
        navigationApi.addEventListener('navigate', (event) => {
          if (event.cancelable) event.preventDefault();
        });
      }
      const channel = new MessageChannel();
      const privatePort = channel.port1;
      let trustedLoad = false;
      EventTarget.prototype.addEventListener.call(window, 'load', (event) => {
        if (event.isTrusted) trustedLoad = true;
      }, { capture: true, once: true });
      privatePort.onmessage = (event) => {
        if (!trustedLoad || event.data?.type !== 'CHALLENGE') return;
        privatePort.postMessage({ type: 'READY' });
        privatePort.close();
      };
      privatePort.start();
      window.parent.postMessage({ channel: '${VAULT_DOCUMENT_CHANNEL}' }, '*', [channel.port2]);
    })();`;
    parsed.head.prepend(boundary);
    parsed.head.prepend(noDnsPrefetch);
    parsed.head.prepend(policy);
    return `<!doctype html>\n${parsed.documentElement.outerHTML}`;
  }

  async function loadVaultRuntimeAssets(complete, packageCache, entryUrl) {
    if (
      !Array.isArray(complete.runtimeFiles) ||
      complete.runtimeFiles.length !== complete.fileCount
    )
      throw new Error('Vault runtime inventory is incomplete');
    const entry = new URL(entryUrl);
    const versionSegment = `/${complete.version}/`;
    const versionOffset = entry.pathname.indexOf(versionSegment, '/game-packages/'.length);
    if (!entry.pathname.startsWith('/game-packages/') || versionOffset < 0)
      throw new Error('Vault runtime entry is outside its package');
    const entryRoot = `${entry.origin}${entry.pathname.slice(
      0,
      versionOffset + versionSegment.length,
    )}`;
    let totalSizeBytes = 0;
    const runtimeAssets = [];
    const paths = new Set();
    const urls = new Set();
    const completedUrls = new Set(
      Array.isArray(complete.completedUrls)
        ? complete.completedUrls.map((url) => packageAssetUrl(url, entryUrl))
        : [],
    );
    for (const file of complete.runtimeFiles) {
      const url = packageAssetUrl(file?.url, entryUrl);
      if (
        !url ||
        !url.startsWith(entryRoot) ||
        typeof file.path !== 'string' ||
        !file.path ||
        file.path.startsWith('/') ||
        file.path.includes('\\') ||
        file.path.split('/').some((segment) => !segment || segment === '.' || segment === '..') ||
        packageAssetUrl(file.path, entryRoot) !== url ||
        paths.has(file.path) ||
        urls.has(url) ||
        !completedUrls.has(url) ||
        !SHA256_HEX.test(String(file.sha256 || '')) ||
        !Number.isSafeInteger(file.sizeBytes) ||
        file.sizeBytes < 0 ||
        typeof file.contentType !== 'string' ||
        file.contentType.length < 1 ||
        file.contentType.length > 200 ||
        typeof file.required !== 'boolean'
      )
        throw new Error('Vault runtime inventory is invalid');
      paths.add(file.path);
      urls.add(url);
      const cached = await packageCache.match(url);
      if (!cached) throw new Error('Vault runtime object is missing');
      const body = await cached.arrayBuffer();
      if (
        body.byteLength !== file.sizeBytes ||
        cached.headers.get('x-hub-sha256') !== file.sha256 ||
        (await sha256(body)) !== file.sha256
      )
        throw new Error('Vault runtime object did not match its verified release');
      totalSizeBytes += body.byteLength;
      if (!Number.isSafeInteger(totalSizeBytes)) throw new Error('Vault runtime is too large');
      runtimeAssets.push({
        url,
        path: file.path,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        base64: base64(body),
        ...(/^text\/css(?:\s*;|$)/iu.test(file.contentType)
          ? { text: new TextDecoder('utf-8', { fatal: true }).decode(body) }
          : {}),
      });
    }
    if (totalSizeBytes !== complete.totalSizeBytes)
      throw new Error('Vault runtime inventory size did not match');
    if (!runtimeAssets.some((asset) => asset.url === packageAssetUrl(entryUrl, entryUrl)))
      throw new Error('Vault runtime entry is absent');
    return runtimeAssets;
  }

  async function start({ ownerHandle, gameId, version, expiresAt, source }) {
    if (
      typeof ownerHandle !== 'string' ||
      !/^owner_[A-Za-z0-9_-]{20,120}$/u.test(ownerHandle) ||
      typeof gameId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,160}$/u.test(gameId) ||
      typeof version !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(version) ||
      typeof expiresAt !== 'string' ||
      new Date(expiresAt).getTime() <= Date.now()
    ) {
      fail('Reconnect to the Hub', 'Offline access on this laptop needs to be renewed.');
      return;
    }
    const [complete, active] = await Promise.all([
      record(PROGRESS_STORE, `${gameId}:${version}`),
      record(ACTIVE_STORE, `${ownerHandle}:${gameId}`),
    ]);
    if (complete?.version !== version || complete?.complete !== true) {
      fail('Offline copy unavailable', 'Return to Settings to repair this game’s offline copy.');
      return;
    }
    if (active?.version !== version) {
      fail('Offline copy unavailable', 'Return to the Hub and open the current offline version.');
      return;
    }
    const entryUrl = complete.entryUrl;
    if (!entryUrl) {
      fail('Offline copy needs repair', 'Reconnect, then repair this game from Settings.');
      return;
    }
    const entry = new URL(entryUrl, location.origin);
    if (entry.origin !== location.origin || !entry.pathname.startsWith('/game-packages/')) {
      fail('Offline copy unavailable', 'Reconnect and repair this game from Settings.');
      return;
    }
    const packageCache = await caches.open(complete.cacheName);
    const sourceType = active.sourceType ?? complete.sourceType ?? 'curated';
    const authorizedSource =
      source === 'vault' ? 'vault' : source === 'curated' || !source ? 'curated' : null;
    if (
      !authorizedSource ||
      !['curated', 'vault'].includes(sourceType) ||
      sourceType !== authorizedSource ||
      sourceType !== shellRuntime ||
      (active.sourceType && complete.sourceType && active.sourceType !== complete.sourceType)
    ) {
      fail('Offline copy unavailable', 'Reconnect and repair this game from Settings.');
      return;
    }
    const vaultRuntime = sourceType === 'vault';
    if (
      vaultRuntime &&
      (active.runtimeBoundary !== VAULT_RUNTIME_BOUNDARY ||
        complete.runtimeBoundary !== VAULT_RUNTIME_BOUNDARY ||
        !Number.isSafeInteger(complete.fileCount) ||
        complete.fileCount < 1 ||
        !Array.isArray(complete.runtimeFiles) ||
        complete.runtimeFiles.length !== complete.fileCount ||
        !Number.isSafeInteger(complete.totalSizeBytes) ||
        complete.totalSizeBytes < complete.entrySizeBytes ||
        !SHA256_HEX.test(String(complete.entrySha256 || '')) ||
        !Number.isSafeInteger(complete.entrySizeBytes) ||
        complete.entrySizeBytes <= 0 ||
        !htmlContentType(complete.entryContentType))
    ) {
      fail('Offline copy needs repair', 'Reconnect, then repair this game from Settings.');
      return;
    }
    if (
      !vaultRuntime &&
      active.runtimeBoundary &&
      active.runtimeBoundary !== CURATED_RUNTIME_BOUNDARY
    ) {
      fail('Offline copy unavailable', 'Reconnect and repair this game from Settings.');
      return;
    }
    const cachedEntry = await packageCache.match(
      entry.toString(),
      vaultRuntime ? undefined : { ignoreSearch: true },
    );
    if (!cachedEntry) {
      fail('Offline copy needs repair', 'Reconnect, then repair this game from Settings.');
      return;
    }
    let vaultSource = '';
    let vaultAssets = [];
    if (vaultRuntime) {
      const body = await cachedEntry.arrayBuffer();
      if (
        body.byteLength !== complete.entrySizeBytes ||
        cachedEntry.headers.get('x-hub-sha256') !== complete.entrySha256 ||
        (await sha256(body)) !== complete.entrySha256
      ) {
        fail('Offline copy needs repair', 'Reconnect, then repair this game from Settings.');
        return;
      }
      try {
        vaultSource = new TextDecoder('utf-8', { fatal: true }).decode(body);
        vaultAssets = await loadVaultRuntimeAssets(complete, packageCache, entry);
      } catch {
        fail('Offline copy needs repair', 'Reconnect, then repair this game from Settings.');
        return;
      }
    }
    const frame = document.createElement('iframe');
    gameFrame = frame;
    frame.title = 'Offline game';
    frame.referrerPolicy = 'no-referrer';
    frame.setAttribute(
      'sandbox',
      vaultRuntime
        ? 'allow-pointer-lock allow-scripts'
        : 'allow-forms allow-modals allow-pointer-lock allow-scripts allow-same-origin',
    );
    if (vaultRuntime) {
      frame.setAttribute('credentialless', '');
      frame.dataset.runtimeBoundary = VAULT_RUNTIME_BOUNDARY;
    }
    frame.allow =
      "autoplay 'src'; fullscreen 'src'; gamepad 'src'; microphone 'none'; camera 'none'; geolocation 'none'";
    let loaded = false;
    let vaultDocumentPortReady = false;
    let vaultFrameLoaded = false;
    let vaultChallengeSent = false;
    const ready = () => {
      if (vaultRuntime) {
        if (vaultDocumentTimer) clearTimeout(vaultDocumentTimer);
        vaultDocumentPort?.close();
        vaultDocumentPort = null;
        if (vaultDocumentListener) removeEventListener('message', vaultDocumentListener);
        vaultDocumentListener = null;
      }
      document.body.dataset.offlinePlayerState = 'ready';
      notify('READY');
    };
    const challengeVaultDocument = () => {
      if (
        !vaultRuntime ||
        !vaultDocumentPortReady ||
        !vaultFrameLoaded ||
        vaultChallengeSent ||
        !vaultDocumentPort
      )
        return;
      vaultChallengeSent = true;
      window.setTimeout(() => {
        if (!vaultDocumentPort || gameFrame !== frame) return;
        vaultDocumentPort.postMessage({ type: 'CHALLENGE' });
      }, VAULT_DOCUMENT_SETTLE_TIME);
    };
    if (vaultRuntime) {
      vaultDocumentListener = (event) => {
        if (
          event.source !== frame.contentWindow ||
          event.origin !== 'null' ||
          event.data?.channel !== VAULT_DOCUMENT_CHANNEL ||
          event.ports.length !== 1 ||
          vaultDocumentPort
        )
          return;
        vaultDocumentPort = event.ports[0];
        vaultDocumentPort.onmessage = (portEvent) => {
          if (
            portEvent.data?.type !== 'READY' ||
            !vaultFrameLoaded ||
            gameFrame !== frame ||
            document.body.dataset.offlinePlayerState === 'error'
          )
            return;
          ready();
        };
        vaultDocumentPort.start();
        vaultDocumentPortReady = true;
        challengeVaultDocument();
      };
      addEventListener('message', vaultDocumentListener);
      vaultDocumentTimer = window.setTimeout(
        () => fail('Offline game stopped', 'Return to the Hub and open this game again.'),
        VAULT_DOCUMENT_READY_TIMEOUT,
      );
    }
    frame.addEventListener('load', () => {
      if (loaded && vaultRuntime) {
        fail('Offline game stopped', 'Return to the Hub and open this game again.');
        return;
      }
      loaded = true;
      if (vaultRuntime) {
        vaultFrameLoaded = true;
        challengeVaultDocument();
      } else ready();
    });
    if (vaultRuntime) frame.srcdoc = isolatedVaultDocument(vaultSource, entry, vaultAssets);
    else frame.src = entry.toString();
    document.body.append(frame);
    const checkAccess = async () => {
      const remaining = new Date(expiresAt).getTime() - Date.now();
      if (remaining <= 0) {
        fail('Reconnect to the Hub', 'Offline access on this laptop needs to be renewed.');
        return;
      }
      const current = await record(ACTIVE_STORE, `${ownerHandle}:${gameId}`);
      if (current?.version !== version) {
        fail('Offline access ended', 'Return to the Hub to open this game again.');
        return;
      }
      expiryTimer = window.setTimeout(
        () =>
          void checkAccess().catch(() =>
            fail('Offline player unavailable', 'Reconnect and repair this offline copy.'),
          ),
        Math.min(remaining + 25, ACTIVE_CHECK_INTERVAL),
      );
    };
    void checkAccess().catch(() =>
      fail('Offline player unavailable', 'Reconnect and repair this offline copy.'),
    );
  }

  addEventListener('message', (event) => {
    if (
      authorized ||
      event.origin !== parentOrigin ||
      event.source !== parent ||
      event.data?.channel !== CHANNEL ||
      event.data?.type !== 'AUTHORIZE' ||
      event.data?.nonce !== nonce
    )
      return;
    authorized = true;
    clearTimeout(handshakeTimer);
    void start(event.data).catch(() =>
      fail('Offline player unavailable', 'Reconnect and repair this offline copy.'),
    );
  });

  close.addEventListener('click', () => window.close());
  const workerReady = navigator.serviceWorker?.controller
    ? navigator.serviceWorker.ready
    : navigator.serviceWorker
        ?.register('/offline-package-sw.js', { scope: '/' })
        .then(() => navigator.serviceWorker.ready);
  if (!workerReady)
    fail('Offline player unavailable', 'This browser cannot keep games available offline.');
  else
    void workerReady
      .then(() => {
        notify('HELLO');
        handshakeTimer = window.setTimeout(
          () => fail('Open this game from the Hub', 'The Hub did not authorize this offline copy.'),
          10_000,
        );
      })
      .catch(() => fail('Offline player unavailable', 'Reconnect and repair this offline copy.'));
})();

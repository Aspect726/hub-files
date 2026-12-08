(() => {
  'use strict';

  const ISSUER = 'midnight-prism-hub';
  const AUDIENCE = 'midnight-prism-offline';
  const MAX_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

  function bytes(value) {
    const normalized = String(value).replaceAll('-', '+').replaceAll('_', '/');
    const padded = `${normalized}${'='.repeat((4 - (normalized.length % 4)) % 4)}`;
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }

  function objectPart(value) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes(value)));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function metadata(token) {
    const [encodedHeader, encodedClaims, encodedSignature, extra] = String(token || '').split('.');
    if (!encodedHeader || !encodedClaims || !encodedSignature || extra) return null;
    return {
      encodedHeader,
      encodedClaims,
      encodedSignature,
      header: objectPart(encodedHeader),
      claims: objectPart(encodedClaims),
    };
  }

  async function verify(permission, expectedViewerId, now = Date.now(), trustedKey = null) {
    try {
      if (!permission || permission.algorithm !== 'ES256') return false;
      const decoded = metadata(permission.token);
      if (!decoded) return false;
      const { encodedHeader, encodedClaims, encodedSignature, header, claims } = decoded;
      if (
        header?.alg !== 'ES256' ||
        header.typ !== 'JWT' ||
        typeof header.kid !== 'string' ||
        claims?.v !== 1 ||
        claims.iss !== ISSUER ||
        claims.aud !== AUDIENCE ||
        claims.sub !== expectedViewerId ||
        claims.sub !== permission.viewerId ||
        claims.deviceId !== permission.deviceId ||
        typeof claims.iat !== 'number' ||
        typeof claims.exp !== 'number' ||
        claims.exp !== Math.floor(new Date(permission.expiresAt).getTime() / 1000) ||
        claims.iat !== Math.floor(new Date(permission.issuedAt).getTime() / 1000) ||
        claims.exp <= Math.floor(now / 1000) ||
        claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
        claims.iat > Math.floor(now / 1000) + 60
      )
        return false;
      if (
        trustedKey &&
        (trustedKey.kid !== header.kid || trustedKey.publicKeySpki !== permission.publicKeySpki)
      )
        return false;
      const key = await crypto.subtle.importKey(
        'spki',
        bytes(trustedKey?.publicKeySpki || permission.publicKeySpki),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      return crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        bytes(encodedSignature),
        new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`),
      );
    } catch {
      return false;
    }
  }

  Object.defineProperty(globalThis, 'MidnightPrismOfflinePermission', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: Object.freeze({ metadata, verify }),
  });
})();

'use strict';

const ALLOWED_GATEWAY_HOSTS = new Set([
  'chatp2p.awdsgaga.com',
  'rtc.live.cloudflare.com',
]);

const PRIVATE_IP_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\./,
  /^::1$/,
  /^fc/i,
  /^fd/i,
  /^fe80:/i,
];

function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  return PRIVATE_IP_PATTERNS.some((re) => re.test(host));
}

function validateUpstreamUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Only HTTPS upstream URLs are allowed' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isBlockedHost(host)) {
    return { valid: false, reason: 'Blocked private or local host' };
  }

  const isAllowed =
    ALLOWED_GATEWAY_HOSTS.has(host) ||
    host.endsWith('.awdsgaga.com');

  if (!isAllowed) {
    return { valid: false, reason: `Host "${host}" is not in the TURN gateway allowlist` };
  }

  return { valid: true, url: parsed.toString(), host };
}

function clampTtl(value, fallback = 43200) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(86400, Math.max(60, Math.round(num)));
}

function isValidIceUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^(turns?|stuns?):[^\s]+$/i.test(trimmed);
}

function normalizeIceServersResponse(payload) {
  if (!payload || typeof payload !== 'object') {
    return { iceServers: [], flatEntries: [] };
  }

  let rawList = [];
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (Array.isArray(payload.iceServers)) {
    rawList = payload.iceServers;
  } else if (payload.iceServers && typeof payload.iceServers === 'object') {
    rawList = [payload.iceServers];
  } else if (Array.isArray(payload.result?.iceServers)) {
    rawList = payload.result.iceServers;
  } else if (payload.result?.iceServers && typeof payload.result.iceServers === 'object') {
    rawList = [payload.result.iceServers];
  }

  const iceServers = [];
  const flatEntries = [];

  for (const item of rawList.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const rawUrls = Array.isArray(item.urls)
      ? item.urls
      : typeof item.urls === 'string'
        ? [item.urls]
        : typeof item.url === 'string'
          ? [item.url]
          : [];

    const validUrls = rawUrls
      .map((u) => (typeof u === 'string' ? u.trim() : ''))
      .filter(isValidIceUrl);

    if (validUrls.length === 0) continue;

    const entry = { urls: validUrls.length === 1 ? validUrls[0] : validUrls };
    if (typeof item.username === 'string' && item.username.trim()) {
      entry.username = item.username.trim();
    }
    if (typeof item.credential === 'string' && item.credential.trim()) {
      entry.credential = item.credential.trim();
    }
    iceServers.push(entry);

    for (const u of validUrls) {
      const lower = u.toLowerCase();
      const isTurn = lower.startsWith('turn:') || lower.startsWith('turns:');
      const proto = lower.startsWith('turns:')
        ? 'TLS'
        : lower.includes('transport=tcp')
          ? 'TCP'
          : isTurn
            ? 'UDP'
            : 'STUN';
      const portMatch = u.match(/:(\d+)(?:\?|$)/);
      const portSuffix = portMatch ? `:${portMatch[1]}` : '';
      const label = `Cloudflare ${isTurn ? 'TURN' : 'STUN'} ${proto}${portSuffix}`;

      const flat = {
        group: 'cloudflare',
        label,
        urls: u,
      };
      if (entry.username) flat.username = entry.username;
      if (entry.credential) flat.credential = entry.credential;
      flatEntries.push(flat);
    }
  }

  return { iceServers, flatEntries };
}

function isCacheValid(cacheEntry, nowMs = Date.now()) {
  if (!cacheEntry || !Array.isArray(cacheEntry.iceServers) || cacheEntry.iceServers.length === 0) {
    return false;
  }
  return typeof cacheEntry.expiresAt === 'number' && nowMs < cacheEntry.expiresAt;
}

module.exports = {
  validateUpstreamUrl,
  clampTtl,
  isValidIceUrl,
  normalizeIceServersResponse,
  isCacheValid,
};

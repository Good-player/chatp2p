const express = require('express');
const path = require('path');
const {
  validateUpstreamUrl,
  clampTtl,
  normalizeIceServersResponse,
  isCacheValid,
} = require('./js/turn-provider');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DEFAULT_TURN_GATEWAY_URL = 'https://chatp2p.awdsgaga.com/api/turn';

app.use(express.json({ limit: '16kb' }));

// Simple in-memory rate limit for /api/turn (30 requests / minute per IP)
const turnRateMap = new Map();
function checkTurnRateLimit(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const entry = turnRateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    turnRateMap.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= 30;
}

// Short-lived in-memory cache of Cloudflare TURN credentials
let cachedTurn = null;

async function fetchJsonWithTimeout(url, options, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json, rawSnippet: text.slice(0, 180) };
  } finally {
    clearTimeout(timer);
  }
}

async function requestCloudflareTurnViaGateway(ttl) {
  const rawGateway = process.env.TURN_GATEWAY_URL || DEFAULT_TURN_GATEWAY_URL;
  const check = validateUpstreamUrl(rawGateway);
  if (!check.valid) {
    return { ok: false, provider: rawGateway, error: check.reason };
  }

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'DIRECT-P2P-Backend/2.0',
  };
  if (process.env.TURN_GATEWAY_TOKEN) {
    headers['Authorization'] = `Bearer ${process.env.TURN_GATEWAY_TOKEN}`;
  }

  try {
    const res = await fetchJsonWithTimeout(
      check.url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ ttl, provider: 'cloudflare', app: 'direct-p2p' }),
      },
      5500
    );

    if (!res.ok) {
      return {
        ok: false,
        provider: check.host,
        error: `Gateway responded with HTTP ${res.status}`,
      };
    }

    const normalized = normalizeIceServersResponse(res.json);
    if (normalized.iceServers.length === 0) {
      return {
        ok: false,
        provider: check.host,
        error: 'Gateway returned no valid ICE servers',
      };
    }

    return {
      ok: true,
      provider: check.host,
      ttl,
      iceServers: normalized.iceServers,
      flatEntries: normalized.flatEntries,
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError'
      ? 'Gateway request timed out'
      : `Gateway unreachable (${check.host})`;
    return { ok: false, provider: check.host, error: msg };
  }
}

async function requestCloudflareTurnDirect(ttl) {
  const keyId = (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const apiToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  if (!keyId || !apiToken) {
    return { ok: false, provider: 'cloudflare', error: 'Direct Cloudflare TURN credentials not configured' };
  }

  const cfUrl = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  const check = validateUpstreamUrl(cfUrl);
  if (!check.valid) {
    return { ok: false, provider: 'cloudflare', error: check.reason };
  }

  try {
    const res = await fetchJsonWithTimeout(
      check.url,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl }),
      },
      5500
    );

    if (!res.ok) {
      return {
        ok: false,
        provider: 'cloudflare',
        error: `Cloudflare TURN API returned HTTP ${res.status}`,
      };
    }

    const normalized = normalizeIceServersResponse(res.json);
    if (normalized.iceServers.length === 0) {
      return {
        ok: false,
        provider: 'cloudflare',
        error: 'Cloudflare TURN API returned no valid ICE servers',
      };
    }

    return {
      ok: true,
      provider: 'cloudflare',
      ttl,
      iceServers: normalized.iceServers,
      flatEntries: normalized.flatEntries,
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError'
      ? 'Cloudflare TURN API timed out'
      : 'Cloudflare TURN API unreachable';
    return { ok: false, provider: 'cloudflare', error: msg };
  }
}

// Public non-secret status of TURN gateway configuration
app.get('/api/turn/status', (_req, res) => {
  const rawGateway = process.env.TURN_GATEWAY_URL || DEFAULT_TURN_GATEWAY_URL;
  const check = validateUpstreamUrl(rawGateway);
  const directConfigured = Boolean(
    (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim() &&
    (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim()
  );

  res.json({
    gatewayUrl: check.valid ? check.url : DEFAULT_TURN_GATEWAY_URL,
    gatewayHost: check.valid ? check.host : 'chatp2p.awdsgaga.com',
    directCloudflareConfigured: directConfigured,
    cached: isCacheValid(cachedTurn),
    cachedProvider: isCacheValid(cachedTurn) ? cachedTurn.provider : null,
  });
});

// Fetch short-lived Cloudflare TURN credentials through chatp2p.awdsgaga.com (with direct Cloudflare fallback if configured)
async function handleTurnRequest(req, res) {
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!checkTurnRateLimit(clientIp)) {
    return res.status(429).json({ ok: false, error: 'Too many TURN credential requests. Please wait a moment.' });
  }

  const forceRefresh = req.query.refresh === '1' || req.body?.refresh === true;
  const defaultTtl = clampTtl(process.env.CLOUDFLARE_TURN_TTL, 43200);
  const ttl = clampTtl(req.body?.ttl ?? req.query.ttl, defaultTtl);

  if (!forceRefresh && isCacheValid(cachedTurn)) {
    return res.json({
      ok: true,
      cached: true,
      provider: cachedTurn.provider,
      ttl: cachedTurn.ttl,
      fetchedAt: cachedTurn.fetchedAt,
      iceServers: cachedTurn.iceServers,
      flatEntries: cachedTurn.flatEntries,
    });
  }

  const attempts = [];
  const gatewayResult = await requestCloudflareTurnViaGateway(ttl);
  attempts.push({ provider: gatewayResult.provider, ok: gatewayResult.ok, error: gatewayResult.error || null });

  let finalResult = gatewayResult;
  if (!finalResult.ok) {
    const directConfigured = Boolean(
      (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim() &&
      (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim()
    );
    if (directConfigured) {
      const directResult = await requestCloudflareTurnDirect(ttl);
      attempts.push({ provider: directResult.provider, ok: directResult.ok, error: directResult.error || null });
      if (directResult.ok) {
        finalResult = directResult;
      }
    }
  }

  if (finalResult.ok) {
    const fetchedAt = new Date().toISOString();
    // Cache for up to 10 minutes or half the TTL (whichever is smaller)
    const cacheMs = Math.min(10 * 60_000, Math.max(30_000, Math.floor((finalResult.ttl * 1000) / 2)));
    cachedTurn = {
      provider: finalResult.provider,
      ttl: finalResult.ttl,
      fetchedAt,
      expiresAt: Date.now() + cacheMs,
      iceServers: finalResult.iceServers,
      flatEntries: finalResult.flatEntries,
    };

    return res.json({
      ok: true,
      cached: false,
      provider: finalResult.provider,
      ttl: finalResult.ttl,
      fetchedAt,
      iceServers: finalResult.iceServers,
      flatEntries: finalResult.flatEntries,
      attempts,
    });
  }

  return res.status(502).json({
    ok: false,
    provider: finalResult.provider,
    error: finalResult.error || 'Unable to fetch Cloudflare TURN credentials',
    iceServers: [],
    flatEntries: [],
    attempts,
  });
}

app.get('/api/turn', handleTurnRequest);
app.post('/api/turn', handleTurnRequest);

// Block sensitive config and server files from static serving
const blockedPaths = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/metadata.json',
  '/.env',
  '/.env.local',
  '/.env.example',
  '/js/turn-provider.js',
]);

app.use((req, res, next) => {
  const normalized = path.posix.normalize(req.path);
  if (
    blockedPaths.has(normalized) ||
    normalized.startsWith('/.env') ||
    normalized.startsWith('/node_modules') ||
    normalized.startsWith('/tests')
  ) {
    return res.status(403).end();
  }
  next();
});

// Serve static files from the project root
app.use(
  express.static(path.join(__dirname), {
    index: 'index.html',
  })
);

// SPA fallback for unmatched routes
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`DIRECT chat server running at http://${HOST}:${PORT}`);
});

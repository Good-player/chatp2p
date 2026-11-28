const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateUpstreamUrl,
  clampTtl,
  normalizeIceServersResponse,
  isCacheValid,
} = require('../js/turn-provider.js');

test('validateUpstreamUrl allows chatp2p.awdsgaga.com and rtc.live.cloudflare.com over HTTPS only', () => {
  const ok1 = validateUpstreamUrl('https://chatp2p.awdsgaga.com/api/turn');
  assert.equal(ok1.valid, true);
  assert.equal(ok1.host, 'chatp2p.awdsgaga.com');

  const ok2 = validateUpstreamUrl('https://rtc.live.cloudflare.com/v1/turn/keys/abc/credentials/generate-ice-servers');
  assert.equal(ok2.valid, true);

  assert.equal(validateUpstreamUrl('http://chatp2p.awdsgaga.com/api/turn').valid, false);
  assert.equal(validateUpstreamUrl('https://127.0.0.1/api/turn').valid, false);
  assert.equal(validateUpstreamUrl('https://169.254.169.254/latest/meta-data/').valid, false);
  assert.equal(validateUpstreamUrl('https://evil.example.com/turn').valid, false);
  assert.equal(validateUpstreamUrl('not-a-url').valid, false);
});

test('clampTtl enforces bounds and safe defaults', () => {
  assert.equal(clampTtl(undefined), 43200);
  assert.equal(clampTtl('bad'), 43200);
  assert.equal(clampTtl(10), 60);
  assert.equal(clampTtl(999999), 86400);
  assert.equal(clampTtl(3600), 3600);
});

test('normalizeIceServersResponse handles Cloudflare object and array formats and rejects unsafe URLs', () => {
  const cfPayload = {
    iceServers: {
      urls: [
        'stun:stun.cloudflare.com:3478',
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
        'javascript:alert(1)',
      ],
      username: 'cf-user-123',
      credential: 'cf-pass-456',
    },
  };

  const { iceServers, flatEntries } = normalizeIceServersResponse(cfPayload);
  assert.equal(iceServers.length, 1);
  assert.equal(iceServers[0].urls.length, 4);
  assert.equal(iceServers[0].username, 'cf-user-123');
  assert.equal(flatEntries.length, 4);
  assert.equal(flatEntries[0].group, 'cloudflare');
  assert.equal(flatEntries[0].label, 'Cloudflare STUN STUN:3478');
  assert.equal(flatEntries[1].label, 'Cloudflare TURN UDP:3478');
  assert.equal(flatEntries[2].label, 'Cloudflare TURN TCP:3478');
  assert.equal(flatEntries[3].label, 'Cloudflare TURN TLS:5349');
});

test('isCacheValid checks expiry and non-empty iceServers', () => {
  assert.equal(isCacheValid(null, 1000), false);
  assert.equal(isCacheValid({ iceServers: [], expiresAt: 5000 }, 1000), false);
  assert.equal(isCacheValid({ iceServers: [{ urls: 'stun:a:3478' }], expiresAt: 5000 }, 1000), true);
  assert.equal(isCacheValid({ iceServers: [{ urls: 'stun:a:3478' }], expiresAt: 5000 }, 5001), false);
});

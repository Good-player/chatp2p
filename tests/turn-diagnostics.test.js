const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseIceUrl,
  parseCandidate,
  classifyCandidateForServer,
  computePingStats,
  selectBestIceServers,
  classifyNatType,
  formatPingDetail,
} = require('../js/turn-diagnostics.js');

test('parseIceUrl parses TURN, TURNS, STUN and transports correctly', () => {
  assert.deepEqual(parseIceUrl('turn:openrelay.metered.ca:80?transport=tcp'), {
    url: 'turn:openrelay.metered.ca:80?transport=tcp',
    scheme: 'turn',
    isTurn: true,
    isStun: false,
    transport: 'TCP',
    host: 'openrelay.metered.ca',
    port: 80,
    valid: true,
  });

  const tls = parseIceUrl('turns:eu.relay.metered.ca:443?transport=tcp');
  assert.equal(tls.isTurn, true);
  assert.equal(tls.transport, 'TLS');
  assert.equal(tls.port, 443);
  assert.equal(tls.valid, true);

  const stun = parseIceUrl('stun:stun.l.google.com:19302');
  assert.equal(stun.isStun, true);
  assert.equal(stun.isTurn, false);
  assert.equal(stun.transport, 'UDP');
  assert.equal(stun.port, 19302);
  assert.equal(stun.valid, true);

  const invalid = parseIceUrl('https://example.com');
  assert.equal(invalid.valid, false);
});

test('classifyCandidateForServer distinguishes relay vs srflx-only for TURN servers', () => {
  const turnSrv = { urls: 'turn:free.expressturn.com:3478', username: 'u', credential: 'p' };
  const stunSrv = { urls: 'stun:stun.l.google.com:19302' };

  const relayLine = 'candidate:1 1 udp 16777215 198.51.100.2 50000 typ relay raddr 0.0.0.0 rport 0';
  const srflxLine = 'candidate:2 1 udp 1686052607 203.0.113.10 54321 typ srflx raddr 10.0.0.2 rport 54321';
  const hostLine = 'candidate:3 1 udp 2122260223 192.168.1.5 54321 typ host';

  assert.equal(classifyCandidateForServer(turnSrv, relayLine).accepted, true);
  assert.equal(classifyCandidateForServer(turnSrv, relayLine).quality, 'relay');

  // TURN server returning only srflx must NOT pass as a working TURN relay
  const srflxOnTurn = classifyCandidateForServer(turnSrv, srflxLine);
  assert.equal(srflxOnTurn.accepted, false);
  assert.equal(srflxOnTurn.quality, 'srflx-only');

  assert.equal(classifyCandidateForServer(turnSrv, hostLine).accepted, false);

  // STUN server accepts srflx and extracts public IP/port
  const srflxOnStun = classifyCandidateForServer(stunSrv, srflxLine);
  assert.equal(srflxOnStun.accepted, true);
  assert.equal(srflxOnStun.candidate.ip, '203.0.113.10');
  assert.equal(srflxOnStun.candidate.port, 54321);
});

test('computePingStats computes avg, min, max, jitter, and packet loss accurately', () => {
  const stats = computePingStats([
    { ok: true, ms: 80, candidateType: 'relay' },
    { ok: true, ms: 100, candidateType: 'relay' },
    { ok: true, ms: 90, candidateType: 'relay' },
  ]);
  assert.equal(stats.ok, true);
  assert.equal(stats.sent, 3);
  assert.equal(stats.received, 3);
  assert.equal(stats.minMs, 80);
  assert.equal(stats.maxMs, 100);
  assert.equal(stats.avgMs, 90);
  assert.equal(stats.jitterMs, 15); // (|100-80| + |90-100|) / 2 = 15
  assert.equal(stats.lossPct, 0);
  assert.equal(stats.mode, 'relay');
  assert.equal(stats.tier, 'good');

  const partial = computePingStats([
    { ok: true, ms: 120, candidateType: 'relay' },
    { ok: false, ms: Infinity, candidateType: 'none' },
    { ok: true, ms: 140, candidateType: 'relay' },
  ]);
  assert.equal(partial.ok, true);
  assert.equal(partial.lossPct, 33);
  assert.equal(partial.avgMs, 130);
  assert.equal(partial.tier, 'warn');

  const srflxOnly = computePingStats([
    { ok: false, ms: 65, candidateType: 'srflx' },
    { ok: false, ms: 75, candidateType: 'srflx' },
  ]);
  assert.equal(srflxOnly.ok, false);
  assert.equal(srflxOnly.mode, 'srflx-only');
  assert.equal(srflxOnly.avgMs, 70);
  assert.match(formatPingDetail(srflxOnly), /STUN only/);
});

test('selectBestIceServers picks lowest-loss fastest relay TURN and fastest STUN', () => {
  const results = [
    {
      srv: { group: 'main', label: 'SlowTURN', urls: 'turn:slow.example:3478', username: 'u', credential: 'p' },
      stats: computePingStats([{ ok: true, ms: 210, candidateType: 'relay' }]),
    },
    {
      srv: { group: 'other', label: 'FastTURN', urls: 'turn:fast.example:443?transport=tcp', username: 'u2', credential: 'p2' },
      stats: computePingStats([{ ok: true, ms: 58, candidateType: 'relay' }]),
    },
    {
      srv: { group: 'main', label: 'BrokenTURN', urls: 'turn:bad.example:80', username: 'u3', credential: 'p3' },
      stats: computePingStats([{ ok: false, ms: 40, candidateType: 'srflx' }]),
    },
    {
      srv: { group: 'stun', label: 'Google STUN', urls: 'stun:stun.l.google.com:19302' },
      stats: computePingStats([{ ok: true, ms: 34, candidateType: 'srflx' }]),
    },
  ];

  const picked = selectBestIceServers(results);
  assert.equal(picked.bestTurn.srv.label, 'FastTURN');
  assert.equal(picked.bestStun.srv.label, 'Google STUN');
  assert.equal(picked.relayOkCount, 2);
  assert.equal(picked.turnTotalCount, 3);
  assert.equal(picked.stunOkCount, 1);
  assert.equal(picked.iceList.length, 2);
  assert.equal(picked.iceList[1].urls, 'turn:fast.example:443?transport=tcp');
});

test('classifyNatType identifies Cone vs Symmetric vs Unknown NAT', () => {
  const cone = classifyNatType([
    { server: 's1', ip: '203.0.113.5', port: 44000 },
    { server: 's2', ip: '203.0.113.5', port: 44000 },
  ]);
  assert.equal(cone.severity, 'good');
  assert.match(cone.type, /Cone NAT/);

  const sym = classifyNatType([
    { server: 's1', ip: '203.0.113.5', port: 44000 },
    { server: 's2', ip: '203.0.113.5', port: 44001 },
  ]);
  assert.equal(sym.severity, 'warn');
  assert.match(sym.type, /Symmetric/);

  const none = classifyNatType([]);
  assert.equal(none.severity, 'warn');
  assert.match(none.type, /Unknown/);
});

test('parseCandidate handles object candidates cleanly', () => {
  const c = parseCandidate({ type: 'relay', address: '198.51.100.7', port: 3478, candidate: '' });
  assert.deepEqual(c, { type: 'relay', ip: '198.51.100.7', port: 3478 });
});

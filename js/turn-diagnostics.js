(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TurnDiagnostics = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function parseIceUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    const match = url.match(/^(turns?|stuns?):([^?]+)(?:\?(.*))?$/i);
    if (!match) {
      return {
        url,
        scheme: '',
        isTurn: false,
        isStun: false,
        transport: 'UNKNOWN',
        host: '',
        port: null,
        valid: false,
      };
    }

    const scheme = match[1].toLowerCase();
    const hostPort = match[2].trim();
    const query = (match[3] || '').toLowerCase();
    const isTurn = scheme === 'turn' || scheme === 'turns';
    const isStun = scheme === 'stun' || scheme === 'stuns';

    // Handle IPv6 [::1]:3478 or host:port
    let host = hostPort;
    let port = null;
    const ipv6Match = hostPort.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (ipv6Match) {
      host = ipv6Match[1];
      port = ipv6Match[2] ? Number(ipv6Match[2]) : null;
    } else {
      const colonIdx = hostPort.lastIndexOf(':');
      if (colonIdx > 0) {
        const maybePort = hostPort.slice(colonIdx + 1);
        if (/^\d+$/.test(maybePort)) {
          host = hostPort.slice(0, colonIdx);
          port = Number(maybePort);
        }
      }
    }

    let transport = 'UDP';
    if (scheme === 'turns' || scheme === 'stuns') {
      transport = 'TLS';
    } else if (query.includes('transport=tcp')) {
      transport = 'TCP';
    } else if (query.includes('transport=udp')) {
      transport = 'UDP';
    }

    const valid = host.length > 0 && !/\s/.test(host) && (port === null || (port >= 1 && port <= 65535));
    return {
      url,
      scheme,
      isTurn,
      isStun,
      transport,
      host,
      port,
      valid,
    };
  }

  function parseCandidate(candidateOrString) {
    if (!candidateOrString) {
      return { type: 'none', ip: '', port: null };
    }
    const line = typeof candidateOrString === 'string'
      ? candidateOrString
      : String(candidateOrString.candidate || '');
    const explicitType = typeof candidateOrString === 'object' && candidateOrString.type
      ? String(candidateOrString.type).toLowerCase()
      : '';

    const typMatch = line.match(/\btyp\s+(\w+)/i);
    const type = (explicitType || (typMatch ? typMatch[1].toLowerCase() : 'none'));

    // Standard SDP candidate format:
    // candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <type> ...
    let ip = typeof candidateOrString === 'object' && candidateOrString.address
      ? String(candidateOrString.address)
      : '';
    let port = typeof candidateOrString === 'object' && typeof candidateOrString.port === 'number'
      ? candidateOrString.port
      : null;

    if (!ip || port === null) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 8 && parts[6] === 'typ') {
        if (!ip) ip = parts[4];
        if (port === null && /^\d+$/.test(parts[5])) port = Number(parts[5]);
      }
    }

    return { type, ip, port };
  }

  function classifyCandidateForServer(srv, candidateOrString) {
    const parsedUrl = parseIceUrl(srv && srv.urls);
    const cand = parseCandidate(candidateOrString);

    if (parsedUrl.isTurn) {
      if (cand.type === 'relay') {
        return { accepted: true, quality: 'relay', candidate: cand };
      }
      if (cand.type === 'srflx') {
        return { accepted: false, quality: 'srflx-only', candidate: cand };
      }
      return { accepted: false, quality: cand.type, candidate: cand };
    }

    if (cand.type === 'srflx' || cand.type === 'relay') {
      return { accepted: true, quality: cand.type, candidate: cand };
    }
    return { accepted: false, quality: cand.type, candidate: cand };
  }

  function computePingStats(samples) {
    const list = Array.isArray(samples) ? samples : [];
    const sent = list.length;
    const okSamples = list.filter((s) => s && s.ok && Number.isFinite(s.ms));
    const received = okSamples.length;
    const relayCount = list.filter((s) => s && s.candidateType === 'relay').length;
    const srflxCount = list.filter((s) => s && s.candidateType === 'srflx').length;
    const lossPct = sent > 0 ? Math.round(((sent - received) / sent) * 100) : 100;

    if (received === 0) {
      const mode = srflxCount > 0 ? 'srflx-only' : 'fail';
      const srflxTimes = list
        .filter((s) => s && s.candidateType === 'srflx' && Number.isFinite(s.ms))
        .map((s) => Math.round(s.ms));
      const fallbackMs = srflxTimes.length > 0
        ? Math.round(srflxTimes.reduce((a, b) => a + b, 0) / srflxTimes.length)
        : Infinity;

      return {
        sent,
        received: 0,
        relayCount,
        srflxCount,
        lossPct,
        minMs: Infinity,
        maxMs: Infinity,
        avgMs: fallbackMs,
        jitterMs: 0,
        ok: false,
        mode,
        barWidth: mode === 'srflx-only' ? 35 : 100,
        tier: mode === 'srflx-only' ? 'warn' : 'fail',
      };
    }

    const times = okSamples.map((s) => Math.max(0, Math.round(s.ms)));
    const minMs = Math.min(...times);
    const maxMs = Math.max(...times);
    const avgMs = Math.round(times.reduce((a, b) => a + b, 0) / times.length);

    let jitterMs = 0;
    if (times.length >= 2) {
      let deltaSum = 0;
      for (let i = 1; i < times.length; i++) {
        deltaSum += Math.abs(times[i] - times[i - 1]);
      }
      jitterMs = Math.round(deltaSum / (times.length - 1));
    }

    const mode = relayCount > 0 ? 'relay' : srflxCount > 0 ? 'srflx' : 'ok';
    const barWidth = Math.min(100, Math.max(12, Math.round(100 - avgMs / 15)));
    const tier = avgMs < 250 && lossPct === 0
      ? 'good'
      : avgMs < 550 && lossPct <= 34
        ? 'warn'
        : 'slow';

    return {
      sent,
      received,
      relayCount,
      srflxCount,
      lossPct,
      minMs,
      maxMs,
      avgMs,
      jitterMs,
      ok: true,
      mode,
      barWidth,
      tier,
    };
  }

  function selectBestIceServers(results) {
    const list = Array.isArray(results) ? results : [];
    const turnItems = [];
    const stunItems = [];

    for (const item of list) {
      if (!item || !item.srv) continue;
      const parsed = parseIceUrl(item.srv.urls);
      if (parsed.isTurn) turnItems.push(item);
      else if (parsed.isStun) stunItems.push(item);
    }

    const sortByLatency = (a, b) => {
      const lossDiff = (a.stats?.lossPct ?? 100) - (b.stats?.lossPct ?? 100);
      if (lossDiff !== 0) return lossDiff;
      return (a.stats?.avgMs ?? Infinity) - (b.stats?.avgMs ?? Infinity);
    };

    const relayTurns = turnItems.filter((r) => r.stats && r.stats.ok && r.stats.mode === 'relay').sort(sortByLatency);
    const okTurns = turnItems.filter((r) => r.stats && r.stats.ok).sort(sortByLatency);
    const okStuns = stunItems.filter((r) => r.stats && r.stats.ok).sort(sortByLatency);

    const bestTurn = relayTurns[0] || okTurns[0] || null;
    const bestStun = okStuns.find((r) => r.srv.group === 'stun') || okStuns[0] || null;

    const iceList = [];
    if (bestStun) {
      iceList.push({ urls: bestStun.srv.urls });
    }
    if (bestTurn) {
      const entry = { urls: bestTurn.srv.urls };
      if (bestTurn.srv.username) entry.username = bestTurn.srv.username;
      if (bestTurn.srv.credential) entry.credential = bestTurn.srv.credential;
      iceList.push(entry);
    }

    return {
      bestTurn,
      bestStun,
      iceList,
      turnOkCount: okTurns.length,
      relayOkCount: relayTurns.length,
      turnTotalCount: turnItems.length,
      stunOkCount: okStuns.length,
      stunTotalCount: stunItems.length,
    };
  }

  function classifyNatType(mappings) {
    const valid = (Array.isArray(mappings) ? mappings : []).filter((m) => m && m.ip);
    if (valid.length === 0) {
      return {
        type: 'Unknown / Blocked',
        severity: 'warn',
        publicIp: '',
        detail: 'No STUN server returned a public mapped address.',
      };
    }

    const ips = Array.from(new Set(valid.map((m) => m.ip)));
    const ports = Array.from(new Set(valid.filter((m) => m.port != null).map((m) => m.port)));

    if (ips.length > 1) {
      return {
        type: 'Multi-IP / Symmetric NAT',
        severity: 'warn',
        publicIp: ips[0],
        detail: `Multiple external IPs detected (${ips.length}). TURN relay recommended.`,
      };
    }

    if (valid.length >= 2 && ports.length > 1) {
      return {
        type: 'Port-Shifting / Symmetric NAT',
        severity: 'warn',
        publicIp: ips[0],
        detail: `External port varies across probes (${ports.length} ports). TURN relay recommended.`,
      };
    }

    if (valid.length >= 2 && ports.length === 1) {
      return {
        type: 'Cone NAT (Direct P2P OK)',
        severity: 'good',
        publicIp: ips[0],
        detail: `Consistent mapping ${ips[0]}:${ports[0]} across ${valid.length} STUN probes.`,
      };
    }

    return {
      type: 'Public Mapping Detected',
      severity: 'good',
      publicIp: ips[0],
      detail: `External IP ${ips[0]} reachable via STUN.`,
    };
  }

  function formatPingDetail(stats) {
    if (!stats) return '';
    if (stats.mode === 'srflx-only') {
      const msText = Number.isFinite(stats.avgMs) ? ` (${stats.avgMs}ms)` : '';
      return `STUN only${msText} · no TURN relay`;
    }
    if (!stats.ok) {
      return stats.sent > 1 ? `0/${stats.sent} replies · 100% loss` : 'Unreachable / timeout';
    }
    if (stats.sent <= 1) {
      return `${stats.mode.toUpperCase()} · ${stats.avgMs}ms`;
    }
    return `min ${stats.minMs} · max ${stats.maxMs} · jit ${stats.jitterMs}ms · ${stats.lossPct}% loss`;
  }

  return {
    parseIceUrl,
    parseCandidate,
    classifyCandidateForServer,
    computePingStats,
    selectBestIceServers,
    classifyNatType,
    formatPingDetail,
  };
});

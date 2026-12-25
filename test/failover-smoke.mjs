import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import handler from '../api/music.js';

const fixedServerTime = '1780000000';
let mode = 'primary-ok';
let fakeNow = Date.now();
const realNow = Date.now;
Date.now = () => fakeNow;
const calls = [];
const timeCalls = [];
const md5Signature = (payload, signingHost) => {
  const encoded = encodeURIComponent(String(payload)).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const digest = createHash('md5').update(`${fixedServerTime.slice(0, 9)}|${signingHost}|20260925|${encoded}`).digest('hex');
  return digest.slice(-8).toUpperCase();
};
const ok = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const fail = status => new Response(`Upstream ${status}`, { status, headers: { 'content-type': 'text/plain' } });

try {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const host = url.host;
    if (url.pathname === '/time') {
      timeCalls.push({ host, origin: init.headers?.Origin || init.headers?.origin || '' });
      assert.ok(['music.gdstudio.xyz', 'music.gdstudio.org'].includes(host));
      return new Response(fixedServerTime, { status: 200, headers: { 'content-type': 'text/plain' } });
    }

    assert.equal(url.pathname, '/api.php', 'provider API calls should use /api.php');
    assert.ok(['music.gdstudio.xyz', 'music.gdstudio.org'].includes(host), 'do not use the retired music-api alias');
    const type = url.searchParams.get('types');
    const payload = type === 'search' ? url.searchParams.get('name') : url.searchParams.get('id');
    const signingHost = host;
    assert.equal(url.searchParams.get('s'), md5Signature(payload, signingHost), `signature must bind to ${signingHost}`);

    const origin = init.headers?.Origin || init.headers?.origin || '';
    assert.equal(origin, `https://${signingHost}`, `Origin must match signing host ${signingHost}`);
    calls.push({ host, url, origin, type, payload });

    if (mode === 'primary-ok' && host === 'music.gdstudio.xyz') {
      if (type === 'search') {
        const name = url.searchParams.get('name') || '';
        return ok([{ id: 'track-001', name, artist: ['Test Artist'], album: 'Test Album', source: 'netease' }]);
      }
      return ok({ url: 'https://media.example.test/audio.mp3', br: 320, size: 4200 });
    }
    if (mode === 'org-fallback' && host === 'music.gdstudio.xyz') return fail(403);
    if (mode === 'org-fallback' && host === 'music.gdstudio.org') {
      if (type === 'search') return ok([{ id: 'org-track', name: 'Fallback Song', artist: ['Test Artist'], source: 'netease' }]);
      return ok({ url: 'https://media.example.test/fallback.mp3', br: 320, size: 3500 });
    }
    if (mode === 'all-fail') return fail(host === 'music.gdstudio.xyz' ? 521 : 403);
    throw new Error(`Unexpected mocked request in mode=${mode}: ${url.href}`);
  };

  // 1) Health endpoint exposes the two currently supported official hosts.
  const healthResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=health'));
  const health = await healthResponse.json();
  assert.equal(health.version, '1.4.1');
  assert.equal(health.signature.enabled, true);
  assert.equal(health.signature.clientVersion, '2026.09.25');
  assert.equal(health.failoverUpstreams.length, 2);
  assert.equal(health.failoverUpstreams[0].api, 'https://music.gdstudio.xyz/api.php');
  assert.equal(health.failoverUpstreams[1].api, 'https://music.gdstudio.org/api.php');

  // 2) Primary signed search and signed playback URL resolution work.
  const diagnostic = await handler.fetch(new Request('https://proxy.example.test/api/music?action=diagnose', {
    headers: { 'x-forwarded-for': '192.0.2.101' },
  }));
  const diagnosticData = await diagnostic.json();
  assert.equal(diagnostic.status, 200);
  assert.equal(diagnosticData.ok, true);
  assert.equal(diagnosticData.searchFailedOver, false);
  assert.equal(diagnosticData.resultCount, 1);
  assert.equal(diagnosticData.playback.available, true);
  assert.ok(calls.some(x => x.host === 'music.gdstudio.xyz' && x.type === 'search'));
  assert.ok(calls.some(x => x.host === 'music.gdstudio.xyz' && x.type === 'url'));
  assert.ok(timeCalls.some(x => x.host === 'music.gdstudio.xyz' && x.origin === 'https://music.gdstudio.xyz'));

  // 3) If the primary host rejects the request, the official .org host is tried.
  mode = 'org-fallback';
  const fallbackResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=search&source=netease&name=fallback-probe&count=5&pages=1', {
    headers: { 'x-forwarded-for': '192.0.2.102' },
  }));
  const fallbackData = await fallbackResponse.json();
  assert.equal(fallbackResponse.status, 200);
  assert.equal(fallbackData.provider, 'GD Studio 官方备用线路');
  assert.equal(fallbackData.data[0].id, 'org-track');
  assert.ok(calls.some(x => x.host === 'music.gdstudio.org' && x.origin === 'https://music.gdstudio.org'));

  // 4) Warm search cache after cooldown expires, then serve only search metadata stale.
  fakeNow += 3 * 60 * 1000;
  mode = 'primary-ok';
  const cachedResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=search&source=netease&name=stale-probe&count=5&pages=1', {
    headers: { 'x-forwarded-for': '192.0.2.103' },
  }));
  assert.equal(cachedResponse.status, 200);
  const cachedData = await cachedResponse.json();
  assert.equal(cachedData.stale, false);
  fakeNow += 4 * 60 * 1000;
  mode = 'all-fail';
  const staleResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=search&source=netease&name=stale-probe&count=5&pages=1', {
    headers: { 'x-forwarded-for': '192.0.2.104' },
  }));
  const staleData = await staleResponse.json();
  assert.equal(staleResponse.status, 200);
  assert.equal(staleData.stale, true);
  assert.equal(staleData.data[0].name, 'stale-probe');

  // 5) Playback URLs are never served from stale cache during provider outage.
  const failedPlay = await handler.fetch(new Request('https://proxy.example.test/api/music?action=url&source=netease&id=some-track&br=320', {
    headers: { 'x-forwarded-for': '192.0.2.105' },
  }));
  assert.notEqual(failedPlay.status, 200);

  // 6) Rate limiting still rejects the 45th actual upstream request.
  fakeNow += 4 * 60 * 1000;
  mode = 'primary-ok';
  for (let i = 0; i < 44; i++) {
    const response = await handler.fetch(new Request(`https://proxy.example.test/api/music?action=search&source=netease&name=limit-${i}&count=1&pages=1`, {
      headers: { 'x-forwarded-for': '192.0.2.200' },
    }));
    assert.equal(response.status, 200);
  }
  const limited = await handler.fetch(new Request('https://proxy.example.test/api/music?action=search&source=netease&name=over-limit&count=1&pages=1', {
    headers: { 'x-forwarded-for': '192.0.2.200' },
  }));
  assert.equal(limited.status, 429);

  console.log('PASS: current official hosts/signatures; signed search and playback; .org failover; stale search-only fallback; fresh-only playback URLs; rate limiting.');
} finally {
  Date.now = realNow;
}

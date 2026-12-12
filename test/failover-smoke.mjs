import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import handler from '../api/music.js';

const fixedServerTime = '1780000000';
const apiRequests = [];
const timeRequests = [];
const signatureFor = (payload, host) => {
  const encoded = encodeURIComponent(String(payload)).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const md5 = createHash('md5').update(`${fixedServerTime.slice(0, 9)}|${host}|20260925|${encoded}`).digest('hex');
  return md5.slice(-8).toUpperCase();
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const host = url.host;

  if (url.pathname === '/time') {
    timeRequests.push({ host, origin: init.headers?.Origin || init.headers?.origin || '' });
    return new Response(fixedServerTime, { status: 200, headers: { 'content-type': 'text/plain' } });
  }

  apiRequests.push({ host, url, origin: init.headers?.Origin || init.headers?.origin || '' });
  const action = url.searchParams.get('types');
  const payload = action === 'search' ? url.searchParams.get('name') : url.searchParams.get('id');
  assert.equal(url.searchParams.get('s'), signatureFor(payload, host), `signature should match for ${host} ${action}`);

  if (host === 'music-api.gdstudio.xyz') {
    return new Response('Web server is down', { status: 521, headers: { 'content-type': 'text/plain' } });
  }
  if (host === 'music.gdstudio.org' && action === 'search') {
    return new Response(JSON.stringify([{ id: 'track-001', name: 'First Snow', artist: ['Test Artist'], source: 'netease' }]), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (host === 'music.gdstudio.org' && action === 'url') {
    return new Response(JSON.stringify({ url: 'https://media.example.test/audio.mp3', br: 320, size: 4200 }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (host === 'music-api.gdstudio.xyz' && action === 'search' && url.searchParams.get('name')?.startsWith('track-')) {
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  }
  throw new Error('Unexpected mocked request: ' + url.href);
};

// 521 on .xyz -> signed .org search -> signed .org play URL.
const diagnostic = await handler.fetch(new Request('https://proxy.example.test/api/music?action=diagnose', {
  headers: { 'x-forwarded-for': '192.0.2.123' },
}));
const diagnosticData = await diagnostic.json();
assert.equal(diagnostic.status, 200);
assert.equal(diagnosticData.ok, true);
assert.equal(diagnosticData.searchFailedOver, true);
assert.equal(diagnosticData.playback.available, true);
assert.equal(diagnosticData.playback.failedOver, true);
assert.equal(apiRequests.length, 4);
assert.equal(timeRequests.length, 4);
assert.deepEqual(apiRequests.map(item => item.host), [
  'music-api.gdstudio.xyz', 'music.gdstudio.org',
  'music-api.gdstudio.xyz', 'music.gdstudio.org',
]);
assert.equal(apiRequests[1].origin, 'https://music.gdstudio.org');
assert.equal(apiRequests[1].url.searchParams.get('s'), signatureFor('First Snow', 'music.gdstudio.org'));
assert.equal(apiRequests[3].url.searchParams.get('s'), signatureFor('track-001', 'music.gdstudio.org'));

const healthResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=health'));
const health = await healthResponse.json();
assert.equal(health.version, '1.3.1');
assert.equal(health.signature.enabled, true);
assert.equal(health.signature.clientVersion, '2026.09.25');
assert.equal(health.failoverUpstreams.length, 2);

// Request limiter counts each api.php call and still allows the documented 44-call local ceiling.
const limitedIp = '192.0.2.200';
for (let i = 0; i < 22; i++) {
  const response = await handler.fetch(new Request(`https://proxy.example.test/api/music?action=search&source=netease&name=track-${i}&count=1&pages=1`, {
    headers: { 'x-forwarded-for': limitedIp },
  }));
  assert.equal(response.status, 200);
}
const limited = await handler.fetch(new Request('https://proxy.example.test/api/music?action=search&source=netease&name=track-over-limit&count=1&pages=1', {
  headers: { 'x-forwarded-for': limitedIp },
}));
assert.equal(limited.status, 429);

console.log('PASS: signed .xyz/.org requests, host-specific signing, 521 failover, real playback URL validation, health metadata, and API-call rate limiting.');

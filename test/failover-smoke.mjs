import assert from 'node:assert/strict';
import handler from '../api/music.js';

const requests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  requests.push({ host: url.host, origin: init.headers?.Origin || init.headers?.origin || '' });
  if (url.host === 'music-api.gdstudio.xyz') {
    return new Response('Web server is down', { status: 521, headers: { 'content-type': 'text/plain' } });
  }
  if (url.host === 'music.gdstudio.org' && url.searchParams.get('types') === 'search') {
    return new Response(JSON.stringify([{ id: 'track-001', name: 'First Snow', artist: 'Test Artist', source: 'netease' }]), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.host === 'music.gdstudio.org' && url.searchParams.get('types') === 'url') {
    return new Response(JSON.stringify({ url: 'https://media.example.test/audio.mp3', br: 320 }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  throw new Error('Unexpected mocked request: ' + url.href);
};

const diagnostic = await handler.fetch(new Request('https://proxy.example.test/api/music?action=diagnose', {
  headers: { 'x-forwarded-for': '192.0.2.123' },
}));
const diagnosticData = await diagnostic.json();
assert.equal(diagnostic.status, 200);
assert.equal(diagnosticData.ok, true);
assert.equal(diagnosticData.searchFailedOver, true);
assert.equal(diagnosticData.playback.available, true);
assert.equal(diagnosticData.playback.failedOver, true);
assert.equal(requests.length, 4);

const healthResponse = await handler.fetch(new Request('https://proxy.example.test/api/music?action=health'));
const health = await healthResponse.json();
assert.equal(health.version, '1.3.0');
assert.equal(health.failoverUpstreams.length, 2);

// The proxy's IP limiter counts each actual upstream attempt, including failover.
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

console.log('PASS: 521 failover search + playback, health metadata, and actual-call rate limiting.');

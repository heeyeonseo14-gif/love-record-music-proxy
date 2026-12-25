import assert from 'node:assert/strict';
import { createAggregateHandler } from '../lib/aggregate-handler.js';

const calls = [];
class FakeMeting {
  constructor(provider) { this.provider = provider; }
  format(value) { assert.equal(value, true); return this; }
  async search(keyword, options) {
    calls.push(['search', this.provider, keyword, options]);
    const artist = ['Sleeping at Last'];
    return JSON.stringify([{ id: `${this.provider}-track`, url_id: `${this.provider}-play-id`, name: 'Turning Page', artist, album: 'Test Album' }]);
  }
  async url(id, bitrate) {
    calls.push(['url', this.provider, id, bitrate]);
    if (this.provider === 'netease') return JSON.stringify({ url: null });
    if (this.provider === 'tencent' && id === 'tencent-play-id') return JSON.stringify({ url: 'https://media.example.test/tencent/turning-page.mp3', br: bitrate });
    return JSON.stringify({ url: null });
  }
}
const handler = createAggregateHandler(FakeMeting);
const req = (path, method = 'GET') => new Request(`https://proxy.test${path}`, { method, headers: { 'x-forwarded-for': '203.0.113.7' } });

const search = await handler.fetch(req('/api/aggregate?action=search&source=all&name=Turning%20Page&count=10'));
const searchData = await search.json();
assert.equal(search.status, 200);
assert.equal(searchData.ok, true);
assert.equal(searchData.data.length, 5);
assert.deepEqual(searchData.providers, ['netease', 'tencent', 'kugou', 'kuwo', 'baidu']);
assert.equal(searchData.data[0].url_id, 'netease-play-id');

const play = await handler.fetch(req('/api/aggregate?action=url&source=netease&id=netease-play-id&title=Turning%20Page&artist=Sleeping%20at%20Last&br=320'));
const playData = await play.json();
assert.equal(play.status, 200);
assert.equal(playData.ok, true);
assert.equal(playData.fallback, true);
assert.equal(playData.provider, 'tencent');
assert.equal(playData.data.source, 'tencent');
assert.equal(playData.data.url, 'https://media.example.test/tencent/turning-page.mp3');
assert.ok(calls.some(x => x[0] === 'url' && x[1] === 'netease' && x[2] === 'netease-play-id'));
assert.ok(calls.some(x => x[0] === 'search' && x[1] === 'tencent'));
assert.ok(calls.some(x => x[0] === 'url' && x[1] === 'tencent' && x[2] === 'tencent-play-id'));

const missing = await handler.fetch(req('/api/aggregate?action=url&source=netease&id=bad-id'));
assert.equal(missing.status, 502);
assert.equal((await missing.json()).ok, false);

const invalid = await handler.fetch(req('/api/aggregate?action=search&source=unknown&name=x'));
assert.equal(invalid.status, 400);
const health = await handler.fetch(req('/api/aggregate?action=health'));
const healthData = await health.json();
assert.equal(healthData.version, '1.1.0');
assert.equal(healthData.playbackFallback, true);
assert.equal(healthData.providers.length, 5);
const options = await handler.fetch(req('/api/aggregate', 'OPTIONS'));
assert.equal(options.status, 204);
console.log('PASS: five-provider search, provider-specific playback IDs, exact-title/artist fallback, no-fallback error, validation, health and CORS.');

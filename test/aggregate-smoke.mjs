import assert from 'node:assert/strict';
import { createAggregateHandler } from '../lib/aggregate-handler.js';

const calls = [];
class FakeMeting {
  constructor(provider) { this.provider = provider; }
  format(value) { assert.equal(value, true); return this; }
  async search(keyword, options) {
    calls.push(['search', this.provider, keyword, options]);
    if (this.provider === 'baidu') throw new Error('mock provider offline');
    return JSON.stringify([{ id: `${this.provider}-id`, url_id: `${this.provider}-url-id`, name: `${keyword} ${this.provider}`, artist: ['Test Artist'], album: 'Test Album' }]);
  }
  async url(id, bitrate) {
    calls.push(['url', this.provider, id, bitrate]);
    return JSON.stringify({ url: `https://media.example.test/${this.provider}/${id}.mp3`, br: bitrate });
  }
}
const handler = createAggregateHandler(FakeMeting);
const search = await handler.fetch(new Request('https://proxy.test/api/aggregate?action=search&source=all&name=Turning%20Page&count=10'));
const searchData = await search.json();
assert.equal(search.status, 200);
assert.equal(searchData.ok, true);
assert.equal(searchData.data.length, 4);
assert.deepEqual(searchData.providers, ['netease', 'tencent', 'kugou', 'kuwo']);
assert.equal(searchData.warnings[0].provider, 'baidu');
assert.equal(searchData.data[0].url_id, 'netease-url-id');

const play = await handler.fetch(new Request('https://proxy.test/api/aggregate?action=url&source=kuwo&id=kuwo-url-id&br=320'));
const playData = await play.json();
assert.equal(play.status, 200);
assert.equal(playData.data.url, 'https://media.example.test/kuwo/kuwo-url-id.mp3');
assert.ok(calls.some(x => x[0] === 'url' && x[1] === 'kuwo' && x[2] === 'kuwo-url-id'));

const invalid = await handler.fetch(new Request('https://proxy.test/api/aggregate?action=search&source=unknown&name=x'));
assert.equal(invalid.status, 400);
const health = await handler.fetch(new Request('https://proxy.test/api/aggregate?action=health'));
assert.equal((await health.json()).providers.length, 5);
const options = await handler.fetch(new Request('https://proxy.test/api/aggregate', { method: 'OPTIONS' }));
assert.equal(options.status, 204);
console.log('PASS: independent multi-provider aggregation, partial failure, provider-specific playback IDs, validation, health and CORS.');

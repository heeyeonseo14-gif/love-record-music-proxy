import assert from 'node:assert/strict';
import { createAggregateHandler } from '../lib/aggregate-handler.js';

const calls = [];
class FakeMeting {
  constructor(provider) { this.provider = provider; this.header = {}; this.info = null; }
  format(value) { assert.equal(value, true); return this; }
  async search(keyword, options) {
    calls.push(['search', this.provider, keyword, options]);
    return JSON.stringify([{ id: `${this.provider}-hash`, url_id: this.provider === 'kugou' ? 'encoded-kugou-id' : `${this.provider}-play-id`, name: 'To Build A Home', artist: ['The Cinematic Orchestra'], album: 'Ma Fleur' }]);
  }
  async url(id, bitrate) {
    calls.push(['url', this.provider, id, bitrate]);
    if (this.provider === 'netease') return JSON.stringify({ url: null });
    if (this.provider === 'tencent' && id === 'tencent-play-id') return JSON.stringify({ data: { play_url: 'https://media.example.test/tencent/home.mp3' }, br: 128 });
    if (this.provider === 'kugou') {
      assert.equal(id, 'kugou-hash', 'Kugou legacy endpoint must receive its original hash, not encode_album_audio_id');
      return JSON.stringify({ url: 'https://media.example.test/kugou/home.mp3', br: 128 });
    }
    this.info = { statusCode: 403 };
    this.lastProviderResponse = { status: 403, contentType: 'text/html', host: 'provider.example' };
    this.lastProviderError = Object.assign(new Error('upstream blocked'), { status: 403 });
    return JSON.stringify({ url: '' });
  }
}
const handler = createAggregateHandler(FakeMeting);
const req = path => new Request(`https://proxy.test${path}`, { headers: { 'x-forwarded-for': '203.0.113.25' } });

const result = await handler.fetch(req('/api/aggregate?action=url&source=netease&id=ne-hash&title=To%20Build%20A%20Home&artist=The%20Cinematic%20Orchestra'));
const body = await result.json();
assert.equal(result.status, 200);
assert.equal(body.ok, true);
assert.equal(body.provider, 'tencent');
assert.equal(body.data.url, 'https://media.example.test/tencent/home.mp3');
assert.ok(calls.some(row => row[0] === 'url' && row[1] === 'tencent' && row[2] === 'tencent-play-id'));

const kugou = await handler.fetch(req('/api/aggregate?action=url&source=kugou&id=kugou-hash&title=To%20Build%20A%20Home&artist=The%20Cinematic%20Orchestra'));
const kugouBody = await kugou.json();
assert.equal(kugou.status, 200);
assert.equal(kugouBody.data.url, 'https://media.example.test/kugou/home.mp3');
assert.ok(calls.some(row => row[0] === 'url' && row[1] === 'kugou' && row[2] === 'kugou-hash'));

const missing = await handler.fetch(req('/api/aggregate?action=url&source=baidu&id=baidu-hash&title=Missing%20Track&artist=Unknown'));
const missingBody = await missing.json();
assert.equal(missing.status, 502);
assert.ok(missingBody.failures.some(item => item.error.includes('HTTP 403')));
assert.match(missingBody.error, /HTTP 403/);

const health = await handler.fetch(req('/api/aggregate?action=health'));
assert.equal((await health.json()).version, '1.1.0');
console.log('PASS: nested playable URL extraction, cross-provider fallback, Kugou hash handling, and surfaced upstream HTTP errors.');

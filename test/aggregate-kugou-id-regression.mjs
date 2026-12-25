import assert from 'node:assert/strict';
import { createAggregateHandler } from '../lib/aggregate-handler.js';

const calls = [];
class FakeMeting {
  constructor(provider) { this.provider = provider; }
  format(value) { assert.equal(value, true); return this; }
  async search(keyword, options) {
    calls.push(['search', this.provider, keyword, options]);
    if (this.provider !== 'kugou') return JSON.stringify([]);
    // Mirrors @meting/core Kugou formatted search results:
    // id=hash, url_id=encode_album_audio_id.
    return JSON.stringify([{
      id: 'kugou-original-hash',
      url_id: 'kugou-encoded-album-audio-id',
      name: 'To Build A Home',
      artist: ['The Cinematic Orchestra'],
      album: 'Ma Fleur'
    }]);
  }
  async url(id, bitrate) {
    calls.push(['url', this.provider, id, bitrate]);
    if (this.provider === 'kugou' && id === 'kugou-original-hash') {
      return JSON.stringify({ url: 'https://media.example.test/kugou/to-build-a-home.mp3', br: 128 });
    }
    return JSON.stringify({ url: '', br: -1 });
  }
}

const handler = createAggregateHandler(FakeMeting);
const req = (path) => new Request(`https://proxy.test/api/aggregate${path}`, {
  headers: { 'x-forwarded-for': '203.0.113.51' }
});

// Direct Kugou search must expose the raw hash as its playable ID.
const search = await handler.fetch(req('?action=search&source=kugou&name=To%20Build%20A%20Home&count=5'));
const searchJson = await search.json();
assert.equal(search.status, 200);
assert.equal(searchJson.data[0].id, 'kugou-original-hash');
assert.equal(searchJson.data[0].url_id, 'kugou-original-hash');

// A library track previously saved with the wrong url_id should still resolve
// when the frontend sends its original id/hash.
const direct = await handler.fetch(req('?action=url&source=kugou&id=kugou-original-hash&title=To%20Build%20A%20Home&artist=The%20Cinematic%20Orchestra&br=128'));
const directJson = await direct.json();
assert.equal(direct.status, 200);
assert.equal(directJson.data.url, 'https://media.example.test/kugou/to-build-a-home.mp3');

// Cross-provider fallback from NetEase must also use the Kugou raw hash.
const fallback = await handler.fetch(req('?action=url&source=netease&id=netease-no-stream&title=To%20Build%20A%20Home&artist=The%20Cinematic%20Orchestra&br=320'));
const fallbackJson = await fallback.json();
assert.equal(fallback.status, 200);
assert.equal(fallbackJson.fallback, true);
assert.equal(fallbackJson.provider, 'kugou');
assert.ok(calls.some(call => call[0] === 'url' && call[1] === 'kugou' && call[2] === 'kugou-original-hash'));
assert.ok(!calls.some(call => call[0] === 'url' && call[1] === 'kugou' && call[2] === 'kugou-encoded-album-audio-id'));

console.log('PASS: Kugou playback uses original hash for direct play and cross-provider fallback; old encoded IDs are not used.');

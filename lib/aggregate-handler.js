const PROVIDERS = ['netease', 'tencent', 'kugou', 'kuwo', 'baidu'];
const ALLOWED_BITRATES = new Set([128, 192, 320, 740, 999]);
const SEARCH_CACHE = new Map();
const URL_CACHE = new Map();
const RATE = new Map();
const SEARCH_TTL = 90 * 1000;
const URL_TTL = 8 * 1000;
const RATE_WINDOW = 5 * 60 * 1000;
const MAX_PROVIDER_CALLS = 80;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
  'Vary': 'Origin',
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}
function parseResult(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); }
    catch { throw new Error('音乐平台返回了无法识别的数据'); }
  }
  return value;
}
function rowsFrom(value) {
  const data = parseResult(value);
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.result)) return data.result;
  if (Array.isArray(data?.songs)) return data.songs;
  return [];
}
function artistText(value) {
  if (Array.isArray(value)) return value.map(x => typeof x === 'string' ? x : (x?.name || x?.artist || '')).filter(Boolean).join(' / ');
  return String(value || '');
}
function normalizeTrack(song, provider) {
  const id = String(song?.id ?? song?.songmid ?? song?.mid ?? song?.hash ?? song?.rid ?? '').trim();
  const urlId = String(song?.url_id ?? song?.urlId ?? song?.play_id ?? id).trim();
  const title = String(song?.name ?? song?.title ?? song?.songname ?? song?.songName ?? '').trim();
  if (!id || !title || !urlId) return null;
  return {
    id,
    url_id: urlId,
    name: title,
    title,
    artist: artistText(song?.artist ?? song?.artists ?? song?.singer ?? song?.author),
    album: String(song?.album ?? song?.album_name ?? song?.albumname ?? song?.album?.name ?? ''),
    source: provider,
    cover: String(song?.pic ?? song?.cover ?? song?.pic_url ?? song?.image ?? ''),
    duration: Number(song?.duration ?? song?.time ?? 0) || 0,
  };
}
function cacheGet(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (item.expires <= Date.now()) { map.delete(key); return null; }
  return item.value;
}
function cacheSet(map, key, value, ttl) {
  if (map.size > 250) map.delete(map.keys().next().value);
  map.set(key, { value, expires: Date.now() + ttl });
}
function allowCalls(request, cost) {
  const forwarded = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
  const ip = forwarded.split(',')[0].trim().slice(0, 80);
  const now = Date.now();
  const recent = (RATE.get(ip) || []).filter(ts => now - ts < RATE_WINDOW);
  if (recent.length + cost > MAX_PROVIDER_CALLS) return false;
  for (let i = 0; i < cost; i++) recent.push(now);
  RATE.set(ip, recent);
  return true;
}
async function timed(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}请求超时`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function searchOne(Meting, provider, keyword, page, limit) {
  const client = new Meting(provider);
  client.format(true);
  const raw = await timed(client.search(keyword, { page, limit, type: 1 }), 11000, provider);
  return rowsFrom(raw).map(song => normalizeTrack(song, provider)).filter(Boolean);
}
async function resolveOne(Meting, provider, id, bitrate) {
  const client = new Meting(provider);
  client.format(true);
  const raw = await timed(client.url(id, bitrate), 11000, provider);
  const data = parseResult(raw);
  const url = data?.url ?? data?.data?.url ?? data?.play_url ?? data?.music_url ?? '';
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error(`${provider} 暂时没有返回可播放的音源（可能受版权、地区或音质限制）`);
  }
  return { url, br: Number(data?.br || bitrate), size: Number(data?.size || 0), type: data?.type || 'audio' };
}

export function createAggregateHandler(Meting) {
  return {
    async fetch(request) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET 请求' }, 405);
      const url = new URL(request.url);
      const action = String(url.searchParams.get('action') || '').toLowerCase();
      if (action === 'health') {
        return json({ ok: true, service: 'LOVE RECORD Multi-Platform Music', version: '1.0.0', library: '@meting/core', providers: PROVIDERS });
      }
      if (!['search', 'url'].includes(action)) return json({ ok: false, error: 'action 必须是 search、url 或 health' }, 400);

      const source = String(url.searchParams.get('source') || 'all').toLowerCase();
      if (action === 'search') {
        const keyword = String(url.searchParams.get('name') || '').trim().slice(0, 100);
        if (!keyword) return json({ ok: false, error: '请输入歌曲名或歌手名' }, 400);
        const page = Math.max(1, Math.min(10, Number(url.searchParams.get('pages') || 1)));
        const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('count') || 10)));
        const targets = source === 'all' ? PROVIDERS : [source];
        if (targets.some(provider => !PROVIDERS.includes(provider))) {
          return json({ ok: false, error: `不支持的独立音乐来源：${source}`, supported: PROVIDERS }, 400);
        }
        const cacheKey = JSON.stringify(['search', targets, keyword.toLowerCase(), page, limit]);
        const cached = cacheGet(SEARCH_CACHE, cacheKey);
        if (cached) return json({ ...cached, cached: true });
        if (!allowCalls(request, targets.length)) return json({ ok: false, error: '搜索请求较频繁，请稍等一会再试。' }, 429);

        const settled = await Promise.allSettled(targets.map(provider => searchOne(Meting, provider, keyword, page, limit)));
        const results = [];
        const providers = [];
        const warnings = [];
        settled.forEach((item, index) => {
          const provider = targets[index];
          if (item.status === 'fulfilled') {
            providers.push(provider);
            results.push(...item.value);
          } else {
            warnings.push({ provider, error: String(item.reason?.message || '暂时不可用').slice(0, 180) });
          }
        });
        const payload = { ok: results.length > 0 || warnings.length === 0, data: results, providers, warnings, cached: false };
        if (!results.length && warnings.length) return json({ ...payload, error: '目前没有任何音乐平台成功响应，请稍后重试。' }, 502);
        cacheSet(SEARCH_CACHE, cacheKey, payload, SEARCH_TTL);
        return json(payload, 200, { 'Cache-Control': 'public, s-maxage=45, stale-while-revalidate=60' });
      }

      if (!PROVIDERS.includes(source)) return json({ ok: false, error: `不支持播放来源：${source}`, supported: PROVIDERS }, 400);
      const id = String(url.searchParams.get('id') || '').trim().slice(0, 180);
      if (!id) return json({ ok: false, error: '缺少歌曲播放编号 id' }, 400);
      const requested = Number(url.searchParams.get('br') || 320);
      const bitrate = ALLOWED_BITRATES.has(requested) ? requested : 320;
      const cacheKey = JSON.stringify(['url', source, id, bitrate]);
      const cached = cacheGet(URL_CACHE, cacheKey);
      if (cached) return json({ ok: true, data: cached, provider: source, cached: true });
      if (!allowCalls(request, 1)) return json({ ok: false, error: '播放地址请求较频繁，请稍后再试。' }, 429);
      try {
        const data = await resolveOne(Meting, source, id, bitrate);
        cacheSet(URL_CACHE, cacheKey, data, URL_TTL);
        return json({ ok: true, data, provider: source, cached: false }, 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        return json({ ok: false, error: error?.message || '暂时无法获取播放地址', provider: source }, 502);
      }
    },
  };
}

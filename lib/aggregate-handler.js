const PROVIDERS = ['netease', 'tencent', 'kugou', 'kuwo', 'baidu'];
const ALLOWED_BITRATES = new Set([128, 192, 320, 740, 999]);
const SEARCH_CACHE = new Map();
const URL_CACHE = new Map();
const RATE = new Map();
const SEARCH_TTL = 90 * 1000;
const URL_TTL = 8 * 1000;
const RATE_WINDOW = 5 * 60 * 1000;
const MAX_PROVIDER_CALLS = 80;
const PLAYBACK_BITRATES = [320, 192, 128];
const UPSTREAM_REQUEST_TIMEOUT_MS = 7500;
const PLAYBACK_RESOLVE_TIMEOUT_MS = 16000;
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
  // Kugou legacy playback uses the original hash, not encode_album_audio_id.
  const urlId = String(provider === 'kugou' ? id : (song?.url_id ?? song?.urlId ?? song?.play_id ?? id)).trim();
  const title = String(song?.name ?? song?.title ?? song?.songname ?? song?.songName ?? '').trim();
  if (!id || !title || !urlId) return null;
  return {
    id, url_id: urlId, name: title, title,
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
function allowCalls(request, cost = 1) {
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
// Use one bounded fetch attempt per upstream request. @meting/core's default
// _curl retries internally and does not throw on non-2xx responses; some URL
// decoders then turn blocked/error HTML into { url: "" }, hiding the real cause.
// This wrapper preserves Meting's provider encoders/decoders while surfacing
// HTTP status and applying an abortable timeout to every nested request.
function createResolverClient(Meting, provider, requestTimeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS) {
  const client = new Meting(provider);
  client.format(true);
  client.lastProviderError = null;
  client.lastProviderResponse = null;
  client._curl = async function boundedCurl(targetUrl, payload = null) {
    const headers = { ...(this.header || {}) };
    const options = { method: payload ? 'POST' : 'GET', headers, cache: 'no-store', redirect: 'follow' };
    if (payload) {
      if (typeof payload === 'object' && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(payload))) {
        options.body = payload instanceof URLSearchParams ? payload.toString() : new URLSearchParams(payload).toString();
        if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      } else {
        options.body = payload;
        if (typeof payload === 'string' && /^[\s]*[\[{]/.test(payload) && !headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json; charset=UTF-8';
        }
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetch(targetUrl, { ...options, signal: controller.signal });
      const body = await response.text();
      const contentType = response.headers.get('content-type') || '';
      this.info = { statusCode: response.status, headers: Object.fromEntries(response.headers.entries()) };
      this.raw = body;
      this.error = null;
      this.status = '';
      this.lastProviderResponse = {
        status: response.status,
        contentType,
        host: (() => { try { return new URL(response.url || targetUrl).host; } catch { return ''; } })(),
      };
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}${body ? `：${body.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`);
        error.status = response.status;
        this.lastProviderError = error;
        this.error = `HTTP_${response.status}`;
        this.status = error.message;
        throw error;
      }
      if (/text\/html/i.test(contentType) || /^\s*<!doctype\s+html|^\s*<html/i.test(body)) {
        const error = new Error(`HTTP ${response.status} 返回了 HTML 验证页，而不是音乐数据`);
        error.status = response.status;
        this.lastProviderError = error;
        this.status = error.message;
        throw error;
      }
      this.lastProviderError = null;
      return this;
    } catch (caught) {
      let error = caught;
      if (caught?.name === 'AbortError') {
        error = new Error(`单次上游请求超过 ${requestTimeoutMs}ms`);
        error.status = 504;
      }
      this.lastProviderError = error;
      this.error = error.status ? `HTTP_${error.status}` : (error.code || error.name || 'UPSTREAM_ERROR');
      this.status = error.message || String(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  return client;
}

function extractPlayableUrl(value, depth = 0) {
  if (depth > 5 || value == null) return '';
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^https?:\/\//i.test(text)) return text;
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      try { return extractPlayableUrl(JSON.parse(text), depth + 1); } catch { return ''; }
    }
    return '';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractPlayableUrl(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  if (typeof value === 'object') {
    for (const key of ['url', 'play_url', 'playUrl', 'music_url', 'musicUrl', 'playback_url', 'src', 'file_link']) {
      const found = extractPlayableUrl(value[key], depth + 1);
      if (found) return found;
    }
    for (const key of ['data', 'result', 'songurl', 'url_info', 'info']) {
      const found = extractPlayableUrl(value[key], depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function providerFailureMessage(provider, client, fallbackMessage) {
  const last = client?.lastProviderError;
  const response = client?.lastProviderResponse;
  const status = Number(last?.status || response?.status || client?.info?.statusCode || 0);
  if (last) return `${provider} 上游请求失败${status ? `（HTTP ${status}）` : ''}：${String(last.message || fallbackMessage).slice(0, 150)}`;
  if (status >= 400) return `${provider} 上游 HTTP ${status}，没有返回可播放音源`;
  if (response?.contentType && /text\/html/i.test(response.contentType)) return `${provider} 返回 HTML 验证页，未取得音源`;
  return `${provider} 播放接口返回空音源（HTTP ${status || '200'}；可能受版权、地区或平台限制）`;
}

async function searchOne(Meting, provider, keyword, page, limit, timeoutMs = 11000) {
  const client = new Meting(provider);
  client.format(true);
  const raw = await timed(client.search(keyword, { page, limit, type: 1 }), timeoutMs, provider);
  return rowsFrom(raw).map(song => normalizeTrack(song, provider)).filter(Boolean);
}
async function searchFallbackMatches(Meting, provider, title, artist, request) {
  const queries = artist ? [`${title} ${artist}`, title] : [title];
  for (const keyword of [...new Set(queries)]) {
    if (!allowCalls(request, 1)) throw rateLimitedError();
    const rows = await searchOne(Meting, provider, keyword, 1, 10, 5500);
    const matches = selectMatchingTracks(rows, title, artist).slice(0, 2);
    if (matches.length) return matches;
  }
  return [];
}

async function resolveOne(Meting, provider, id, bitrate, timeoutMs = PLAYBACK_RESOLVE_TIMEOUT_MS) {
  const client = createResolverClient(Meting, provider, UPSTREAM_REQUEST_TIMEOUT_MS);
  const raw = await timed(client.url(id, bitrate), timeoutMs, provider);
  let parsed;
  try { parsed = parseResult(raw); }
  catch (error) { throw new Error(providerFailureMessage(provider, client, error.message)); }
  const data = Array.isArray(parsed) ? (parsed[0] || {}) : parsed;
  const playableUrl = extractPlayableUrl(data);
  if (!playableUrl) {
    throw new Error(providerFailureMessage(provider, client, '没有返回音源'));
  }
  return {
    url: playableUrl,
    br: Number(data?.br || bitrate),
    size: Number(data?.size || 0),
    type: data?.type || 'audio',
    source: provider,
    upstreamStatus: Number(client.lastProviderResponse?.status || client.info?.statusCode || 0),
  };
}
function normalizeMatch(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}
function artistMatchScore(wanted, candidate) {
  const a = normalizeMatch(wanted), b = normalizeMatch(candidate);
  if (!a || !b) return 0.5;
  if (a === b) return 3;
  if (a.includes(b) || b.includes(a)) return 2;
  const tokens = s => String(s || '').toLocaleLowerCase().normalize('NFKC').split(/[\s,，/|&、]+/).map(normalizeMatch).filter(x => x.length > 1);
  const aa = new Set(tokens(wanted)), bb = new Set(tokens(candidate));
  let overlap = 0;
  for (const token of aa) if (bb.has(token)) overlap++;
  return overlap ? overlap / Math.max(aa.size, bb.size) : 0;
}
function selectMatchingTracks(rows, title, artist) {
  const wantedTitle = normalizeMatch(title);
  return rows
    .filter(row => normalizeMatch(row.title) === wantedTitle)
    .map(row => ({ row, score: artistMatchScore(artist, row.artist) }))
    .filter(item => !artist || !item.row.artist || item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(item => item.row);
}
function rateLimitedError() {
  const error = new Error('播放请求较频繁，请稍等一会再试。');
  error.status = 429;
  return error;
}
async function resolveAtProvider(Meting, provider, id, bitrate, request, alternateBitrates = PLAYBACK_BITRATES.slice(1), timeoutMs = PLAYBACK_RESOLVE_TIMEOUT_MS) {
  let lastError = null;
  const bitrates = [...new Set([bitrate, ...alternateBitrates].filter(value => ALLOWED_BITRATES.has(Number(value))))];
  for (const quality of bitrates) {
    if (!allowCalls(request, 1)) throw rateLimitedError();
    try {
      return { ...await resolveOne(Meting, provider, id, quality, timeoutMs), source: provider };
    } catch (error) {
      lastError = error;
      // A 403 or an HTML challenge is a provider access block, not a quality
      // problem. Retrying the same endpoint at lower bitrates cannot fix it.
      if (Number(error?.status) === 403 || /HTML验证页|HTML challenge|返回了 HTML/i.test(String(error?.message || ''))) break;
    }
  }
  throw lastError || new Error(`${provider} 无法获取播放地址`);
}

export function createAggregateHandler(Meting) {
  return {
    async fetch(request) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET 请求' }, 405);
      const url = new URL(request.url);
      const action = String(url.searchParams.get('action') || '').toLowerCase();
      if (action === 'health') {
        return json({ ok: true, service: 'LOVE RECORD Multi-Platform Music', version: '1.2.0', library: '@meting/core', providers: PROVIDERS, playbackFallback: true, bitrateFallback: PLAYBACK_BITRATES });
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
        const results = [], providers = [], warnings = [];
        settled.forEach((item, index) => {
          const provider = targets[index];
          if (item.status === 'fulfilled') { providers.push(provider); results.push(...item.value); }
          else warnings.push({ provider, error: String(item.reason?.message || '暂时不可用').slice(0, 180) });
        });
        const payload = { ok: results.length > 0 || warnings.length === 0, data: results, providers, warnings, cached: false };
        if (!results.length && warnings.length) return json({ ...payload, error: '目前没有任何音乐平台成功响应，请稍后重试。' }, 502);
        cacheSet(SEARCH_CACHE, cacheKey, payload, SEARCH_TTL);
        return json(payload, 200, { 'Cache-Control': 'public, s-maxage=45, stale-while-revalidate=60' });
      }

      if (!PROVIDERS.includes(source)) return json({ ok: false, error: `不支持播放来源：${source}`, supported: PROVIDERS }, 400);
      const id = String(url.searchParams.get('id') || '').trim().slice(0, 180);
      if (!id) return json({ ok: false, error: '缺少歌曲播放编号 id' }, 400);
      const title = String(url.searchParams.get('title') || '').trim().slice(0, 120);
      const artist = String(url.searchParams.get('artist') || '').trim().slice(0, 160);
      const requested = Number(url.searchParams.get('br') || 320);
      const bitrate = ALLOWED_BITRATES.has(requested) ? requested : 320;
      const cacheKey = JSON.stringify(['url', source, id, bitrate, normalizeMatch(title), normalizeMatch(artist)]);
      const cached = cacheGet(URL_CACHE, cacheKey);
      if (cached) return json({ ok: true, data: cached, provider: cached.source || source, fallback: !!cached.fallback, cached: true });

      const failures = [];
      try {
        const primary = await resolveAtProvider(Meting, source, id, bitrate, request, PLAYBACK_BITRATES.slice(1), PLAYBACK_RESOLVE_TIMEOUT_MS);
        const result = { ...primary, title, artist, fallback: false };
        cacheSet(URL_CACHE, cacheKey, result, URL_TTL);
        return json({ ok: true, data: result, provider: source, fallback: false, cached: false }, 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        if (Number(error.status) === 429) return json({ ok: false, error: error.message }, 429);
        failures.push({ provider: source, error: String(error?.message || '播放地址不可用').slice(0, 140) });
      }

      // Search alternative providers in parallel, then resolve their own provider-specific IDs.
      // This keeps fallback inside Vercel's function time limit and never reuses a foreign ID.
      if (title) {
        const fallbackOrder = ['tencent', 'kugou', 'kuwo', 'baidu', 'netease'].filter(provider => provider !== source);
        const searched = await Promise.allSettled(fallbackOrder.map(async provider => {
          const matches = await searchFallbackMatches(Meting, provider, title, artist, request);
          return { provider, matches };
        }));
        const candidates = [];
        searched.forEach((item, index) => {
          const provider = fallbackOrder[index];
          if (item.status === 'fulfilled') {
            if (!item.value.matches.length) failures.push({ provider, error: '没有找到标题和歌手匹配的歌曲' });
            else item.value.matches.forEach(match => candidates.push({ provider, match }));
          } else {
            if (Number(item.reason?.status) === 429) failures.push({ provider, error: '播放请求达到频率保护上限' });
            else failures.push({ provider, error: String(item.reason?.message || '备用平台搜索失败').slice(0, 140) });
          }
        });
        const resolved = await Promise.allSettled(candidates.map(async ({ provider, match }) => {
          const stream = await resolveAtProvider(Meting, provider, (provider === 'kugou' ? match.id : (match.url_id || match.id)), bitrate, request, PLAYBACK_BITRATES.slice(1), PLAYBACK_RESOLVE_TIMEOUT_MS);
          return { ...stream, source: provider, title: match.title, artist: match.artist || artist, fallback: true, originalSource: source };
        }));
        for (let index = 0; index < resolved.length; index++) {
          const item = resolved[index];
          if (item.status === 'fulfilled') {
            const result = item.value;
            cacheSet(URL_CACHE, cacheKey, result, URL_TTL);
            return json({ ok: true, data: result, provider: result.source, originalProvider: source, fallback: true, cached: false }, 200, { 'Cache-Control': 'no-store' });
          }
          const candidate = candidates[index];
          if (Number(item.reason?.status) === 429) {
            return json({ ok: false, error: rateLimitedError().message, failures }, 429);
          }
          failures.push({ provider: candidate.provider, error: String(item.reason?.message || '播放地址不可用').slice(0, 140) });
        }
      }
      return json({
        ok: false,
        error: title
          ? `「${title}」暂时没有取得可播放音源。请查看各平台诊断：${failures.slice(0, 5).map(item => `${item.provider}: ${item.error}`).join('；')}`
          : `${source} 暂时没有返回可播放的音源。${failures.slice(0, 3).map(item => `${item.provider}: ${item.error}`).join('；')}`,
        provider: source,
        failures,
      }, 502);
    },
  };
}

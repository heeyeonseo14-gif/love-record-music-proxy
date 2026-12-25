// Use the two hosts supported by GD Studio's maintained public client.
// The legacy music-api.gdstudio.xyz alias has been returning HTTP 521 and is
// not part of the current client's supported HOST list.
const UPSTREAMS = [
  { id: 'primary', label: 'GD Studio 官方主线路', api: 'https://music.gdstudio.xyz/api.php', signHost: 'music.gdstudio.xyz', timeUrl: 'https://music.gdstudio.xyz/time', origin: 'https://music.gdstudio.xyz' },
  { id: 'alternate', label: 'GD Studio 官方备用线路', api: 'https://music.gdstudio.org/api.php', signHost: 'music.gdstudio.org', timeUrl: 'https://music.gdstudio.org/time', origin: 'https://music.gdstudio.org' },
];
const UPSTREAM_API = UPSTREAMS[0].api;
const RETRYABLE_SAME_HOST = new Set([0, 408, 425, 500, 502, 503, 504]);
const FAILOVER_STATUSES = new Set([0, 400, 401, 403, 404, 408, 422, 425, 500, 502, 503, 504, 521, 522, 523, 524, 525, 526]);
const ALLOWED_SOURCES = new Set(['netease', 'joox', 'bilibili']);
const ALLOWED_BITRATES = new Set([128, 192, 320, 740, 999]);
const CACHE = new Map();
const RATE = new Map();
const UPSTREAM_COOLDOWN = new Map();
const SERVER_TIME_CACHE = new Map();
const CACHE_LIMIT = 160;
const MAX_REQUESTS_PER_IP_PER_5M = 44;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MS = 3 * 60 * 1000;
const SEARCH_STALE_MS = 30 * 60 * 1000;
const PLAY_URL_CACHE_MS = 15 * 1000;
const GDSTUDIO_CLIENT_VERSION = '2026.09.25';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
  'Vary': 'Origin',
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, ...extraHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function cacheGet(key, { allowStale = false } = {}) {
  const entry = CACHE.get(key);
  if (!entry) return null;
  const now = Date.now();
  if (entry.expiresAt > now) return { value: entry.value, stale: false };
  if (allowStale && entry.staleUntil > now) return { value: entry.value, stale: true };
  if (entry.staleUntil <= now) CACHE.delete(key);
  return null;
}

function cacheSet(key, value, ttlMs, staleMs = 0) {
  if (CACHE.size >= CACHE_LIMIT) {
    const first = CACHE.keys().next().value;
    if (first) CACHE.delete(first);
  }
  const expiresAt = Date.now() + ttlMs;
  CACHE.set(key, { value, expiresAt, staleUntil: expiresAt + staleMs });
}

function cooldownForStatus(status) {
  if ([400, 401, 403, 422].includes(status)) return 2 * 60 * 1000;
  if ([521, 522, 523, 524, 525, 526, 502, 503, 504, 0].includes(status)) return 30 * 1000;
  return 15 * 1000;
}

function checkRateLimit(request, cost = 1) {
  const forwarded = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
  const ip = forwarded.split(',')[0].trim().slice(0, 80);
  const now = Date.now();
  const recent = (RATE.get(ip) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (recent.length + cost > MAX_REQUESTS_PER_IP_PER_5M) return false;
  for (let i = 0; i < cost; i++) recent.push(now);
  RATE.set(ip, recent);
  return true;
}

function parseProviderBody(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(text.trim().startsWith('<')
      ? 'GD Studio 返回了 HTML 页面，而不是音乐数据'
      : 'GD Studio 返回的数据不是有效 JSON');
  }
  if (data && typeof data === 'object' && !Array.isArray(data) && (data.detail || data.error)) {
    throw new Error(String(data.detail || data.error));
  }
  return data;
}

// Small dependency-free MD5 implementation so the function also works in
// Vercel's Web Standard/Edge-compatible runtime without importing node:crypto.
function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  const shifts = [
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21,
  ];
  const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const words = new Uint32Array(16);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const sum = (a + f + constants[i] + words[g]) >>> 0;
      const shift = shifts[i];
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      const nextB = (b + rotated) >>> 0;
      a = d; d = c; c = b; b = nextB;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true); outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true); outView.setUint32(12, d0, true);
  return Array.from(out, byte => byte.toString(16).padStart(2, '0')).join('');
}

function encodeURIComponentLikeGDStudio(value) {
  // Match the JavaScript client's encodeURIComponent + explicit RFC3986 escapes.
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

function normalizeClientVersion(version) {
  return String(version).split('.').map(part => part.length === 1 ? part.padStart(2, '0') : part).join('');
}

function makeGDStudioSignature(payload, serverTime, host) {
  const timePrefix = String(serverTime).slice(0, 9);
  const versionText = normalizeClientVersion(GDSTUDIO_CLIENT_VERSION);
  const encodedPayload = encodeURIComponentLikeGDStudio(payload);
  return md5Hex(`${timePrefix}|${host}|${versionText}|${encodedPayload}`).slice(-8).toUpperCase();
}

function providerHeaders(upstream) {
  const origin = upstream.origin || `https://${upstream.signHost}`;
  return {
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    'Origin': origin,
    'Referer': `${origin}/`,
    'X-Requested-With': 'XMLHttpRequest',
  };
}

async function getGDStudioServerTime(upstream, timeoutMs = 3500) {
  const host = upstream.signHost;
  const cached = SERVER_TIME_CACHE.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(upstream.timeUrl || `https://${host}/time`, {
      method: 'GET', cache: 'no-store', headers: providerHeaders(upstream), signal: controller.signal,
    });
    const value = (await response.text()).trim();
    if (response.ok && /^\d{9,13}$/.test(value)) {
      const result = { value, source: 'provider' };
      SERVER_TIME_CACHE.set(host, { value: result, expiresAt: Date.now() + 10 * 1000 });
      return result;
    }
  } catch {
    // The maintained GD Studio client falls back to local Unix time if /time is unavailable.
  } finally {
    clearTimeout(timer);
  }
  const result = { value: String(Math.floor(Date.now() / 1000)), source: 'local-fallback' };
  SERVER_TIME_CACHE.set(host, { value: result, expiresAt: Date.now() + 8 * 1000 });
  return result;
}

async function requestProvider(params, { timeoutMs = 7000, retries = 0, rateRequest = null, bypassCooldown = false } = {}) {
  const failures = [];

  for (const upstream of UPSTREAMS) {
    const host = upstream.signHost;
    const cooldownUntil = UPSTREAM_COOLDOWN.get(upstream.id) || 0;
    if (!bypassCooldown && cooldownUntil > Date.now()) {
      failures.push({ host, endpoint: upstream.api, status: 0, cooldown: true, message: '线路暂时冷却，跳过重复请求' });
      continue;
    }

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (rateRequest && !checkRateLimit(rateRequest)) {
        const error = new Error('LOVE RECORD 音乐代理已达到本 IP 的频率保护上限（5 分钟 44 次上游 API 请求），请稍后再试。');
        error.status = 429;
        error.localRateLimit = true;
        error.upstreamFailures = failures;
        throw error;
      }

      let timer = null;
      try {
        // Synchronize the host clock first; the actual API timeout starts only
        // after this step, so a slow /time request cannot consume the API budget.
        const actionPayload = params.types === 'search' ? params.name : params.id;
        const serverTime = await getGDStudioServerTime(upstream, 2500);
        const signedParams = { ...params, s: makeGDStudioSignature(actionPayload, serverTime.value, host) };
        const url = new URL(upstream.api);
        for (const [key, value] of Object.entries(signedParams)) {
          if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
        }

        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(url.toString(), {
            method: 'GET', redirect: 'follow', cache: 'no-store',
            headers: providerHeaders(upstream), signal: controller.signal,
          });
        const text = await response.text();
        if (!response.ok) {
          const error = new Error(`上游 HTTP ${response.status}${text ? `：${text.replace(/\s+/g, ' ').slice(0, 140)}` : ''}`);
          error.status = response.status;
          error.retryAfter = response.headers.get('retry-after');
          throw error;
        }
        const data = parseProviderBody(text);
        UPSTREAM_COOLDOWN.delete(upstream.id);
        return {
          data,
          status: response.status,
          upstream: { id: upstream.id, label: upstream.label, api: upstream.api, signHost: host },
          failedOver: upstream.id !== UPSTREAMS[0].id,
          signature: { version: GDSTUDIO_CLIENT_VERSION, timeSource: serverTime.source, signHost: host },
        };
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (caught) {
        let error = caught;
        if (caught.name === 'AbortError') {
          error = new Error('请求超时');
          error.status = 504;
        }
        if (!Number(error.status) && (caught instanceof TypeError || /fetch failed|network|socket/i.test(caught.message || ''))) {
          error.status = 0;
        }
        const status = Number(error.status || 0);
        failures.push({ host, endpoint: upstream.api, status, message: error.message || '连接失败' });

        if (status === 429) {
          if (!error.localRateLimit) error.message = `GD Studio 返回 HTTP 429：已触发上游频率限制，请稍后重试。${error.retryAfter ? ` Retry-After: ${error.retryAfter}` : ''}`;
          error.upstreamFailures = failures;
          throw error;
        }

        if (attempt < retries && RETRYABLE_SAME_HOST.has(status)) {
          await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
          continue;
        }

        if (!FAILOVER_STATUSES.has(status)) {
          const fatal = new Error(`GD Studio ${host}：${error.message}`);
          fatal.status = status || 502;
          fatal.upstreamFailures = failures;
          throw fatal;
        }

        UPSTREAM_COOLDOWN.set(upstream.id, Date.now() + cooldownForStatus(status));
        break;
      }
    }
  }

  const summary = failures.map(item => `${item.host}（${item.status || (item.cooldown ? '冷却中' : '连接失败')}）`).join('；');
  const statuses = failures.map(item => Number(item.status || 0));
  if (statuses.length && statuses.every(status => [400, 404, 422].includes(status))) {
    const error = new Error(`GD Studio 无法识别这首歌曲编号（${summary}）。可以尝试备用歌曲编号后重试。`);
    error.status = 422;
    error.upstreamFailures = failures;
    throw error;
  }
  if (statuses.length && statuses.every(status => status === 401)) {
    const error = new Error(`GD Studio 拒绝了签名请求（${summary}）。请检查上游签名协议版本。`);
    error.status = 401;
    error.upstreamFailures = failures;
    throw error;
  }
  const error = new Error(`GD Studio 的官方音乐线路暂时都无法连接：${summary || '各线路正在短暂冷却'}。请稍后重试；本地音乐仍可播放。`);
  error.status = 502;
  error.upstreamFailures = failures;
  throw error;
}

function makeParams(url, action) {
  const source = String(url.searchParams.get('source') || 'netease').toLowerCase();
  if (!ALLOWED_SOURCES.has(source)) {
    const error = new Error('当前仅开放网易云、JOOX 和哔哩哔哩来源');
    error.status = 400;
    throw error;
  }

  if (action === 'search') {
    const name = String(url.searchParams.get('name') || '').trim().slice(0, 100);
    if (!name) {
      const error = new Error('缺少搜索关键词 name');
      error.status = 400;
      throw error;
    }
    return {
      types: 'search',
      source,
      name,
      count: Math.max(1, Math.min(20, Number(url.searchParams.get('count') || 20))),
      pages: Math.max(1, Math.min(10, Number(url.searchParams.get('pages') || 1))),
    };
  }

  const id = String(url.searchParams.get('id') || '').trim().slice(0, 180);
  if (!id) {
    const error = new Error('缺少歌曲编号 id（GD Studio 当前要求 track_id）');
    error.status = 400;
    throw error;
  }
  const requestedBr = Number(url.searchParams.get('br') || 320);
  return {
    types: 'url',
    source,
    id,
    br: ALLOWED_BITRATES.has(requestedBr) ? requestedBr : 320,
  };
}

function extractRows(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.list)) return data.list;
  if (Array.isArray(data?.songs)) return data.songs;
  return [];
}

function extractPlayableUrl(data) {
  const value = data?.url || data?.data?.url || data?.data?.play_url || data?.music_url || data?.data?.music_url || '';
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : '';
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return json({ error: '仅支持 GET 请求' }, 405);

    const url = new URL(request.url);
    const action = String(url.searchParams.get('action') || '').toLowerCase();
    if (action === 'health') {
      return json({
        ok: true,
        service: 'LOVE RECORD Music Proxy',
        version: '1.4.1',
        provider: 'GD Studio',
        preferredUpstream: UPSTREAM_API,
        failoverUpstreams: UPSTREAMS.map(item => ({ label: item.label, api: item.api, signHost: item.signHost })),
        coolingDown: UPSTREAMS.filter(item => (UPSTREAM_COOLDOWN.get(item.id) || 0) > Date.now()).map(item => item.label),
        apiMode: 'vercel-fetch-web-standard',
        signature: { enabled: true, clientVersion: GDSTUDIO_CLIENT_VERSION, payload: 'encoded search keyword or track id', timeEndpoint: 'per signing host', hostBound: true },
        cache: { searchSeconds: SEARCH_CACHE_MS / 1000, searchStaleSeconds: SEARCH_STALE_MS / 1000, playUrlSeconds: PLAY_URL_CACHE_MS / 1000, note: 'serverless instance cache; best-effort only; stale search results are never used as audio URLs' },
      });
    }

    if (action === 'diagnose') {
      // Diagnose both halves of the pipeline: search results and a real play-URL lookup.
      try {
        const search = await requestProvider({
          types: 'search', source: 'netease', name: 'First Snow', count: 3, pages: 1,
        }, { retries: 0, rateRequest: request, bypassCooldown: true });
        const rows = extractRows(search.data);
        let playback = { checked: false, available: false, message: '搜索接口已响应，但没有可用于测试播放的曲目' };
        if (rows.length) {
          const first = rows[0];
          const ids = [...new Set([first.id, first.track_id, first.url_id, first.song_id].map(value => String(value ?? '').trim()).filter(Boolean))];
          if (ids.length) {
            playback.checked = true;
            for (const id of ids) {
              try {
                const resolved = await requestProvider({
                  types: 'url', source: String(first.source || 'netease'), id, br: 320,
                }, { retries: 0, rateRequest: request, bypassCooldown: true });
                playback.available = !!extractPlayableUrl(resolved.data);
                playback.message = playback.available ? '已成功取得歌曲播放地址' : '搜索成功，但上游没有返回有效播放地址';
                playback.upstream = resolved.upstream?.label || 'GD Studio';
                playback.failedOver = !!resolved.failedOver;
                if (playback.available) break;
              } catch (error) {
                playback.message = error.message || '播放地址解析失败';
                if (Number(error.status) !== 422) break;
              }
            }
          }
        }
        return json({
          ok: true,
          upstreamSearchReachable: true,
          upstreamStatus: search.status,
          searchUpstream: search.upstream?.label || 'GD Studio',
          searchFailedOver: !!search.failedOver,
          resultCount: rows.length,
          playback,
          upstream: search.upstream?.api || UPSTREAM_API,
        });
      } catch (error) {
        const status = Number(error.status || 502);
        return json({ ok: false, upstream: new URL(UPSTREAM_API).host, tried: error.upstreamFailures || [], error: error.message }, status);
      }
    }

    if (!['search', 'url'].includes(action)) {
      return json({ error: 'action 必须是 search、url 或 diagnose' }, 400);
    }

    let params;
    try {
      params = makeParams(url, action);
    } catch (error) {
      return json({ error: error.message }, error.status || 400);
    }

    const cacheKey = JSON.stringify(params);
    const cached = cacheGet(cacheKey);
    if (cached && !cached.stale) {
      const cachedResult = cached.value;
      return json({ ok: true, data: cachedResult.payload, provider: cachedResult.upstream?.label || 'GD Studio', endpoint: cachedResult.upstream?.api || UPSTREAM_API, failedOver: !!cachedResult.failedOver, cached: true, stale: false });
    }

    try {
      const result = await requestProvider(params, { retries: 0, rateRequest: request });
      const ttl = action === 'search' ? SEARCH_CACHE_MS : PLAY_URL_CACHE_MS;
      const staleMs = action === 'search' ? SEARCH_STALE_MS : 0;
      cacheSet(cacheKey, { payload: result.data, upstream: result.upstream, failedOver: result.failedOver }, ttl, staleMs);
      const headers = action === 'search' ? { 'Cache-Control': 'public, s-maxage=90, stale-while-revalidate=300' } : { 'Cache-Control': 'no-store' };
      return json({ ok: true, data: result.data, provider: result.upstream?.label || 'GD Studio', endpoint: result.upstream?.api || UPSTREAM_API, failedOver: !!result.failedOver, cached: false, stale: false }, 200, headers);
    } catch (error) {
      // Search metadata can safely fall back to a recent cached result. Never do
      // this for playback URLs because signed stream links expire quickly.
      const stale = action === 'search' ? cacheGet(cacheKey, { allowStale: true }) : null;
      if (stale?.stale) {
        const value = stale.value;
        return json({ ok: true, data: value.payload, provider: value.upstream?.label || 'GD Studio（最近缓存）', endpoint: value.upstream?.api || UPSTREAM_API, failedOver: !!value.failedOver, cached: true, stale: true, warning: '音乐源暂时不可用，当前显示最近一次成功的搜索结果；播放时会重新获取实时音源。' });
      }
      const status = Number(error.status || 502);
      return json({
        error: error.message || 'GD Studio 音乐服务暂时不可用',
        provider: 'GD Studio',
        upstreamStatus: status,
        tried: error.upstreamFailures || [],
      }, status);
    }
  },
};

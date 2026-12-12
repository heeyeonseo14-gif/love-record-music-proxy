const UPSTREAM_API = 'https://music-api.gdstudio.xyz/api.php';
const PROVIDER_SITE = 'https://music.gdstudio.xyz/';
const ALLOWED_SOURCES = new Set(['netease', 'joox', 'bilibili']);
const ALLOWED_BITRATES = new Set([128, 192, 320, 740, 999]);
const CACHE = new Map();
const RATE = new Map();
const CACHE_LIMIT = 160;
const MAX_REQUESTS_PER_IP_PER_5M = 44;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MS = 5 * 60 * 1000;
// Play URLs can be signed and expire. Keep them only briefly; never reuse a stale 10-minute link.
const PLAY_URL_CACHE_MS = 20 * 1000;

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

function cacheGet(key) {
  const entry = CACHE.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    CACHE.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value, ttlMs) {
  if (CACHE.size >= CACHE_LIMIT) {
    const first = CACHE.keys().next().value;
    if (first) CACHE.delete(first);
  }
  CACHE.set(key, { value, expiresAt: Date.now() + ttlMs });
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

async function requestProvider(params, { timeoutMs = 14000, retries = 1 } = {}) {
  const url = new URL(UPSTREAM_API);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Origin': 'https://music.gdstudio.xyz',
          'Referer': PROVIDER_SITE,
          'X-Requested-With': 'XMLHttpRequest',
        },
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`GD Studio 上游 HTTP ${response.status}${text ? `：${text.replace(/\s+/g, ' ').slice(0, 180)}` : ''}`);
        error.status = response.status;
        error.retryAfter = response.headers.get('retry-after');
        throw error;
      }
      return { data: parseProviderBody(text), status: response.status };
    } catch (error) {
      if (error.name === 'AbortError') {
        lastError = new Error('GD Studio 上游请求超时');
        lastError.status = 504;
      } else {
        lastError = error;
      }
      const status = Number(lastError.status || 0);
      const canRetry = attempt < retries && [0, 502, 503, 504].includes(status);
      if (!canRetry) break;
      await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('GD Studio 上游请求失败');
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
        version: '1.2.0',
        provider: 'GD Studio',
        upstream: UPSTREAM_API,
        apiMode: 'vercel-fetch-web-standard',
        cache: { searchSeconds: SEARCH_CACHE_MS / 1000, playUrlSeconds: PLAY_URL_CACHE_MS / 1000 },
      });
    }

    if (action === 'diagnose') {
      // Diagnose both halves of the pipeline: search results and a real play-URL lookup.
      if (!checkRateLimit(request, 4)) {
        return json({ ok: false, error: '请求过于频繁，请稍后再试。' }, 429);
      }
      try {
        const search = await requestProvider({
          types: 'search', source: 'netease', name: 'First Snow', count: 3, pages: 1,
        }, { retries: 1 });
        const rows = extractRows(search.data);
        let playback = { checked: false, available: false, message: '搜索接口已响应，但没有可用于测试播放的曲目' };
        if (rows.length) {
          const first = rows[0];
          const id = String(first.id ?? first.track_id ?? first.song_id ?? '').trim();
          if (id) {
            playback.checked = true;
            try {
              const resolved = await requestProvider({
                types: 'url', source: String(first.source || 'netease'), id, br: 320,
              }, { retries: 1 });
              playback.available = !!extractPlayableUrl(resolved.data);
              playback.message = playback.available ? '已成功取得歌曲播放地址' : '搜索成功，但上游没有返回有效播放地址';
            } catch (error) {
              playback.message = error.message || '播放地址解析失败';
            }
          }
        }
        return json({
          ok: true,
          upstreamSearchReachable: true,
          upstreamStatus: search.status,
          resultCount: rows.length,
          playback,
          upstream: new URL(UPSTREAM_API).host,
        });
      } catch (error) {
        const status = Number(error.status || 502);
        return json({ ok: false, upstream: new URL(UPSTREAM_API).host, error: error.message }, status);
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
    if (cached !== null) return json({ ok: true, data: cached, cached: true });

    if (!checkRateLimit(request)) {
      return json({ error: '请求过于频繁。GD Studio 公布的限制为 5 分钟内不超过 50 次，请稍后重试。' }, 429);
    }

    try {
      const result = await requestProvider(params, { retries: 1 });
      const ttl = action === 'search' ? SEARCH_CACHE_MS : PLAY_URL_CACHE_MS;
      cacheSet(cacheKey, result.data, ttl);
      return json({ ok: true, data: result.data, provider: 'music-api.gdstudio.xyz', cached: false });
    } catch (error) {
      const status = Number(error.status || 502);
      return json({
        error: error.message || 'GD Studio 音乐服务暂时不可用',
        provider: 'music-api.gdstudio.xyz',
        upstreamStatus: status,
      }, status);
    }
  },
};

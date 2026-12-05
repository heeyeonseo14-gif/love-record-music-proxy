const UPSTREAM_API = 'https://music-api.gdstudio.xyz/api.php';
const ALLOWED_SOURCES = new Set(['netease', 'joox', 'bilibili']);
const ALLOWED_BITRATES = new Set([128, 192, 320, 740, 999]);
const CACHE = new Map();
const RATE = new Map();
const CACHE_LIMIT = 160;
const MAX_REQUESTS_PER_IP_PER_5M = 44;
const RATE_WINDOW_MS = 5 * 60 * 1000;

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

function checkRateLimit(request) {
  const forwarded = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
  const ip = forwarded.split(',')[0].trim().slice(0, 80);
  const now = Date.now();
  const recent = (RATE.get(ip) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (recent.length >= MAX_REQUESTS_PER_IP_PER_5M) return false;
  recent.push(now);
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
  if (data && typeof data === 'object' && !Array.isArray(data) && data.detail) {
    throw new Error(String(data.detail));
  }
  return data;
}

async function requestProvider(params, { timeoutMs = 12000, retries = 1 } = {}) {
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
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`GD Studio 上游 HTTP ${response.status}${text ? `：${text.replace(/\\s+/g, ' ').slice(0, 180)}` : ''}`);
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
        provider: 'GD Studio',
        upstream: UPSTREAM_API,
        apiMode: 'documented-public-get-api',
        signature: false,
      });
    }

    if (action === 'diagnose') {
      if (!checkRateLimit(request)) {
        return json({ ok: false, error: '请求过于频繁，请稍后再试。' }, 429);
      }
      try {
        // A valid empty array is a successful API response; it means the
        // endpoint is reachable even when that keyword has no matching songs.
        const result = await requestProvider({
          types: 'search', source: 'netease', name: 'Turning Page', count: 1, pages: 1,
        }, { retries: 1 });
        const rows = Array.isArray(result.data) ? result.data : [];
        return json({
          ok: true,
          upstreamStatus: result.status,
          upstream: new URL(UPSTREAM_API).host,
          reachable: true,
          resultCount: rows.length,
          note: rows.length ? '上游搜索正常' : '上游已响应，但该诊断关键词没有匹配结果',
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
      const ttl = action === 'search' ? 5 * 60 * 1000 : 10 * 60 * 1000;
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

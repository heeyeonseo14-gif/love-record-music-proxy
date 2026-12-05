import { createHash } from 'node:crypto';

const API_VERSION = '2026.09.25';
const HOSTS = ['music.gdstudio.xyz', 'music.gdstudio.org'];
const ALLOWED_SOURCES = new Set(['netease', 'joox', 'bilibili']);
const CACHE = new Map();
const TIME_CACHE = new Map();
const RATE = new Map();
const CACHE_LIMIT = 120;
const MAX_REQUESTS_PER_IP_PER_5M = 42;
const RATE_WINDOW_MS = 5 * 60 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
  'Vary': 'Origin',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function jsEncodeURIComponent(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function normalizeVersion(version) {
  return String(version).split('.').map(part => part.length === 1 ? '0' + part : part).join('');
}

function signature(payload, serverTime, host) {
  const timePrefix = String(serverTime).slice(0, 9);
  const signedText = `${timePrefix}|${host}|${normalizeVersion(API_VERSION)}|${payload}`;
  return createHash('md5').update(signedText, 'utf8').digest('hex').slice(-8).toUpperCase();
}

function providerHeaders(host) {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'Referer': `https://${host}/`,
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Origin': `https://${host}`,
  };
}

async function fetchText(url, headers, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: 'GET', headers, signal: controller.signal, cache: 'no-store' });
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}${text ? ': ' + text.slice(0, 180) : ''}`);
      error.status = response.status;
      throw error;
    }
    return text.trim();
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('GD Studio 请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getServerTime(host) {
  const cached = TIME_CACHE.get(host);
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  let serverTime;
  try {
    const text = await fetchText(`https://${host}/time`, providerHeaders(host), 8000);
    const match = text.match(/^\s*(\d{9,16})\s*$/) || text.match(/(\d{10,13})/);
    if (!match) throw new Error('GD Studio 时间接口返回格式异常');
    serverTime = match[1];
  } catch (error) {
    // Match the current community client fallback: use local epoch time only
    // when the provider's /time endpoint itself is unavailable.
    serverTime = String(Math.floor(Date.now() / 1000));
  }
  TIME_CACHE.set(host, { value: serverTime, at: Date.now() });
  return serverTime;
}

function cacheGet(key) {
  const entry = CACHE.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) { CACHE.delete(key); return null; }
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

async function requestGdStudio({ action, source, name, id, count, pages, br }) {
  const payload = action === 'search' ? name : id;
  const params = action === 'search'
    ? { types: 'search', source, name, count: String(count || 20), pages: String(pages || 1) }
    : { types: 'url', source, id, br: String(br || 320) };
  const encodedPayload = jsEncodeURIComponent(payload);
  const errors = [];

  for (const host of HOSTS) {
    try {
      const time = await getServerTime(host);
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) query.set(key, String(value));
      query.set('s', signature(encodedPayload, time, host));
      const url = `https://${host}/api.php?${query.toString()}`;
      const raw = await fetchText(url, providerHeaders(host), 12000);
      let data;
      try { data = JSON.parse(raw); }
      catch {
        if (/^https?:\/\//i.test(raw)) data = { url: raw };
        else throw new Error('GD Studio 返回的数据格式无法识别');
      }
      if (data && typeof data === 'object' && data.detail && !Array.isArray(data)) {
        throw new Error(String(data.detail));
      }
      return { data, host };
    } catch (error) {
      errors.push(`${host}: ${error.message}`);
    }
  }
  const error = new Error(errors.join('；') || 'GD Studio 两个站点均不可用');
  error.status = 502;
  throw error;
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return json({ error: '仅支持 GET 请求' }, 405);

    const url = new URL(request.url);
    const action = String(url.searchParams.get('action') || '').toLowerCase();
    if (action === 'health') return json({ ok: true, service: 'LOVE RECORD Music Proxy', provider: 'GD Studio', apiVersion: API_VERSION });
    if (!['search', 'url'].includes(action)) return json({ error: 'action 必须是 search 或 url' }, 400);

    const source = String(url.searchParams.get('source') || 'netease').toLowerCase();
    if (!ALLOWED_SOURCES.has(source)) return json({ error: '当前仅开放网易云、JOOX 和哔哩哔哩来源' }, 400);

    const name = String(url.searchParams.get('name') || '').trim().slice(0, 120);
    const id = String(url.searchParams.get('id') || '').trim().slice(0, 180);
    if (action === 'search' && !name) return json({ error: '缺少搜索关键词 name' }, 400);
    if (action === 'url' && !id) return json({ error: '缺少歌曲编号 id' }, 400);
    if (action === 'search' && !/^[\p{L}\p{N}\p{P}\p{S}\s]+$/u.test(name)) return json({ error: '搜索关键词包含不支持的字符' }, 400);

    const params = {
      action, source, name, id,
      count: Math.max(1, Math.min(30, Number(url.searchParams.get('count') || 20))),
      pages: Math.max(1, Math.min(20, Number(url.searchParams.get('pages') || 1))),
      br: [128, 192, 320, 740, 999].includes(Number(url.searchParams.get('br'))) ? Number(url.searchParams.get('br')) : 320,
    };
    const cacheKey = JSON.stringify(params);
    const cached = cacheGet(cacheKey);
    if (cached) return json({ ok: true, data: cached, cached: true });
    if (!checkRateLimit(request)) return json({ error: '音乐请求太频繁，请稍后再试（代理已进行限流保护）' }, 429);

    try {
      const result = await requestGdStudio(params);
      const ttl = action === 'search' ? 3 * 60 * 1000 : 15 * 60 * 1000;
      cacheSet(cacheKey, result.data, ttl);
      return json({ ok: true, data: result.data, provider: result.host, cached: false });
    } catch (error) {
      return json({ error: error.message || '上游音乐服务暂时不可用' }, 502);
    }
  },
};

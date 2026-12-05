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

function gdStudioMd5(message) {
  // GD Studio's client uses a custom MD5 table. It is intentionally not
  // identical to Node's built-in MD5 constants (notably 0xFCFEA3F8).
  const input = Buffer.from(String(message), 'utf8');
  const bitLength = BigInt(input.length) * 8n;
  let paddedLength = input.length + 1;
  while (paddedLength % 64 !== 56) paddedLength++;
  const data = Buffer.alloc(paddedLength + 8);
  input.copy(data, 0);
  data[input.length] = 0x80;
  data.writeBigUInt64LE(bitLength, paddedLength);

  const shifts = [
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21
  ];
  const table = [
    0xD76AA478,0xE8C7B756,0x242070DB,0xC1BDCEEE,0xF57C0FAF,0x4787C62A,0xA8304613,0xFD469501,
    0x698098D8,0x8B44F7AF,0xFFFF5BB1,0x895CD7BE,0x6B901122,0xFD987193,0xA679438E,0x49B40821,
    0xF61E2562,0xC040B340,0x265E5A51,0xE9B6C7AA,0xD62F105D,0x02441453,0xD8A1E681,0xE7D3FBC8,
    0x21E1CDE6,0xC33707D6,0xF4D50D87,0x455A14ED,0xA9E3E905,0xFCFEA3F8,0x676F02D9,0x8D2A4C8A,
    0xFFFA3942,0x8771F681,0x6D9D6122,0xFDE5380C,0xA4BEEA44,0x4BDECFA9,0xF6BB4B60,0xBEBFBC70,
    0x289B7EC6,0xEAA127FA,0xD4EF3085,0x04881D05,0xD9D4D039,0xE6DB99E5,0x1FA27CF8,0xC4AC5665,
    0xF4292244,0x432AFF97,0xAB9423A7,0xFC93A039,0x655B59C3,0x8F0CCC92,0xFFEFF47D,0x85845DD1,
    0x6FA87E4F,0xFE2CE6E0,0xA3014314,0x4E0811A1,0xF7537E82,0xBD3AF235,0x2AD7D2BB,0xEB86D391
  ];
  const leftRotate = (x, amount) => ((x << amount) | (x >>> (32 - amount))) >>> 0;
  let a0=0x67452301, b0=0xEFCDAB89, c0=0x98BADCFE, d0=0x10325476;
  for (let offset=0; offset<data.length; offset+=64) {
    const words = new Uint32Array(16);
    for (let i=0;i<16;i++) words[i]=data.readUInt32LE(offset+i*4);
    let a=a0,b=b0,c=c0,d=d0;
    for (let i=0;i<64;i++) {
      let f,g;
      if (i<16) { f=(b&c)|((~b)&d); g=i; }
      else if (i<32) { f=(d&b)|(c&(~d)); g=(5*i+1)%16; }
      else if (i<48) { f=b^c^d; g=(3*i+5)%16; }
      else { f=c^(b|(~d)); g=(7*i)%16; }
      f=(f+a+table[i]+words[g])>>>0;
      const next=(b+leftRotate(f,shifts[i]))>>>0;
      a=d; d=c; c=b; b=next;
    }
    a0=(a0+a)>>>0; b0=(b0+b)>>>0; c0=(c0+c)>>>0; d0=(d0+d)>>>0;
  }
  const out=Buffer.alloc(16);
  out.writeUInt32LE(a0,0); out.writeUInt32LE(b0,4);
  out.writeUInt32LE(c0,8); out.writeUInt32LE(d0,12);
  return out.toString('hex');
}

function signature(payload, serverTime, host) {
  const timePrefix = String(serverTime).slice(0, 9);
  const signedText = `${timePrefix}|${host}|${normalizeVersion(API_VERSION)}|${payload}`;
  return gdStudioMd5(signedText).slice(-8).toUpperCase();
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
    if (action === 'health') return json({ ok: true, service: 'LOVE RECORD Music Proxy', provider: 'GD Studio', apiVersion: API_VERSION, signer: 'GD Studio custom MD5' });
    if (action === 'diagnose') {
      try {
        const result = await requestGdStudio({ action: 'search', source: 'netease', name: 'Turning Page', count: 5, pages: 1 });
        const rows = Array.isArray(result.data) ? result.data : [];
        return json({ ok: true, upstream: result.host, searchResultCount: rows.length, sample: rows.slice(0, 2).map(x => ({ name: x.name || x.title || '', artist: x.artist || [] })) });
      } catch (error) {
        return json({ ok: false, error: error.message || '上游诊断失败' }, 502);
      }
    }
    if (!['search', 'url'].includes(action)) return json({ error: 'action 必须是 search、url 或 diagnose' }, 400);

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

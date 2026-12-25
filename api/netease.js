import { createCipheriv, randomBytes } from 'node:crypto';

// Additive LOVE RECORD NetEase account endpoint.
// This file is intentionally standalone: it does not import or modify api/music.js
// and it does not require a package.json dependency.

const NCM_ORIGIN = 'https://music.163.com';
const NCM_REFERER = 'https://music.163.com/';
const WEAPI_NONCE = '0CoJUm6Qyw8W8jud';
const WEAPI_IV = '0102030405060708';
const WEAPI_PUBKEY = '010001';
const WEAPI_MODULUS = '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store, private, max-age=0',
  'Pragma': 'no-cache',
  'Vary': 'Origin',
};

const rateStore = new Map();
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMITS = {
  'qr-key': 8,
  'qr-create': 12,
  'qr-check': 140,
  'login-status': 36,
  'user-account': 36,
  likelist: 24,
  'song-detail': 36,
  'song-url-v1': 48,
  'song-url': 48,
};

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function cleanCookie(value) {
  if (!value) return '';
  const parts = Array.isArray(value) ? value : String(value).split(';');
  const ignored = new Set(['path', 'expires', 'max-age', 'samesite', 'httponly', 'secure', 'domain', 'priority', 'partitioned']);
  return parts.map(part => String(part).trim())
    .filter(part => /^[^=;\s]+=/.test(part) && !ignored.has(part.split('=', 1)[0].trim().toLowerCase()))
    .join('; ');
}

function cookieMap(value) {
  const map = new Map();
  for (const item of cleanCookie(value).split(';')) {
    const at = item.indexOf('=');
    if (at > 0) map.set(item.slice(0, at).trim(), item.slice(at + 1).trim());
  }
  return map;
}

function mergeCookies(...values) {
  const merged = new Map();
  for (const value of values) {
    for (const [name, content] of cookieMap(value)) merged.set(name, content);
  }
  return [...merged].map(([name, content]) => `${name}=${content}`).join('; ');
}

function defaultCookie() {
  const id = randomBytes(16).toString('hex');
  const now = Date.now();
  return [
    'os=pc',
    'appver=8.10.05',
    'channel=netease',
    '__remember_me=true',
    `_ntes_nuid=${id}`,
    `_ntes_nnid=${id},${now}`,
  ].join('; ');
}

function randomSecretKey() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = randomBytes(16);
  return Array.from(bytes, byte => chars[byte % chars.length]).join('');
}

function aesEncrypt(text, key) {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key, 'utf8'), Buffer.from(WEAPI_IV, 'utf8'));
  return Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]).toString('base64');
}

function modPow(base, exponent, modulus) {
  let result = 1n;
  let value = base % modulus;
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus;
    power >>= 1n;
    value = (value * value) % modulus;
  }
  return result;
}

function rsaEncrypt(secretKey) {
  const reversed = secretKey.split('').reverse().join('');
  const text = BigInt(`0x${Buffer.from(reversed, 'utf8').toString('hex')}`);
  const encrypted = modPow(text, BigInt(`0x${WEAPI_PUBKEY}`), BigInt(`0x${WEAPI_MODULUS}`));
  return encrypted.toString(16).padStart(256, '0');
}

function encryptWeApi(payload) {
  const secretKey = randomSecretKey();
  const first = aesEncrypt(JSON.stringify(payload), WEAPI_NONCE);
  const params = aesEncrypt(first, secretKey);
  return { params, encSecKey: rsaEncrypt(secretKey) };
}

function csrfFromCookie(cookie) {
  return cookieMap(cookie).get('__csrf') || '';
}

function checkRateLimit(request, action) {
  const forwarded = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
  const ip = forwarded.split(',')[0].trim().slice(0, 80);
  const key = `${ip}:${action}`;
  const now = Date.now();
  const history = (rateStore.get(key) || []).filter(time => now - time < RATE_WINDOW_MS);
  const limit = RATE_LIMITS[action] || 30;
  if (history.length >= limit) return false;
  history.push(now);
  rateStore.set(key, history);
  return true;
}

async function ncmPost(path, data, cookie = '') {
  const activeCookie = mergeCookies(defaultCookie(), cookie);
  const csrf = csrfFromCookie(activeCookie);
  const payload = { ...data, csrf_token: csrf };
  const encrypted = encryptWeApi(payload);
  const url = `${NCM_ORIGIN}/weapi${path}?csrf_token=${encodeURIComponent(csrf)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Origin': NCM_ORIGIN,
        'Referer': NCM_REFERER,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Cookie': activeCookie,
      },
      body: new URLSearchParams(encrypted).toString(),
    });
    const text = await response.text();
    let dataOut;
    try { dataOut = JSON.parse(text); }
    catch { throw new Error(`网易云返回了非 JSON 内容（HTTP ${response.status}）`); }
    if (!response.ok) throw new Error(`网易云上游 HTTP ${response.status}`);

    let responseCookies = [];
    if (typeof response.headers.getSetCookie === 'function') {
      responseCookies = response.headers.getSetCookie();
    } else {
      const one = response.headers.get('set-cookie');
      if (one) responseCookies = [one];
    }
    const cookieFromBody = typeof dataOut.cookie === 'string' ? dataOut.cookie : '';
    const nextCookie = mergeCookies(activeCookie, responseCookies, cookieFromBody);
    return { data: dataOut, cookie: nextCookie };
  } finally {
    clearTimeout(timer);
  }
}

function getRows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.songs)) return payload.songs;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.result?.songs)) return payload.result.songs;
  return [];
}

async function resolveViaExistingMusicProxy(request, id, br) {
  const target = new URL('/api/music', request.url);
  target.searchParams.set('action', 'url');
  target.searchParams.set('source', 'netease');
  target.searchParams.set('id', id);
  target.searchParams.set('br', String(br));
  const response = await fetch(target, { method: 'GET', cache: 'no-store' });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); }
  catch { throw new Error(`现有音乐代理没有返回 JSON（HTTP ${response.status}）`); }
  if (!response.ok) throw new Error(payload?.error || `现有音乐代理 HTTP ${response.status}`);
  const value = payload?.data?.url || payload?.data?.data?.url || payload?.data?.music_url || '';
  if (!/^https?:\/\//i.test(String(value))) throw new Error('现有音乐代理没有返回可播放音源');
  return { ok: true, data: [{ id, url: value, br: Number(payload?.data?.br || br) }] };
}

async function route(request, body) {
  const action = String(body.action || '').trim();
  if (!RATE_LIMITS[action]) return json({ code: 400, message: '不支持的网易云操作' }, 400);
  if (!checkRateLimit(request, action)) return json({ code: 429, message: '网易云接口请求过于频繁，请稍后再试' }, 429);

  const cookie = cleanCookie(body.cookie || '');
  try {
    if (action === 'qr-key') {
      const result = await ncmPost('/login/qrcode/unikey', { type: 3 }, cookie);
      const key = result.data?.unikey || result.data?.data?.unikey || '';
      if (!key) return json({ ...result.data, __lrCookie: result.cookie, message: result.data?.message || '网易云没有返回二维码 Key' }, 502);
      return json({ ...result.data, unikey: key, data: { ...(result.data.data || {}), unikey: key }, __lrCookie: result.cookie });
    }

    if (action === 'qr-create') {
      const key = String(body.key || '').trim();
      if (!/^[a-zA-Z0-9_-]{8,160}$/.test(key)) return json({ code: 400, message: '二维码 Key 无效' }, 400);
      const qrurl = `${NCM_ORIGIN}/login?codekey=${encodeURIComponent(key)}`;
      return json({ code: 200, qrurl, url: qrurl, data: { code: 200, qrurl, url: qrurl } });
    }

    if (action === 'qr-check') {
      const key = String(body.key || '').trim();
      if (!key) return json({ code: 400, message: '缺少二维码 Key' }, 400);
      const result = await ncmPost('/login/qrcode/client/login', { type: 3, key }, cookie);
      const code = Number(result.data?.code || result.data?.data?.code || 0);
      const returnedCookie = cleanCookie(result.data?.cookie || result.cookie || '');
      return json({ ...result.data, code, cookie: code === 803 ? returnedCookie : '', __lrCookie: returnedCookie });
    }

    if (action === 'login-status' || action === 'user-account') {
      const paths = action === 'login-status'
        ? ['/w/nuser/account/get', '/nuser/account/get']
        : ['/nuser/account/get', '/w/nuser/account/get'];
      let last;
      for (const path of paths) {
        const result = await ncmPost(path, {}, cookie);
        last = result.data;
        if (last?.profile || last?.account) return json({ ...last, __lrCookie: result.cookie });
      }
      return json({ ...(last || { code: 301, message: '网易云登录状态无效' }) }, Number(last?.code) === 301 ? 401 : 502);
    }

    if (action === 'likelist') {
      const uid = String(body.uid || '').trim();
      if (!/^\d+$/.test(uid)) return json({ code: 400, message: '用户 ID 无效' }, 400);
      const result = await ncmPost('/song/like/get', { uid, limit: 1000, offset: 0 }, cookie);
      const ids = Array.isArray(result.data?.ids) ? result.data.ids : (Array.isArray(result.data?.data?.ids) ? result.data.data.ids : []);
      return json({ ...result.data, ids, data: { ...(result.data.data || {}), ids }, __lrCookie: result.cookie });
    }

    if (action === 'song-detail') {
      const ids = String(body.ids || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x)).slice(0, 100);
      if (!ids.length) return json({ code: 400, message: '歌曲 ID 无效' }, 400);
      const encoded = JSON.stringify(ids.map(id => ({ id: Number(id) })));
      const result = await ncmPost('/v3/song/detail', { c: encoded, ids: JSON.stringify(ids.map(Number)) }, cookie);
      return json({ ...result.data, __lrCookie: result.cookie });
    }

    if (action === 'song-url-v1' || action === 'song-url') {
      const id = String(body.id || '').trim();
      if (!/^\d+$/.test(id)) return json({ code: 400, message: '歌曲 ID 无效' }, 400);
      const br = action === 'song-url' ? Number(body.br || 320000) : 320;
      const result = await resolveViaExistingMusicProxy(request, id, br);
      return json(result);
    }

    return json({ code: 400, message: '不支持的网易云操作' }, 400);
  } catch (error) {
    // Never log or echo the cookie: it is a live account credential.
    const message = error?.name === 'AbortError'
      ? '连接网易云超时，请稍后重试'
      : String(error?.message || '网易云请求失败').slice(0, 240);
    return json({ code: 502, message }, 502);
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return json({ code: 405, message: 'Method Not Allowed：请使用 POST' }, 405);
    let body;
    try { body = await request.json(); }
    catch { return json({ code: 400, message: '请求内容必须是 JSON' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ code: 400, message: '请求内容格式无效' }, 400);
    return route(request, body);
  },
};

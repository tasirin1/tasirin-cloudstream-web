'use strict';

// MovieBox lewat API mobile BFF (wefeed-mobile-bff), ditulis ulang persis
// provider Android MovieBoxProvider.kt: tiap request ditandatangani
// x-client-token + x-tr-signature (HMAC-MD5) + x-client-info, token anonim
// dari header x-user (bootstrap visitor-login), sumber dari play-info/v2
// (+ signCookie), webPlay H5 hanya fallback series. Label dub Indonesia
// tetap di urutan paling atas.
//
// Catatan jujur: API mobile bisa menolak IP server/datacenter (region),
// jadi jalur ini terbukti di HP pengguna, belum tentu di Koyeb.

const crypto = require('crypto');
const dns = require('dns');
const { AsyncLocalStorage } = require('async_hooks');
const { Agent, ProxyAgent, fetch: undiciFetch } = require('undici');

// --- Keamanan fetch upstream: hanya https host publik port standar,
// DNS dipaku saat koneksi (anti rebinding), body dibatasi.
function is6to4Private(host) {
  // 2002:XXXX:YYYY:: membungkus IPv4 XXXX:YYYY; publik tetap boleh.
  const m = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/.exec(host);
  if (!m) return false;
  const a = parseInt(m[1], 16); const b = parseInt(m[2], 16);
  return isPrivateHost(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
}
function ipv6Groups(host) {
  let h = host;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const hi = ((Number(v4[1]) << 8) | Number(v4[2])).toString(16);
    const lo = ((Number(v4[3]) << 8) | Number(v4[4])).toString(16);
    h = `${h.slice(0, v4.index)}${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const groups = [...left,
    ...Array(8 - left.length - right.length).fill('0'), ...right]
    .map((x) => parseInt(x || '0', 16));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g))
    ? groups : null;
}
function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local')) return true;
  if (host.includes(':')) {
    const g = ipv6Groups(host);
    if (!g) return true;
    const [a, b, c] = g;
    return g.slice(0, 6).every((x) => x === 0) ||
      (a === 0 && b === 0 && c === 0 && g[3] === 0 && g[4] === 0 &&
        g[5] === 0xffff) ||
      (a === 0x64 && b === 0xff9b) ||
      (a === 0x100 && b === 0 && c === 0 && g[3] === 0) ||
      (a === 0x2001 && b === 0) ||
      (a === 0x2001 && (b & 0xfff0) === 0x10) ||
      (a === 0x2001 && (b & 0xfff0) === 0x20) ||
      (a === 0x2001 && b === 0xdb8) ||
      a === 0x2002 ||
      (a & 0xfe00) === 0xfc00 ||
      (a & 0xffc0) === 0xfe80 ||
      (a & 0xff00) === 0xff00;
  }
  return /^(0\.|127\.|10\.|192\.168\.|169\.254\.|192\.0\.0\.|192\.31\.196\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^(22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(host) ||
    /^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|198\.1[89]\.|192\.88\.99\.)/.test(host) ||
    /^\d+$/.test(host);
}

const deadlineStore = new AsyncLocalStorage();
const deadlineExpired = () => {
  const deadline = deadlineStore.getStore();
  return Boolean(deadline && Date.now() >= deadline);
};
function withDeadline(ms, fn) {
  // Deadline luar (mis. sources 45 dtk) tetap menang, tidak diperpanjang.
  return deadlineStore.getStore() ? fn() : deadlineStore.run(Date.now() + ms, fn);
}
async function lookupWithTimeout(host, ms = 3000, signal = null) {
  const deadline = deadlineStore.getStore();
  const budget = deadline ? Math.min(ms, deadline - Date.now()) : ms;
  if (budget <= 0) throw new Error('deadline upstream habis');
  if (signal && signal.aborted) throw new Error('permintaan dibatalkan');
  let timer; let onAbort;
  try {
    return await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS upstream timeout')), budget);
        if (signal) {
          onAbort = () => reject(new Error('permintaan dibatalkan'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
async function assertPublicHttps(value, signal = null) {
  const target = new URL(value);
  if (target.protocol !== 'https:' || target.username || target.password ||
      (target.port && target.port !== '443') ||
      isPrivateHost(target.hostname)) {
    throw new Error('host upstream tidak diizinkan');
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (!/^[\d.]+$/.test(host) && !host.includes(':')) {
    const records = await lookupWithTimeout(host, 3000, signal);
    if (!records.length || records.some((r) => isPrivateHost(r.address))) {
      throw new Error('host upstream tidak diizinkan');
    }
  }
  return target;
}
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const host = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isPrivateHost(host)) { callback(new Error('host tidak diizinkan')); return; }
  let settled = false;
  const done = (err, ...args) => {
    if (settled) return; settled = true; clearTimeout(timer); callback(err, ...args);
  };
  const timer = setTimeout(() => done(new Error('DNS upstream timeout')), 3000);
  dns.lookup(host, { all: true, verbatim: true }, (err, records) => {
    if (err) { done(err); return; }
    if (!records.length || records.some((r) => isPrivateHost(r.address))) {
      done(new Error('host tidak diizinkan')); return;
    }
    if (options && options.all) done(null, records);
    else done(null, records[0].address, records[0].family);
  });
}
const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } });
// WARP opt-in pemilik: API MovieBox keluar lewat proxy lokal supaya
// IP-nya bukan datacenter. Host tetap divalidasi allowlist +
// assertPublicHttps sebelum request; proxy hanya jalur keluar.
const warpDispatcher = process.env.WARP_PROXY
  ? new ProxyAgent(process.env.WARP_PROXY) : null;
// fetchGuarded hanya untuk API MovieBox/player: redirect (dan URL
// awal) ke host publik lain ditolak per hop, bukan diikuti sebagai
// proksi terbuka dengan header yang sudah disaring.
const MOVIEBOX_HOST_SUFFIXES = ['inmoviebox.com', 'aoneroom.com',
  'hakunaymatata.com', 'boxmovie.app', 'movieboxhd.net',
  'netfilm.world', 'movie-box.co', 'moviebox01.com'];
function isAllowedMovieboxHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (MOVIEBOX_HOST_SUFFIXES.some((sfx) =>
    host === sfx || host.endsWith(`.${sfx}`))) return true;
  return /(^|\.)moviebox\.(com|co|ph|net|co\.id|com\.id)$/.test(host) ||
    /(^|\.)movie-box\.(com|co|ph|net|co\.id|com\.id)$/.test(host);
}
async function fetchGuarded(url, options = {}) {
  let current = String(url);
  let headers = { ...(options.headers || {}) };
  let method = String(options.method || 'GET').toUpperCase();
  let body = options.body;
  for (let hop = 0; hop < 4; hop++) {
    if (!isAllowedMovieboxHost(new URL(current).hostname)) {
      throw new Error('host upstream tidak diizinkan');
    }
    await assertPublicHttps(current, options.signal);
    const deadline = deadlineStore.getStore();
    const signals = [options.signal].filter(Boolean);
    if (deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('deadline upstream habis');
      signals.push(AbortSignal.timeout(remaining));
    }
    const res = await undiciFetch(current, {
      ...options, method, body, headers, redirect: 'manual',
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      dispatcher: warpDispatcher || guardedDispatcher,
    });
    if (![301, 302, 303, 307, 308].includes(res.status) ||
        !res.headers.get('location')) return res;
    const next = new URL(res.headers.get('location'), current).href;
    await assertPublicHttps(next, options.signal);
    if (res.body) res.body.cancel().catch(() => {});
    const crossHost = new URL(next).hostname !== new URL(current).hostname;
    if (crossHost) {
      // Lintas host: kredensial, tanda tangan, info perangkat, mode,
      // dan body tidak ikut menyeberang ke host pihak ketiga,
      // termasuk redirect 307/308 yang biasanya mempertahankan body.
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
        !/^(authorization|proxy-authorization|cookie|x-user|x-tr-signature|x-client-token|x-client-info|x-client-build|x-client-status|x-play-mode|x-family-mode|x-content-mode|referer|origin|sec-.*)$/i
          .test(name)));
      if (method !== 'GET' && method !== 'HEAD') {
        method = 'GET'; body = undefined;
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
          !/^(content-type|content-length)$/i.test(name)));
      }
    }
    if (res.status === 303 ||
        ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'HEAD') method = 'GET';
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
        !/^(content-type|content-length)$/i.test(name)));
    }
    current = next;
  }
  throw new Error('upstream terlalu banyak redirect');
}
async function readTextCapped(response, limit = 2 * 1024 * 1024) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error('respons upstream terlalu besar');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJsonCapped(response, fallback = null) {
  try { return JSON.parse(await readTextCapped(response)); }
  catch { return fallback; }
}
// Allowlist header stream: hanya yang memang dibutuhkan CDN. Nama
// header arbitrer dari upstream (termasuk Proxy-Authorization dan
// x-forwarded-*) dibuang; header tanda tangan dibatasi pola x-sign*.
const STREAM_HEADER_ALLOW = /^(referer|cookie|origin|user-agent|accept|accept-language|range)$/i;
const STREAM_HEADER_SIGN = /^x-(sign|signature)[a-z0-9-]{0,40}$/i;
function sanitizeStreamHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (Object.keys(out).length >= 12) break;
    if (!STREAM_HEADER_ALLOW.test(name) && !STREAM_HEADER_SIGN.test(name)) continue;
    out[name] = String(value).replace(/[\r\n]/g, '').slice(0, 2000);
  }
  return out;
}

const WEB_HOST = 'https://movie-box.co';
const HOSTS = [
  'https://apig.inmoviebox.com',
  'https://apii.inmoviebox.com',
  'https://api.inmoviebox.com',
  'https://api7.aoneroom.com',
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api3.aoneroom.com',
];

// Kunci tanda tangan provider: base64 dari base64; decode kedua = kunci HMAC.
const KEY_DEFAULT_B64 = 'NzZpUmwwN3MweFNOOWpxbUVXQXQ3OUVCSlp1bElRSXNWNjRGWnIyTw==';

const MODEL = 'Pixel 8';
const UA =
  'com.community.oneroom/50020134 (Linux; U; Android 14; id_ID; ' + MODEL +
  '; Build/UD1A.230803.041; Cronet/145.0.7582.0)';

const DEVICE_ID = crypto.randomBytes(16).toString('hex');
const CLIENT_INFO = JSON.stringify({
  package_name: 'com.community.oneroom',
  version_name: '4.0.04.1112.03',
  version_code: 50020134,
  os: 'android',
  os_version: '14',
  device_id: DEVICE_ID,
  install_store: 'official',
  gaid: '1b2212c1-dadf-43c3-a0c8-bd6ce48ae22d',
  brand: 'Google',
  model: MODEL,
  system_language: 'id',
  net: 'NETWORK_WIFI',
  region: 'ID',
  timezone: 'Asia/Jakarta',
  sp_code: '',
});

const SECTIONS = [
  ['ranking:4809349160627587984', 'Trending'],
  ['ranking:5307082080063488480', 'Hollywood'],
  ['hororindo:Horror', 'Horor Indonesia'],
  ['ranking:8617025562613270856', 'Anime'],
  ['genre:Animation', 'Kartun'],
  ['genre:Action', 'Aksi'],
  ['genre:Comedy', 'Komedi'],
  ['genre:Romance', 'Romantis'],
  ['genre:Drama', 'Drama'],
  ['genre:Thriller', 'Thriller'],
  ['genre:Science Fiction', 'Sci-Fi'],
  ['genre:Fantasy', 'Fantasi'],
  ['genre:Crime', 'Kriminal'],
  ['genre:Mystery', 'Misteri'],
  ['genre:Adventure', 'Petualangan'],
  ['genre:Family', 'Keluarga'],
  ['genre:War', 'Perang'],
  ['genre:Western', 'Western'],
  ['genre:Documentary', 'Dokumenter'],
  ['genre:Horror', 'Horor'],
  ['country:Indonesia', 'Film Indonesia'],
  ['country:Korea', 'Drakor'],
  ['country:Japan', 'Jepang'],
  ['country:China', 'China'],
  ['country:India', 'Bollywood'],
  ['country:Thailand', 'Thailand'],
  ['genre:History', 'Sejarah'],
  ['genre:Biography', 'Biografi'],
  ['genre:Music', 'Musik'],
  ['genre:Sport', 'Olahraga'],
];

const bearers = { normal: '', adult: '' };
const bearerAt = { normal: 0, adult: 0 };
const tokenPromises = { normal: null, adult: null };
const tokenFailUntil = { normal: 0, adult: 0 };
const MOBILE_HOSTS = new Set(HOSTS.map((h) => new URL(h).hostname));
let regionBlockedUntil = 0;
let regionBlockedAdultUntil = 0;

// ------------------------------------------------------------------ signing

function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex');
}

// Token ekspor untuk klien browser H5 lama: format detik, dipertahankan
// apa adanya supaya /api/movie/client-token tidak berubah perilaku.
function clientToken() {
  const ts = Math.floor(Date.now() / 1000);
  const reversed = String(ts).split('').reverse().join('');
  return `${ts},${md5Hex(reversed)}`;
}

// Token API mobile provider: milidetik.
function xClientToken(ts) {
  return `${ts},${md5Hex(String(ts).split('').reverse().join(''))}`;
}

function canonicalUrl(url) {
  const uri = new URL(url);
  const names = [...new Set(uri.searchParams.keys())].sort();
  if (!names.length) return uri.pathname;
  const query = names.map((key) =>
    uri.searchParams.getAll(key).map((value) => `${key}=${value}`).join('&')
  ).join('&');
  return `${uri.pathname}?${query}`;
}

function canonicalString(method, accept, contentType, url, body, ts) {
  const bytes = body == null ? null : Buffer.from(body, 'utf8');
  const bodyHash = bytes ? md5Hex(bytes.subarray(0, Math.min(bytes.length, 102400))) : '';
  const bodyLength = bytes ? String(bytes.length) : '';
  return [
    method.toUpperCase(), accept, contentType, bodyLength,
    String(ts), bodyHash, canonicalUrl(url),
  ].join('\n');
}

function xTrSignature(method, accept, contentType, url, body, ts) {
  const canonical = canonicalString(method, accept, contentType, url, body, ts);
  const key = Buffer.from(Buffer.from(KEY_DEFAULT_B64, 'base64').toString('utf8'), 'base64');
  const sig = crypto.createHmac('md5', key).update(canonical, 'utf8').digest('base64');
  return `${ts}|2|${sig}`;
}

// ------------------------------------------------------------------ request

function setBearer(token, adult) {
  const value = typeof token === 'number' && Number.isFinite(token)
    ? String(token) : token;
  if (typeof value !== 'string' || !value || value.length > 4096 ||
      !/^[A-Za-z0-9._~+\/=-]+$/.test(value)) return;
  const mode = adult ? 'adult' : 'normal';
  bearers[mode] = value; bearerAt[mode] = Date.now();
}
function absorbToken(xUser, hostname, adult = false) {
  // Token hanya diterima dari host FINAL respons yang dikenal,
  // bukan host asal yang mungkin redirect ke host asing.
  if (!MOBILE_HOSTS.has(String(hostname || '').toLowerCase())) return;
  try { setBearer(JSON.parse(xUser).token, adult); } catch { /* abaikan */ }
}
function finalHostname(response, fallback) {
  try { return new URL(response.url).hostname.toLowerCase(); }
  catch { return String(fallback || '').toLowerCase(); }
}

function bearerExpired(mode) {
  const token = bearers[mode];
  if (!token) return true;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (Number.isFinite(payload.exp)) {
      return payload.exp * 1000 < Date.now() + 60000;
    }
  } catch { /* token opaque di bawah */ }
  // Token opaque/tanpa exp: cache TTL 10 menit, jangan bootstrap
  // ulang di tiap request.
  return Date.now() - bearerAt[mode] > 10 * 60 * 1000;
}

async function currentToken(adult = false, signal = null) {
  const mode = adult ? 'adult' : 'normal';
  if (bearers[mode] && bearerExpired(mode)) bearers[mode] = '';
  if (bearers[mode]) return bearers[mode];
  if (Date.now() < tokenFailUntil[mode]) return null;
  if (!tokenPromises[mode]) {
    // Bootstrap berjalan dengan deadline-nya sendiri (12 dtk), tidak
    // mewarisi deadline pemanggil pertama yang mungkin hampir habis.
    tokenPromises[mode] = deadlineStore.run(Date.now() + 12000, async () => {
      await request('/wefeed-mobile-bff/user-api/visitor-login',
        { method: 'POST', body: {}, bootstrap: true, adult }).catch(() => null);
      if (!bearers[mode]) {
        await request('/wefeed-mobile-bff/tab-operating?page=1&tabId=0&version=',
          { bootstrap: true, adult }).catch(() => null);
      }
      return Boolean(bearers[mode]);
    }).catch(() => false).finally(() => {
      tokenPromises[mode] = null;
      // Cooldown pendek saja: kegagalan sesaat tidak mematikan
      // satu mode 10 menit untuk semua request.
      if (!bearers[mode]) tokenFailUntil[mode] = Date.now() + 60000;
    });
  }
  const waiting = tokenPromises[mode];
  if (signal) {
    // Penunggu yang dibatalkan (raceAbort) berhenti menunggu;
    // bootstrap bersama tetap berbatas deadline-nya sendiri.
    await Promise.race([
      waiting,
      new Promise((_, reject) => {
        if (signal.aborted) reject(new Error('permintaan dibatalkan'));
        else signal.addEventListener('abort',
          () => reject(new Error('permintaan dibatalkan')), { once: true });
      }),
    ]);
  } else await waiting;
  return bearers[mode] || null;
}

async function request(pathWithQuery, { method = 'GET', body = null, bootstrap = false, adult = false, signal = null } = {}) {
  const accept = 'application/json';
  const contentType = body != null ? 'application/json; charset=utf-8' : 'application/json';
  const bodyText = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  let lastError = null;

  // Blokir region dipisah penuh per mode: jalur dewasa mana pun
  // (tab, search, bootstrap) yang ditolak region tidak boleh
  // meracuni katalog normal, dan sebaliknya.
  if (Date.now() < (adult ? regionBlockedAdultUntil : regionBlockedUntil)) {
    throw new Error('MovieBox: Service not available in current region');
  }
  let retryableAttempts = 0;
  for (const host of HOSTS) {
    if (signal && signal.aborted) throw new Error('permintaan dibatalkan');
    if (deadlineExpired()) throw new Error('deadline upstream habis');
    const url = host + pathWithQuery;
    const ts = Date.now();
    const headers = {
      'User-Agent': UA,
      Accept: accept,
      'Content-Type': contentType,
      Connection: 'keep-alive',
      'x-client-token': xClientToken(ts),
      'x-tr-signature': xTrSignature(method, accept, contentType, url, bodyText, ts),
      'x-client-info': CLIENT_INFO,
      'x-client-status': '0',
      'x-play-mode': '2',
      // Family Mode MovieBox: 1 = saring 18+ di server, 0 = mode dewasa.
      'X-Family-Mode': adult ? '0' : '1',
      'X-Content-Mode': adult ? '0' : '1',
      'x-client-build': '1790144723381916466.632cf3fe507b339bc757f117f85b4c4a',
    };
    let usedToken = '';
    if (!bootstrap) {
      usedToken = await currentToken(adult, signal) || '';
      if (usedToken) headers.Authorization = `Bearer ${usedToken}`;
    }

    let response;
    try {
      response = await fetchGuarded(url, {
        method,
        headers,
        body: bodyText == null ? undefined : bodyText,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(3000)])
          : AbortSignal.timeout(3000),
      });
    } catch (err) {
      if (signal && signal.aborted) throw new Error('permintaan dibatalkan');
      if (deadlineExpired()) throw new Error('deadline upstream habis');
      // Pesan error jaringan mentah tidak diteruskan ke pemanggil.
      // Error jaringan kena cap host yang sama dengan HTTP retryable:
      // satu request tidak memalu semua 9 host saat jaringan sakit.
      lastError = 'jaringan upstream gagal';
      if (++retryableAttempts >= 4) break;
      continue;
    }

    const finalHost = finalHostname(response, new URL(host).hostname);
    const xUser = response.headers.get('x-user');
    if (xUser) absorbToken(xUser, finalHost, adult);
    if (response.status === 401 && usedToken &&
        bearers[adult ? 'adult' : 'normal'] === usedToken) {
      bearers[adult ? 'adult' : 'normal'] = '';
    }

    if (response.status === 200) {
      const root = await readJsonCapped(response, {});
      const dataToken = root && root.data && root.data.token;
      if (MOBILE_HOSTS.has(finalHost)) setBearer(dataToken, adult);
      return root;
    }
    const text = await readTextCapped(response, 65536).catch(() => '');
    // Body error upstream hanya untuk deteksi region di sini,
    // tidak ikut ke pesan yang sampai ke pemanggil/log.
    lastError = `HTTP ${response.status}`;
    if (response.status === 403 && /not available in current region/i.test(text)) {
      // IP server di wilayah yang ditolak API mobile: semua host sama,
      // jangan bakar puluhan detik mencoba satu-satu tiap permintaan.
      if (adult) regionBlockedAdultUntil = Date.now() + 10 * 60 * 1000;
      else regionBlockedUntil = Date.now() + 10 * 60 * 1000;
      break;
    }
    if (![403, 407, 429, 500, 502, 503, 504].includes(response.status)) break;
    // Error yang sama dari host berurutan: cukup 4 host, jangan
    // memalu semua 9 host saat upstream sedang sakit.
    if (++retryableAttempts >= 4) break;
  }
  throw new Error(`MovieBox: ${lastError}`);
}

async function dataOf(pathWithQuery, options) {
  const root = await request(pathWithQuery, options);
  return (root && root.data) || null;
}

// Series streams live on the web H5 API, not on the signed mobile API.
// Di sini hanya fallback bila jalur mobile kosong.
async function webPlay(sid, se, ep, detailPath) {
  if (!detailPath) return null;
  const q = `subjectId=${encodeURIComponent(sid)}&se=${encodeURIComponent(se)}&ep=${encodeURIComponent(ep)}&detailPath=${encodeURIComponent(detailPath)}` +
    '&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
  let response;
  try {
    response = await fetchGuarded(`${WEB_HOST}/wefeed-h5api-bff/subject/play?${q}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36',
        Origin: WEB_HOST,
        Referer: `${WEB_HOST}/movies/${encodeURIComponent(detailPath)}?id=${encodeURIComponent(sid)}&type=/movie/detail&detailSe=&detailEp=&lang=en`,
        Accept: 'application/json',
        'x-client-info': '{"timezone":"Asia/Calcutta"}',
        'x-request-lang': 'en',
        'x-vip-restrict': '0',
        'x-no-high-risk-restrict': '0',
        'x-source': '',
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch { return null; }
  if (response.status !== 200) return null;
  const root = await readJsonCapped(response);
  return (root && root.data) || null;
}

// -------------------------------------------------------------------- parse

function subjectsOf(node) {
  if (!node) return [];
  const out = [];
  for (const key of ['subjectList', 'subjects', 'items']) {
    if (Array.isArray(node[key])) out.push(...node[key].filter(Boolean));
  }
  if (Array.isArray(node.results)) {
    for (const r of node.results.filter(Boolean)) {
      if (Array.isArray(r.subjects)) out.push(...r.subjects.filter(Boolean));
    }
  }
  return out;
}

const WESTERN_COUNTRIES = new Set([
  'united states', 'usa', 'united kingdom', 'uk', 'canada', 'australia', 'new zealand',
  'france', 'germany', 'spain', 'italy', 'ireland', 'sweden', 'norway', 'denmark',
  'netherlands', 'belgium', 'austria', 'switzerland', 'poland', 'portugal', 'finland',
  'greece', 'czech', 'romania', 'hungary', 'iceland', 'russia', 'ukraine',
]);

// Bentuk upstream aneh (objek/array) jangan jadi "[object Object]".
const textOf = (value) => (typeof value === 'string' ||
  typeof value === 'number' ? String(value) : '');
// Satu definisi dewasa untuk katalog (allowedContent), detail, dan
// gerbang sources: istilah yang diblokir di katalog tidak boleh
// lolos sebagai "normal" lewat detail/sources judul yang sama.
const isAdultSubject = (x) => {
  if (!x || typeof x !== 'object') return false;
  if (x.isPornographic || x.adult) return true;
  const hay = (`${textOf(x.title || x.name)} ` +
    `${textOf(x.countryName || x.country)} ${textOf(x.genre)}`).toLowerCase();
  return ['porn', 'erotic', 'adult film', 'hentai']
      .some((w) => hay.includes(w)) ||
    /\bxxx\b/.test(hay) ||
    /\badult\b/.test(textOf(x.genre).toLowerCase()) ||
    /(?:^|\s)18\+(?=\s|$|[^\w])/.test(hay);
};
function allowedContent(item, strictWestern = false, adult = false, allowIndia = false) {
  const title = textOf(item.title || item.name).trim();
  if (!title || (!adult && isAdultSubject(item))) return false;
  const country = textOf(item.countryName).trim().toLowerCase();
  const hay = `${title} ${country} ${textOf(item.genre)}`.toLowerCase();
  const indiaJunk = ['india', 'pakistan', 'bangladesh', 'nepal', 'sri lanka', 'bollywood',
    'hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'punjabi', 'bhojpuri', 'marathi', 'gujarati'];
  if (!adult && !allowIndia && indiaJunk.some((w) => hay.includes(w))) return false;
  if (!country) return true;
  if (strictWestern) return [...WESTERN_COUNTRIES].some((c) => country === c || country.includes(c));
  return true;
}

function toItem(item, { filterContent = true, strictWestern = false, adult = false, allowIndia = false } = {}) {
  if (!item || typeof item !== 'object' ||
      !['string', 'number'].includes(typeof item.subjectId)) return null;
  const title = String(typeof item.title === 'string' ? item.title
    : typeof item.name === 'string' ? item.name : '').trim().slice(0, 200);
  if (!title) return null;
  if (filterContent && !allowedContent(item, strictWestern, adult, allowIndia)) return null;
  return {
    id: String(item.subjectId),
    title,
    type: [2, 7].includes(item.subjectType) ? 'series' : 'movie',
    poster: item.cover && /^https?:\/\//.test(item.cover.url || '')
      ? String(item.cover.url).slice(0, 2000) : '',
    year: String(item.releaseDate || '').slice(0, 4),
    genre: textOf(item.genre),
    country: textOf(item.countryName),
    rating: textOf(item.imdbRatingValue),
    // Detail API mobile dikunci subjectId; slug asli baru diketahui dari
    // detailUrl sesudah detail dimuat, jadi kunci item = id.
    detailPath: String(item.detailPath || slugOf(item.detailUrl) || item.subjectId),
    adult: Boolean(adult || isAdultSubject(item)), provider: 'moviebox',
  };
}

function toItems(raw, options) {
  const seen = new Set();
  const out = [];
  for (const item of raw || []) {
    const mapped = toItem(item, options);
    if (mapped && !seen.has(mapped.id)) {
      seen.add(mapped.id);
      out.push(mapped);
    }
  }
  return out;
}

function slugOf(value) {
  return String(value || '').split('/').filter(Boolean).pop() || '';
}

function dubsOf(data) {
  return (Array.isArray(data && data.dubs) ? data.dubs : []).filter(Boolean).slice(0, 10).map((d) => ({
    id: String(d.subjectId || ''),
    label: String(d.lanName || d.language || d.lan || d.label || d.name || ''),
    detailPath: String(d.detailPath || slugOf(d.detailUrl)),
  })).filter((d) => d.id);
}

async function mobileDetail(id, adult = false) {
  const root = await request(`/wefeed-mobile-bff/subject-api/get?subjectId=${encodeURIComponent(id)}`, { adult });
  return (root && (root.data || root.subject)) || {};
}

// ---------------------------------------------------------------------- API


let h5Bearer = '';
const H5_HOSTS = new Set(['movie-box.co', 'moviebox01.com']);
async function h5Request(path, { method = 'GET', body = null, refererPath = '' } = {}) {
  const safeReferer = String(refererPath).replace(/[\r\n\s"<>\\]/g, '');
  for (let attempt = 0; attempt < 2; attempt++) {
    const usedBearer = h5Bearer;
    const headers = {
      'Content-Type': 'application/json', Accept: 'application/json',
      Origin: 'https://moviebox01.com', Referer: `https://moviebox01.com/${safeReferer}`,
      'X-Request-Lang': 'id', 'X-Client-Info': JSON.stringify({ timezone: 'Asia/Jakarta' }),
      'X-No-High-Risk-Restrict': '0',
      ...(usedBearer ? { Authorization: `Bearer ${usedBearer}` } : { 'X-Client-Token': clientToken() }),
    };
    const response = await fetchGuarded('https://moviebox01.com' + path, {
      method, headers, body: body == null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const xUser = response.headers.get('x-user');
    const finalHost = finalHostname(response, 'moviebox01.com');
    if (xUser && (H5_HOSTS.has(finalHost) || finalHost.endsWith('.aoneroom.com'))) {
      try {
        const token = JSON.parse(xUser).token;
        if (typeof token === 'string' && token && token.length <= 4096 && /^[A-Za-z0-9._~+\/=-]+$/.test(token)) h5Bearer = token;
      } catch {}
    }
    const root = await readJsonCapped(response);
    if (root && root.code === 0) return root.data;
    const unauthorized = response.status === 401 || (root && root.code === 401);
    if (unauthorized && usedBearer && h5Bearer === usedBearer) {
      h5Bearer = '';
      if (attempt === 0) continue; // coba lagi dengan client-token
    }
    throw new Error(`MovieBox H5: ${root ? root.code : response.status}`);
  }
  throw new Error('MovieBox H5: 401');
}
async function h5Home(sectionKey, page = 1) {
  const key = String(sectionKey || SECTIONS[0][0]);
  const filter = async (genre, country) => toItems(
    (await h5Request('/wefeed-h5api-bff/subject/filter', { method: 'POST', body: { page, perPage: 20, channelId: 1, classify: 'All', country, year: 'All', genre, sort: 'Latest' } }) || {}).items,
    { allowIndia: country === 'India' });
  if (key === SECTIONS[1][0]) return filter('All', 'United States');
  if (key === SECTIONS[3][0]) return filter('Animation', 'Japan');
  const [kind, value = ''] = key.split(/:(.*)/s).filter((x) => x !== '');
  if (kind === 'hororindo') return filter('Horror', 'Indonesia');
  if (kind === 'genre') return filter(value, 'All');
  if (kind === 'country') return filter('All', value);
  const data = await h5Request(`/wefeed-h5api-bff/subject/trending?page=${page}&perPage=20`);
  return toItems(data && data.subjectList);
}

async function mobileHome(sectionKey, page = 1) {
  const key = String(sectionKey || SECTIONS[0][0]);
  const splitAt = key.indexOf(':');
  const kind = splitAt >= 0 ? key.slice(0, splitAt) : key;
  const value = splitAt >= 0 ? key.slice(splitAt + 1) : '';
  const strictWestern = kind === 'ranking' && value === '5307082080063488480';

  let raw;
  if (kind === 'genre' || kind === 'hororindo' || kind === 'country') {
    raw = subjectsOf(await dataOf('/wefeed-mobile-bff/subject-api/list', {
      method: 'POST',
      body: {
        page, perPage: 20, channelId: '1', classify: 'All',
        country: kind === 'hororindo' ? 'Indonesia'
          : kind === 'country' ? value : 'All',
        year: 'All',
        genre: kind === 'hororindo' ? 'Horror'
          : kind === 'genre' ? value : 'All',
        sort: 'Latest',
      },
    }));
  } else if (kind === 'ranking') {
    raw = subjectsOf(await dataOf(
      `/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=${encodeURIComponent(value)}&page=${page}&perPage=20`));
  } else {
    raw = subjectsOf(await dataOf(
      `/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4809349160627587984&page=${page}&perPage=20`));
  }

  const list = toItems(raw, { strictWestern, allowIndia: value === 'India' && kind === 'country' });
  if (kind === 'country') return list;
  if (!list.length && page === 1) {
    const fallback = subjectsOf(await dataOf(
      '/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4809349160627587984&page=1&perPage=30'));
    // Fallback tetap lewat saringan konten mode normal.
    return toItems(fallback, { strictWestern });
  }
  return list;
}

async function mobileSearch(query, page = 1, adult = false, signal = null) {
  const data = await dataOf('/wefeed-mobile-bff/subject-api/search/v2', {
    method: 'POST', adult, signal,
    body: { page, perPage: adult ? 50 : 20, keyword: query },
  });
  return toItems(subjectsOf(data), { adult });
}


function deepSubjects(node, out = [], depth = 0) {
  if (!node || depth > 8 || out.length > 500) return out;
  if (Array.isArray(node)) {
    for (const item of node) deepSubjects(item, out, depth + 1);
  } else if (typeof node === 'object') {
    if (node.subjectId && (node.title || node.name)) out.push(node);
    for (const value of Object.values(node)) deepSubjects(value, out, depth + 1);
  }
  return out;
}

// Race dengan pembatalan: yang kalah di-abort, bukan dibiarkan jalan.
function raceAbort(promise, ms, controller, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(fallback); }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function homeInner(sectionKey, page = 1) {
  if (sectionKey === 'adult:9') {
    // Tab Midnight 18+ MovieBox = tabId 9 di tab-operating. Isi tab
    // cuma etalase modul; katalog penuhnya di operating-module/item-list
    // per modul (tabCode), jadi gabungkan semuanya.
    // Semua jalan paralel dengan anggaran total pendek: gateway
    // memutus balasan yang terlalu lama (502).
    const extraCtl = new AbortController();
    const extraPromise = page === 1
      ? Promise.all(['hentai', 'vivamax', 'ullu', 'erotic'].map((q) =>
          mobileSearch(q, 1, true, extraCtl.signal).catch(() => [])))
      : Promise.resolve([]);
    const tabCtl = new AbortController();
    const data = await raceAbort(
      dataOf(`/wefeed-mobile-bff/tab-operating?page=1&pageSize=24&tabId=9`,
        { adult: true, signal: tabCtl.signal }).catch(() => null),
      6000, tabCtl, null);
    if (!data) {
      const extra = await raceAbort(extraPromise, 4000, extraCtl, []);
      const seen = new Set(); const items = [];
      for (const list of extra) for (const item of list) {
        if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
      }
      if (items.length) return items;
      throw new Error('Konten 18+ ditolak region IP server MovieBox, ' +
        'chip pencarian dewasa lain masih bisa dicoba');
    }
    const raw = deepSubjects(data);
    const codes = [];
    const seenCode = new Set();
    const walk = (node, depth = 0) => {
      if (!node || depth > 8 || codes.length >= 6) return;
      if (Array.isArray(node)) { node.forEach((x) => walk(x, depth + 1)); return; }
      if (typeof node !== 'object') return;
      const code = node.tabCode || node.opCode;
      if (typeof code === 'string' && code && !seenCode.has(code)) {
        seenCode.add(code); codes.push(code);
      }
      Object.values(node).forEach((x) => walk(x, depth + 1));
    };
    walk(data);
    const modCtl = new AbortController();
    const lists = await raceAbort(
      Promise.all(codes.map((tabCode) =>
      dataOf('/wefeed-mobile-bff/operating-module/item-list', {
        method: 'POST', adult: true, signal: modCtl.signal,
        body: { tabId: 9, tabCode, page, perPage: 50 },
      }).then((d) => deepSubjects(d)).catch(() => []))),
      5000, modCtl, []);
    for (const list of lists) raw.push(...list);
    // Pelengkap: pencarian kata kunci dewasa digabung.
    if (page === 1) {
      const extra = await raceAbort(extraPromise, 3000, extraCtl, []);
      const items = toItems(raw, { adult: true });
      const seen = new Set(items.map((x) => x.id));
      for (const list of extra) {
        for (const item of list) {
          if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
        }
      }
      return items;
    }
    extraCtl.abort();
    return toItems(raw, { adult: true });
  }
  if (sectionKey && !SECTIONS.some(([key]) => key === sectionKey)) {
    throw new Error('section tidak dikenal');
  }
  try { const list = await mobileHome(sectionKey, page); if (list.length) return list; } catch {}
  return h5Home(sectionKey, page);
}
async function home(sectionKey, page = 1) {
  return withDeadline(18000, () => homeInner(sectionKey, page));
}
async function searchInner(query, page = 1, adult = false) {
  try { const list = await mobileSearch(query, page, adult); if (list.length) return list; } catch {}
  const data = await h5Request('/wefeed-h5api-bff/subject/search', { method: 'POST', body: { keyword: query, page, perPage: 20 } });
  return toItems(data && data.items, { adult });
}
async function search(query, page = 1, adult = false) {
  return withDeadline(18000, () => searchInner(query, page, adult));
}

// detailPath di sini = subjectId (kunci item dari home/search). Slug lama
// tidak bisa dibuka API mobile, jadi ditolak jelas, bukan diam-diam kosong.
async function mobileDetailFull(detailPath, adult = false) {
  const id = String(detailPath || '').trim();
  if (!/^\d+$/.test(id)) throw new Error('detail butuh subjectId, muat ulang daftar filmnya');
  const data = await mobileDetail(id, adult);
  if (!data || (!data.title && !data.name && !data.subjectId)) {
    throw new Error('Detail MovieBox kosong (API mobile menolak IP server?)');
  }
  const isSeries = [2, 7].includes(data.subjectType);
  const dubs = dubsOf(data);
  const episodes = [];

  if (isSeries) {
    const seen = new Set();
    const addSeasonInfo = async (sid) => {
      const info = await dataOf(
        `/wefeed-mobile-bff/subject-api/season-info?subjectId=${encodeURIComponent(sid)}`, { adult }).catch(() => null);
      for (const season of (Array.isArray(info && info.seasons) ? info.seasons : []).filter(Boolean)
        .slice(0, 100)) {
        if (episodes.length >= 5000) break;
        const se = Math.min(100, Math.max(0, parseInt(season.se, 10) || 1));
        const maxEp = Math.min(season.maxEp || 0, 2000);
        for (let ep = 1; ep <= maxEp && episodes.length < 5000; ep++) {
          const key = `${se}|${ep}`;
          if (!seen.has(key)) {
            seen.add(key);
            episodes.push({ se, ep, name: `S${se} E${ep}` });
          }
        }
      }
    };
    await addSeasonInfo(id);
    if (!episodes.length && dubs.length) {
      // Dub dicoba paralel terbatas (3 sekaligus), bukan berurutan.
      const queue = [...dubs];
      const workers = Array.from(
        { length: Math.min(3, queue.length) }, async () => {
          while (queue.length && !episodes.length && !deadlineExpired()) {
            await addSeasonInfo(queue.shift().id);
          }
        });
      await Promise.all(workers);
    }
    if (!episodes.length) {
      const res = await dataOf(
        `/wefeed-mobile-bff/subject-api/resource/v2?subjectId=${encodeURIComponent(id)}&se=1&ep=1`, { adult }).catch(() => null);
      for (const item of (Array.isArray(res && res.list) ? res.list : []).filter(Boolean)
        .slice(0, 5000)) {
        const rawEp = item.episode || item.ep || 0;
        if (rawEp <= 0) continue;
        const se = rawEp >= 10000 ? Math.floor(rawEp / 10000) : rawEp >= 100 ? Math.floor(rawEp / 100) : 1;
        const ep = rawEp >= 10000 ? rawEp % 10000 : rawEp >= 100 ? rawEp % 100 : rawEp;
        const key = `${se}|${ep}`;
        if (!seen.has(key)) {
          seen.add(key);
          episodes.push({ se, ep, name: `S${se} E${ep}` });
        }
      }
    }
    if (!episodes.length) episodes.push({ se: 1, ep: 1, name: 'Episode 1' });
    episodes.sort((a, b) => a.se - b.se || a.ep - b.ep);
  }

  return {
    id: String(data.subjectId || id),
    title: textOf(data.title || data.name).split('[')[0].trim(),
    type: isSeries ? 'series' : 'movie',
    poster: data.cover && typeof data.cover.url === 'string' ? data.cover.url : '',
    year: textOf(data.releaseDate).slice(0, 4),
    genre: textOf(data.genre),
    country: textOf(data.countryName),
    rating: textOf(data.imdbRatingValue),
    description: textOf(data.description),
    detailPath: slugOf(data.detailUrl) || String(data.detailPath || id),
    adult: isAdultSubject(data), provider: 'moviebox',
    dubs,
    episodes,
  };
}


async function detail(detailPath, adult = false) {
  return withDeadline(20000, () => detailInner(detailPath, adult));
}
async function detailInner(detailPath, adult = false) {
  if (/^\d+$/.test(String(detailPath || '').trim())) {
    return mobileDetailFull(detailPath, adult);
  }
  const data = await h5Request(`/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`, { refererPath: `movies/${encodeURIComponent(detailPath)}` });
  const subject = (data && data.subject) || {};
  const isSeries = [2, 7].includes(subject.subjectType);
  const episodes = [];
  for (const season of (Array.isArray(data && data.resource && data.resource.seasons) ? data.resource.seasons : []).filter(Boolean).slice(0, 100)) {
    if (episodes.length >= 5000) break;
    const se = Math.min(100, Math.max(0, parseInt(season.se, 10) || 1));
    for (let ep = 1; ep <= Math.min(season.maxEp || 0, 2000) &&
      episodes.length < 5000; ep++) {
      episodes.push({ se, ep, name: `S${se} E${ep}` });
    }
  }
  if (isSeries && !episodes.length) episodes.push({ se: 1, ep: 1, name: 'Episode 1' });
  return {
    id: textOf(subject.subjectId), title: textOf(subject.title).trim(),
    type: isSeries ? 'series' : 'movie',
    poster: subject.cover && typeof subject.cover.url === 'string' ? subject.cover.url : '',
    year: textOf(subject.releaseDate).slice(0, 4), genre: textOf(subject.genre),
    country: textOf(subject.countryName), rating: textOf(subject.imdbRatingValue),
    description: textOf(subject.description),
    detailPath: textOf(subject.detailPath) || detailPath,
    adult: isAdultSubject(subject), provider: 'moviebox',
    dubs: (Array.isArray(subject.dubs) ? subject.dubs : []).filter(Boolean).map((d) => ({ id: String(d.subjectId || ''), label: String(d.lanName || ''), detailPath: String(d.detailPath || '') })).filter((d) => d.id),
    episodes,
  };
}

function isPlayableUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return false;
  const u = url.toLowerCase();
  return !u.includes('deprecation') && !u.includes('placeholder') &&
    !u.includes('anti_piracy') && !u.includes('antipiracy') && !u.includes('/ad/') &&
    !u.includes('macdn.aoneroom.com/other/');
}


// ---- MovieBoxWeb (MrXtron v15, dibongkar dari cs3 builds) ----
// mainUrl boxmovie.app, fallback movieboxhd.net/netfilm.world; domain player
// dinamis dari media-player/get-domain; play tanpa streamSignType, referer
// spa/videoPlayPage, timezone Asia/Kolkata, guest token header x-user,
// signCookie/signHeaderKey dari respons jadi header stream.
const WEB_MAIN = 'https://boxmovie.app';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36';
let guestToken = '';
let playerDomain = '';
let playerDomainAt = 0;
// Domain player dari upstream hanya dipercaya bila milik keluarga
// MovieBox/aoneroom/hakunaymatata; di luar itu guest token tidak
// dikirim dan host tidak di-fetch.
const isAllowedPlayerHost = isAllowedMovieboxHost;
function captureGuest(headers, hostname) {
  if (!isAllowedPlayerHost(hostname)) return;
  const raw = headers.get('x-user');
  if (!raw) return;
  try {
    const token = JSON.parse(raw).token;
    if (typeof token === 'string' && token && token.length <= 4096 && /^[A-Za-z0-9._~+\/=-]+$/.test(token)) guestToken = token;
  } catch { if (/^[A-Za-z0-9._~+\/=-]{1,4096}$/.test(raw.trim())) guestToken = raw.trim(); }
}
async function resolvePlayerDomain() {
  if (playerDomain && Date.now() - playerDomainAt < 10 * 60 * 1000) return playerDomain;
  try {
    const r = await fetchGuarded(`${WEB_MAIN}/wefeed-h5api-bff/media-player/get-domain`, {
      headers: {
        accept: 'application/json', 'accept-language': 'en-US,en;q=0.5',
        'user-agent': WEB_UA, 'x-client-info': '{"timezone":"Asia/Kolkata"}',
        referer: `${WEB_MAIN}/`, origin: WEB_MAIN,
        ...(guestToken ? { 'x-user': guestToken } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    captureGuest(r.headers, finalHostname(r, new URL(WEB_MAIN).hostname));
    if (r.status === 401) { guestToken = ''; playerDomain = ''; playerDomainAt = 0; }
    const root = await readJsonCapped(r);
    let domain = '';
    try {
      const parsed = await assertPublicHttps(
        String((root && root.data) || '').replace(/\/+$/, ''));
      if ((!parsed.pathname || parsed.pathname === '/') &&
          isAllowedPlayerHost(parsed.hostname)) domain = parsed.origin;
    } catch { domain = ''; }
    if (domain) { playerDomain = domain; playerDomainAt = Date.now(); return domain; }
  } catch { /* fallback di bawah */ }
  return WEB_MAIN;
}
async function webPlayJson(host, endpoint, sid, slug, se, ep) {
  const parsed = await assertPublicHttps(host);
  if (!isAllowedPlayerHost(parsed.hostname)) {
    throw new Error('domain player tidak diizinkan');
  }
  host = parsed.origin;
  const referer = `${host}/spa/videoPlayPage/movies/${encodeURIComponent(slug)}?id=${encodeURIComponent(sid)}&type=/movie/detail&detailSe=${encodeURIComponent(se)}&detailEp=${encodeURIComponent(ep)}&lang=en`;
  const url = `${host}/wefeed-h5api-bff/subject/${endpoint}?subjectId=${encodeURIComponent(sid)}&se=${encodeURIComponent(se)}&ep=${encodeURIComponent(ep)}&detailPath=${encodeURIComponent(slug)}`;
  const r = await fetchGuarded(url, {
    headers: {
      'user-agent': WEB_UA, accept: 'application/json',
      'accept-language': 'en-US,en;q=0.9', referer, origin: host,
      'x-client-info': '{"timezone":"Asia/Kolkata"}', 'x-source': '',
      'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin',
      ...(guestToken ? { 'x-user': guestToken } : {}),
    },
    signal: AbortSignal.timeout(10000),
  });
  captureGuest(r.headers, finalHostname(r, parsed.hostname));
  if (r.status === 401) guestToken = '';
  if (r.status !== 200 && playerDomain === host) {
    playerDomain = ''; playerDomainAt = 0;
  }
  return readJsonCapped(r);
}

// Slug hanya dipercaya bila detail H5 membuktikan slug itu milik id
// yang diminta (atau dub-nya). Detail gagal/id kosong = slug tak
// terverifikasi: jangan dipakai untuk play/web, sumber hanya dari
// jalur id yang status dewasanya sudah dicek.
function slugTrust(h5, info, id, detailPath) {
  const slug = detailPath && !/^\d+$/.test(String(detailPath))
    ? String(detailPath) : '';
  if (!slug) return { slug: '', verified: false, mismatch: false };
  if (!h5 || !h5.id) return { slug, verified: false, mismatch: false };
  const matches = String(h5.id) === String(id) ||
    (h5.dubs || []).some((d) => String(d.id) === String(id)) ||
    (infoMatchesId(info, id) &&
      dubsOf(info).some((d) => String(d.id) === String(h5.id)));
  return { slug, verified: matches, mismatch: !matches };
}
// Detail parsial tidak membuktikan status dewasa: detailKnown
// butuh identitas cocok id/dub-nya DAN title DAN (genre atau flag
// dewasa eksplisit). Info {subjectId: lain} / {title saja} /
// {subjectId saja} adalah tidak diketahui, fail-closed di mode
// normal. Flag adult hasil turunan detail() H5 tidak dihitung
// sebagai flag eksplisit: genre-nya yang wajib ada di jalur itu.
function infoMatchesId(info, id) {
  if (!info || typeof info !== 'object') return false;
  const sid = textOf(info.subjectId);
  if (sid && sid === String(id)) return true;
  return dubsOf(info).some((d) => d.id === String(id));
}
function detailKnownOf(h5, info, id, trust) {
  const titleOf = (x) => textOf(x && (x.title || x.name)).trim();
  const genreOf = (x) => textOf(x && x.genre).trim();
  const explicitFlag = (x) => x && ['isPornographic', 'adult'].some(
    (k) => typeof x[k] === 'boolean' || typeof x[k] === 'number');
  const infoKnown = Boolean(infoMatchesId(info, id) && titleOf(info) &&
    (genreOf(info) || explicitFlag(info)));
  const h5Known = Boolean(trust && trust.verified && h5 &&
    titleOf(h5) && genreOf(h5));
  return infoKnown || h5Known;
}
async function sources(id, detailPath, se = 0, ep = 0, adultAllowed = false) {
  // Deadline total: waterfall berhenti dan mengembalikan yang sudah
  // terkumpul, bukan menggantung menit-menitan.
  return deadlineStore.run(Date.now() + 45000,
    () => sourcesInner(id, detailPath, se, ep, adultAllowed));
}
async function sourcesInner(id, detailPath, se = 0, ep = 0, adultAllowed = false) {
  se = Math.min(100, Math.max(0, parseInt(se, 10) || 0));
  ep = Math.min(2000, Math.max(0, parseInt(ep, 10) || 0));
  const h5 = detailPath && !/^\d+$/.test(String(detailPath))
    ? await detail(detailPath, adultAllowed).catch(() => null) : null;
  const info = await mobileDetail(id, adultAllowed).catch(() => ({}));
  // id dan detailPath wajib judul yang sama/dub-nya: cek dewasa
  // tidak boleh pada judul normal sementara sumber judul lain.
  // Mismatch terverifikasi ditolak di mode apa pun; slug tak
  // terverifikasi (detail H5 gagal/id kosong) tidak dipakai sama
  // sekali, jalur slug di bawah hanya memakai slug terpercaya
  // (dari detail terverifikasi atau dub milik id dari info mobile).
  const trust = slugTrust(h5, info, id, detailPath);
  if (trust.mismatch) throw new Error('id/detailPath tidak cocok');
  const trustedSlug = trust.verified ? trust.slug : '';
  // Gerbang konsisten dengan detail: judul yang diketahui dewasa
  // tidak boleh keluar lewat /sources tanpa adult=1, dan flag-nya
  // diteruskan ke meta stream server. Identitas yang dihitung
  // hanya yang terverifikasi milik id ini.
  const detailKnown = detailKnownOf(h5, info, id, trust);
  // Info yang subjectId-nya bukan id ini/dub-nya adalah judul lain:
  // flag dewasa, dub, detector, dan slug-nya tidak dipakai sama
  // sekali, bukan cuma tidak dihitung detailKnown.
  const infoUse = infoMatchesId(info, id) ? info : {};
  const knownAdult = Boolean((infoUse === info && isAdultSubject(info)) ||
    (trust.verified && isAdultSubject(h5)) ||
    // Slug tak terverifikasi yang detail parsialnya berbau dewasa:
    // fail-closed, jangan tebak-tebak di mode normal.
    (!trust.verified && trust.slug && isAdultSubject(h5)));
  // Fail-closed: detail gagal total = status dewasa tak diketahui,
  // jangan keluarkan sumber di mode normal.
  if (!detailKnown && !adultAllowed) throw new Error('status konten tidak diketahui');
  if (knownAdult && !adultAllowed) {
    throw new Error('sumber 18+ hanya di Mode 18+');
  }
  const dubs = trust.verified && h5 && h5.dubs.length
    ? h5.dubs : dubsOf(infoUse);
  const wanted = [];
  const pick = (pattern) => {
    const dub = dubs.find((d) => pattern.test(d.label));
    if (dub && !wanted.some((w) => w.id === dub.id)) wanted.push(dub);
  };
  pick(/indonesian dub/i);
  pick(/original/i);
  pick(/indonesian sub/i);
  if (!wanted.length) {
    wanted.push({ id: String(id), label: 'Original Audio',
      detailPath: trustedSlug });
  }

  const out = [];
  const seen = new Set();
  let seq = 0;
  const add = (url, quality, label, codec, headers, via = 'mobile') => {
    if (out.length >= 60) return false;
    if (typeof url !== 'string' || url.length > 4000) return false;
    if (!isPlayableUrl(url)) return false;
    const key = `${url}|${quality}|${String(label || '').slice(0, 80)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    out.push({
      url, quality, label: String(label || 'Original Audio').slice(0, 80),
      codec: String(codec || '').slice(0, 40),
      headers: sanitizeStreamHeaders(headers), via, seq: seq++,
    });
    return true;
  };

  // 0. MovieBoxWeb: domain player dinamis, download dulu (film penuh;
  // play bisa pratinjau terbatas 15 menit), play cadangan.
  {
    const host = await resolvePlayerDomain();
    for (const dub of wanted) {
      if (deadlineExpired()) break;
      const slug = dub.detailPath || trustedSlug;
      if (!slug || /^\d+$/.test(slug)) continue;
      for (const endpoint of ['download', 'play']) {
        if (deadlineExpired()) break;
        const root = await webPlayJson(host, endpoint, dub.id, slug, se, ep).catch(() => null);
        const data = (root && root.data) || {};
        const streams = (Array.isArray(data.streams) ? data.streams : Array.isArray(data.list) ? data.list : []).filter(Boolean);
        const signCookie = data.signCookie || (root && root.signCookie) || '';
        const signKey = data.signHeaderKey || (root && root.signHeaderKey) || '';
        let found = 0;
        for (const stream of streams.slice(0, 30)) {
          const qualities = String(stream.resolutions || '').split(',')
            .map((q) => parseInt(q, 10)).filter((q) => q > 0).slice(0, 12);
          const headers = {
            Referer: `${host}/spa/videoPlayPage/movies/${encodeURIComponent(slug)}?id=${encodeURIComponent(dub.id)}&type=/movie/detail&detailSe=${encodeURIComponent(se)}&detailEp=${encodeURIComponent(ep)}&lang=en`,
            ...(signCookie ? { Cookie: String(signCookie) } : {}),
          };
          const signName = String(signKey || '');
          if (signName && stream.signCookie &&
              STREAM_HEADER_SIGN.test(signName) &&
              !Object.keys(headers).some((k) =>
                k.toLowerCase() === signName.toLowerCase())) {
            headers[signName] = String(stream.signCookie);
          }
          for (const quality of qualities.length ? qualities : [0]) {
            if (add(stream.url, quality, dub.label, stream.codecName, headers, 'MovieBoxWeb')) found++;
          }
        }
        if (found) break;
      }
    }
  }

  // 1. Signed streams play-info per dub (+ signCookie jadi header Cookie;
  //    CDN mobile menolak Referer, jadi tidak dipasang).
  for (const dub of wanted) {
    if (deadlineExpired()) break;
    const collect = async (s, e) => {
      const play = await dataOf(
        `/wefeed-mobile-bff/subject-api/play-info/v2?subjectId=${encodeURIComponent(dub.id)}&se=${s}&ep=${e}`, { adult: adultAllowed }
      ).catch(() => null);
      const streams = Array.isArray(play && play.streams) ? play.streams
        : Array.isArray(play && play.data && play.data.streams) ? play.data.streams : [];
      let found = 0;
      for (const stream of streams.filter(Boolean).slice(0, 30)) {
        const quality = parseInt(String(stream.resolutions || '').split(',')[0], 10) || 0;
        const headers = stream.signCookie ? { Cookie: String(stream.signCookie) } : {};
        if (add(stream.url, quality, dub.label, stream.codecName, headers, 'mobile')) found++;
      }
      return found;
    };
    await collect(se, ep);
  }

  // 2. File siap pakai di detail (resourceDetectors).
  for (const detector of (Array.isArray(infoUse && infoUse.resourceDetectors) ? infoUse.resourceDetectors : []).filter(Boolean)) {
    for (const res of (Array.isArray(detector.resolutionList) ? detector.resolutionList : []).filter(Boolean)) {
      if (ep > 0 && res.episode && res.episode !== ep) continue;
      if (se > 0 && res.se && res.se !== se) continue;
      add(res.resourceLink || res.url,
        res.resolution || detector.resolution || 0, 'Original Audio', '', {});
    }
    const detEp = detector.episode || detector.ep || 0;
    const detSe = detector.se || detector.season || 0;
    if (detector.downloadUrl && (ep === 0 || !detEp || detEp === ep) &&
        (se === 0 || !detSe || detSe === se)) {
      add(detector.downloadUrl, 0, 'Original Audio', '', {});
    }
  }

  // 3. Resource per episode per dub.
  for (const dub of wanted) {
    if (deadlineExpired()) break;
    const res = await dataOf(
      `/wefeed-mobile-bff/subject-api/resource/v2?subjectId=${encodeURIComponent(dub.id)}&se=${se}&ep=${ep}`, { adult: adultAllowed }
    ).catch(() => null);
    const list = (Array.isArray(res && res.list) ? res.list : []).filter(Boolean).slice(0, 100);
    const codes = [se * 10000 + ep, se * 100 + ep];
    const chosen = list.filter((item) => codes.includes(item.episode || 0));
    // Episode diminta tidak ada di daftar = jangan pakai episode lain.
    for (const item of (ep > 0 ? chosen : list)) {
      add(item.resourceLink || item.url, item.resolution || 0, dub.label, '', {});
    }
  }

  // 4. Fallback H5 bertoken (jalur lama yang sumbernya terbukti keluar).
  if (!out.length && !deadlineExpired()) {
    for (const dub of wanted) {
      if (deadlineExpired()) break;
      const slug = dub.detailPath || trustedSlug;
      if (!slug) continue;
      for (const signType of [1, 0]) {
        const data = await h5Request(`/wefeed-h5api-bff/subject/play?subjectId=${encodeURIComponent(dub.id)}&se=${encodeURIComponent(se)}&ep=${encodeURIComponent(ep)}&detailPath=${encodeURIComponent(slug)}&streamSignType=${signType}&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1`, { refererPath: `movies/${encodeURIComponent(slug)}?id=${encodeURIComponent(dub.id)}&type=/movie/detail&lang=id` }).catch((e) => { console.log('[log] ' + JSON.stringify({ event: 'h5-play', signType, error: String(e && e.message || e).slice(0, 120) })); return null; });
        const streams = Array.isArray(data && data.streams) ? data.streams : [];
        console.log('[log] ' + JSON.stringify({ event: 'h5-play', signType,
          streams: streams.length,
          hosts: streams.slice(0, 3).map((s) => { try { const u = new URL(s.url); return u.hostname + '/' + u.pathname.split('/').slice(1, 3).join('/'); } catch { return '?'; } }),
          resolutions: streams.slice(0, 3).map((s) => String(s.resolutions || '').slice(0, 40)) }));
        for (const stream of streams.filter(Boolean).slice(0, 30)) {
          const qualities = String(stream.resolutions || '').split(',').map((q) => parseInt(q, 10)).filter((q) => q > 0).slice(0, 12);
          for (const quality of qualities.length ? qualities : [0]) add(stream.url, quality, dub.label, stream.codecName, { Referer: 'https://movie-box.co/' }, 'H5');
        }
        if (streams.length) break;
      }
    }
  }
  if (!out.length && se > 0 && ep > 0 && !deadlineExpired()) {
    const slug = slugOf(infoUse && infoUse.detailUrl) || trustedSlug;
    const play = slug ? await webPlay(id, se, ep, slug) : null;
    for (const stream of (Array.isArray(play && play.streams) ? play.streams : []).filter(Boolean)) {
      const qualities = String(stream.resolutions || '').split(',')
        .map((q) => parseInt(q, 10)).filter((q) => q > 0).slice(0, 12);
      for (const quality of qualities.length ? qualities : [0]) {
        add(stream.url, quality, 'Original Audio', stream.codecName,
          { Referer: `${WEB_HOST}/` }, 'H5');
      }
    }
  }

  const labelRank = (s) =>
    /indonesian dub/i.test(s.label) ? 0 :
    /original/i.test(s.label) ? 1 :
    /indonesian sub/i.test(s.label) ? 2 : 3;
  out.sort((a, b) => labelRank(a) - labelRank(b) || a.seq - b.seq);
  return { sources: out.map(({ seq: _seq, ...rest }) => rest),
    captions: [], adult: knownAdult };
}

module.exports = {
  SECTIONS, home, search, detail, sources, clientToken,
  _test: { clientToken, toItem, canonicalUrl, xClientToken, xTrSignature,
    isAdultSubject, allowedContent, isAllowedMovieboxHost, slugTrust,
    detailKnownOf, infoMatchesId },
};

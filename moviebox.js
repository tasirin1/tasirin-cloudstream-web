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
];

let bearer = '';
let tokenPromise = null;
let tokenFailUntil = 0;
let regionBlockedUntil = 0;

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

function absorbToken(xUser) {
  try {
    const token = JSON.parse(xUser).token;
    if (token) bearer = token;
  } catch { /* abaikan */ }
}

function bearerExpired() {
  try {
    const payload = JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString('utf8'));
    return payload.exp && payload.exp * 1000 < Date.now() + 60000;
  } catch { return false; }
}

async function currentToken() {
  if (bearer && bearerExpired()) bearer = '';
  if (bearer) return bearer;
  if (Date.now() < tokenFailUntil) return null;
  if (!tokenPromise) {
    // Visitor login menerbitkan token yang diminta endpoint putar;
    // tab-operating saja tidak lagi cukup (selaras provider Android).
    tokenPromise = request('/wefeed-mobile-bff/user-api/visitor-login',
      { method: 'POST', body: {}, bootstrap: true })
      .catch(() => null)
      .then(() => bearer ? null
        : request('/wefeed-mobile-bff/tab-operating?page=1&tabId=0&version=', { bootstrap: true })
          .catch(() => null))
      .finally(() => {
        tokenPromise = null;
        if (!bearer) tokenFailUntil = Date.now() + 10 * 60 * 1000;
      });
  }
  await tokenPromise;
  return bearer || null;
}

async function request(pathWithQuery, { method = 'GET', body = null, bootstrap = false } = {}) {
  const accept = 'application/json';
  const contentType = body != null ? 'application/json; charset=utf-8' : 'application/json';
  const bodyText = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  let lastError = null;

  if (Date.now() < regionBlockedUntil) {
    throw new Error('MovieBox: Service not available in current region');
  }
  for (const host of HOSTS.slice(0, 4)) {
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
      'x-client-build': '1790144723381916466.632cf3fe507b339bc757f117f85b4c4a',
    };
    if (!bootstrap) {
      const token = await currentToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    }

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: bodyText == null ? undefined : bodyText,
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      lastError = err.message;
      continue;
    }

    const xUser = response.headers.get('x-user');
    if (xUser) absorbToken(xUser);

    if (response.status === 200) {
      const root = await response.json().catch(() => ({}));
      const dataToken = root && root.data && root.data.token;
      if (dataToken) bearer = String(dataToken);
      return root;
    }
    const text = await response.text().catch(() => '');
    lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
    if (response.status === 403 && /not available in current region/i.test(text)) {
      // IP server di wilayah yang ditolak API mobile: semua host sama,
      // jangan bakar puluhan detik mencoba satu-satu tiap permintaan.
      regionBlockedUntil = Date.now() + 10 * 60 * 1000;
      break;
    }
    if (![403, 407, 429, 500, 502, 503, 504].includes(response.status)) break;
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
  const q = `subjectId=${sid}&se=${se}&ep=${ep}&detailPath=${detailPath}` +
    '&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
  let response;
  try {
    response = await fetch(`${WEB_HOST}/wefeed-h5api-bff/subject/play?${q}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36',
        Origin: WEB_HOST,
        Referer: `${WEB_HOST}/movies/${detailPath}?id=${sid}&type=/movie/detail&detailSe=&detailEp=&lang=en`,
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
  const root = await response.json().catch(() => null);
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

function allowedContent(item, strictWestern = false) {
  const title = String(item.title || item.name || '').trim();
  if (!title || item.isPornographic) return false;
  const country = String(item.countryName || '').trim().toLowerCase();
  const hay = `${title} ${country} ${item.genre || ''}`.toLowerCase();
  if (['porn', 'xxx', 'erotic', 'adult film', 'hentai'].some((w) => hay.includes(w))) return false;
  const indiaJunk = ['india', 'pakistan', 'bangladesh', 'nepal', 'sri lanka', 'bollywood',
    'hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'punjabi', 'bhojpuri', 'marathi', 'gujarati'];
  if (indiaJunk.some((w) => hay.includes(w))) return false;
  if (!country) return true;
  if (strictWestern) return [...WESTERN_COUNTRIES].some((c) => country === c || country.includes(c));
  return true;
}

function toItem(item, { filterContent = true, strictWestern = false } = {}) {
  if (!item || !item.subjectId) return null;
  const title = String(item.title || item.name || '').trim();
  if (!title) return null;
  if (filterContent && !allowedContent(item, strictWestern)) return null;
  return {
    id: String(item.subjectId),
    title,
    type: [2, 7].includes(item.subjectType) ? 'series' : 'movie',
    poster: item.cover && /^https?:/.test(item.cover.url || '') ? item.cover.url : '',
    year: String(item.releaseDate || '').slice(0, 4),
    genre: String(item.genre || ''),
    country: String(item.countryName || ''),
    rating: String(item.imdbRatingValue || ''),
    // Detail API mobile dikunci subjectId; slug asli baru diketahui dari
    // detailUrl sesudah detail dimuat, jadi kunci item = id.
    detailPath: String(item.detailPath || slugOf(item.detailUrl) || item.subjectId),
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
  return ((data && data.dubs) || []).filter(Boolean).map((d) => ({
    id: String(d.subjectId || ''),
    label: String(d.lanName || d.language || d.lan || d.label || d.name || ''),
    detailPath: String(d.detailPath || slugOf(d.detailUrl)),
  })).filter((d) => d.id);
}

async function mobileDetail(id) {
  const root = await request(`/wefeed-mobile-bff/subject-api/get?subjectId=${encodeURIComponent(id)}`);
  return (root && (root.data || root.subject)) || {};
}

// ---------------------------------------------------------------------- API


let h5Bearer = '';
async function h5Request(path, { method = 'GET', body = null, refererPath = '' } = {}) {
  const headers = {
    'Content-Type': 'application/json', Accept: 'application/json',
    Origin: 'https://moviebox01.com', Referer: `https://moviebox01.com/${refererPath}`,
    'X-Request-Lang': 'id', 'X-Client-Info': JSON.stringify({ timezone: 'Asia/Jakarta' }),
    'X-No-High-Risk-Restrict': '0',
    ...(h5Bearer ? { Authorization: `Bearer ${h5Bearer}` } : { 'X-Client-Token': clientToken() }),
  };
  const response = await fetch('https://movie-box.co' + path, {
    method, headers, body: body == null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const xUser = response.headers.get('x-user');
  if (xUser) { try { h5Bearer = JSON.parse(xUser).token || h5Bearer; } catch {} }
  const root = await response.json().catch(() => null);
  if (root && root.code === 0) return root.data;
  throw new Error(`MovieBox H5: ${root ? root.code : response.status}`);
}
async function h5Home(sectionKey, page = 1) {
  const key = String(sectionKey || SECTIONS[0][0]);
  const filter = async (genre, country) => toItems((await h5Request('/wefeed-h5api-bff/subject/filter', { method: 'POST', body: { page, perPage: 20, channelId: 1, classify: 'All', country, year: 'All', genre, sort: 'Latest' } }) || {}).items);
  if (key === SECTIONS[1][0]) return filter('All', 'United States');
  if (key === SECTIONS[3][0]) return filter('Animation', 'Japan');
  const [kind, value = ''] = key.split(/:(.*)/s).filter((x) => x !== '');
  if (kind === 'hororindo') return filter('Horror', 'Indonesia');
  if (kind === 'genre') return filter(value, 'All');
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
  if (kind === 'genre' || kind === 'hororindo') {
    raw = subjectsOf(await dataOf('/wefeed-mobile-bff/subject-api/list', {
      method: 'POST',
      body: {
        page, perPage: 20, channelId: '1', classify: 'All',
        country: kind === 'hororindo' ? 'Indonesia' : 'All',
        year: 'All', genre: kind === 'hororindo' ? 'Horror' : value, sort: 'Latest',
      },
    }));
  } else if (kind === 'ranking') {
    raw = subjectsOf(await dataOf(
      `/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=${encodeURIComponent(value)}&page=${page}&perPage=20`));
  } else {
    raw = subjectsOf(await dataOf(
      `/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4809349160627587984&page=${page}&perPage=20`));
  }

  const list = toItems(raw, { strictWestern });
  if (!list.length && page === 1) {
    const fallback = subjectsOf(await dataOf(
      '/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4809349160627587984&page=1&perPage=30'));
    return toItems(fallback, { filterContent: false });
  }
  return list;
}

async function mobileSearch(query, page = 1) {
  const data = await dataOf('/wefeed-mobile-bff/subject-api/search/v2', {
    method: 'POST',
    body: { page, perPage: 20, keyword: query },
  });
  return toItems(subjectsOf(data));
}


async function home(sectionKey, page = 1) {
  try { const list = await mobileHome(sectionKey, page); if (list.length) return list; } catch {}
  return h5Home(sectionKey, page);
}
async function search(query, page = 1) {
  try { const list = await mobileSearch(query, page); if (list.length) return list; } catch {}
  const data = await h5Request('/wefeed-h5api-bff/subject/search', { method: 'POST', body: { keyword: query, page, perPage: 20 } });
  return toItems(data && data.items);
}

// detailPath di sini = subjectId (kunci item dari home/search). Slug lama
// tidak bisa dibuka API mobile, jadi ditolak jelas, bukan diam-diam kosong.
async function mobileDetailFull(detailPath) {
  const id = String(detailPath || '').trim();
  if (!/^\d+$/.test(id)) throw new Error('detail butuh subjectId, muat ulang daftar filmnya');
  const data = await mobileDetail(id);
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
        `/wefeed-mobile-bff/subject-api/season-info?subjectId=${encodeURIComponent(sid)}`).catch(() => null);
      for (const season of ((info && info.seasons) || []).filter(Boolean)) {
        const se = season.se || 1;
        const maxEp = Math.min(season.maxEp || 0, 2000);
        for (let ep = 1; ep <= maxEp; ep++) {
          const key = `${se}|${ep}`;
          if (!seen.has(key)) {
            seen.add(key);
            episodes.push({ se, ep, name: `S${se} E${ep}` });
          }
        }
      }
    };
    await addSeasonInfo(id);
    for (const dub of dubs) {
      if (episodes.length) break;
      await addSeasonInfo(dub.id);
    }
    if (!episodes.length) {
      const res = await dataOf(
        `/wefeed-mobile-bff/subject-api/resource/v2?subjectId=${encodeURIComponent(id)}&se=1&ep=1`).catch(() => null);
      for (const item of ((res && res.list) || []).filter(Boolean)) {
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
    title: String(data.title || data.name || '').split('[')[0].trim(),
    type: isSeries ? 'series' : 'movie',
    poster: data.cover && data.cover.url ? data.cover.url : '',
    year: String(data.releaseDate || '').slice(0, 4),
    genre: String(data.genre || ''),
    country: String(data.countryName || ''),
    rating: String(data.imdbRatingValue || ''),
    description: String(data.description || ''),
    detailPath: slugOf(data.detailUrl) || String(data.detailPath || id),
    dubs,
    episodes,
  };
}


async function detail(detailPath) {
  const data = await h5Request(`/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`, { refererPath: `movies/${detailPath}` });
  const subject = (data && data.subject) || {};
  const isSeries = [2, 7].includes(subject.subjectType);
  const episodes = [];
  for (const season of ((data && data.resource && data.resource.seasons) || []).filter(Boolean)) {
    const se = season.se || 1;
    for (let ep = 1; ep <= Math.min(season.maxEp || 0, 2000); ep++) episodes.push({ se, ep, name: `S${se} E${ep}` });
  }
  if (isSeries && !episodes.length) episodes.push({ se: 1, ep: 1, name: 'Episode 1' });
  return {
    id: String(subject.subjectId || ''), title: String(subject.title || '').trim(),
    type: isSeries ? 'series' : 'movie',
    poster: subject.cover && subject.cover.url ? subject.cover.url : '',
    year: String(subject.releaseDate || '').slice(0, 4), genre: String(subject.genre || ''),
    country: String(subject.countryName || ''), rating: String(subject.imdbRatingValue || ''),
    description: String(subject.description || ''), detailPath: String(subject.detailPath || detailPath),
    dubs: (subject.dubs || []).filter(Boolean).map((d) => ({ id: String(d.subjectId || ''), label: String(d.lanName || ''), detailPath: String(d.detailPath || '') })).filter((d) => d.id),
    episodes,
  };
}

function isPlayableUrl(url) {
  if (!/^https?:\/\//.test(url || '')) return false;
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
function captureGuest(headers) {
  const raw = headers.get('x-user');
  if (!raw) return;
  try { guestToken = JSON.parse(raw).token || guestToken; } catch { if (raw.trim()) guestToken = raw.trim(); }
}
async function resolvePlayerDomain() {
  if (playerDomain && Date.now() - playerDomainAt < 10 * 60 * 1000) return playerDomain;
  try {
    const r = await fetch(`${WEB_MAIN}/wefeed-h5api-bff/media-player/get-domain`, {
      headers: {
        accept: 'application/json', 'accept-language': 'en-US,en;q=0.5',
        'user-agent': WEB_UA, 'x-client-info': '{"timezone":"Asia/Kolkata"}',
        referer: `${WEB_MAIN}/`, origin: WEB_MAIN,
        ...(guestToken ? { 'x-user': guestToken } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    captureGuest(r.headers);
    const root = await r.json().catch(() => null);
    const domain = root && typeof root.data === 'string' ? root.data.replace(/\/+$/, '') : '';
    if (domain) { playerDomain = domain; playerDomainAt = Date.now(); return domain; }
  } catch { /* fallback di bawah */ }
  return WEB_MAIN;
}
async function webPlayJson(host, endpoint, sid, slug, se, ep) {
  const referer = `${host}/spa/videoPlayPage/movies/${slug}?id=${sid}&type=/movie/detail&detailSe=${se}&detailEp=${ep}&lang=en`;
  const url = `${host}/wefeed-h5api-bff/subject/${endpoint}?subjectId=${encodeURIComponent(sid)}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(slug)}`;
  const r = await fetch(url, {
    headers: {
      'user-agent': WEB_UA, accept: 'application/json',
      'accept-language': 'en-US,en;q=0.9', referer, origin: host,
      'x-client-info': '{"timezone":"Asia/Kolkata"}', 'x-source': '',
      'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin',
      ...(guestToken ? { 'x-user': guestToken } : {}),
    },
    signal: AbortSignal.timeout(10000),
  });
  captureGuest(r.headers);
  return r.json().catch(() => null);
}

async function sources(id, detailPath, se = 0, ep = 0) {
  const h5 = detailPath && !/^\d+$/.test(String(detailPath))
    ? await detail(detailPath).catch(() => null) : null;
  const info = h5 ? {} : await mobileDetail(id).catch(() => ({}));
  const dubs = h5 && h5.dubs.length ? h5.dubs : dubsOf(info);
  const wanted = [];
  const pick = (pattern) => {
    const dub = dubs.find((d) => pattern.test(d.label));
    if (dub && !wanted.some((w) => w.id === dub.id)) wanted.push(dub);
  };
  pick(/indonesian dub/i);
  pick(/original/i);
  pick(/indonesian sub/i);
  if (!wanted.length) {
    wanted.push({ id: String(id), label: 'Original Audio', detailPath: String(detailPath || '') });
  }

  const out = [];
  const seen = new Set();
  let seq = 0;
  const add = (url, quality, label, codec, headers, via = 'mobile') => {
    if (!isPlayableUrl(url)) return false;
    const key = `${url}|${quality}|${label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    out.push({
      url, quality, label: label || 'Original Audio',
      codec: String(codec || ''), headers: headers || {}, via, seq: seq++,
    });
    return true;
  };

  // 0. MovieBoxWeb: domain player dinamis, play lalu download.
  {
    const host = await resolvePlayerDomain();
    for (const dub of wanted) {
      const slug = dub.detailPath || String(detailPath || '');
      if (!slug || /^\d+$/.test(slug)) continue;
      for (const endpoint of ['play', 'download']) {
        const root = await webPlayJson(host, endpoint, dub.id, slug, se, ep).catch(() => null);
        const data = (root && root.data) || {};
        const streams = (data.streams || data.list || []).filter(Boolean);
        const signCookie = data.signCookie || (root && root.signCookie) || '';
        const signKey = data.signHeaderKey || (root && root.signHeaderKey) || '';
        let found = 0;
        for (const stream of streams) {
          const qualities = String(stream.resolutions || '').split(',')
            .map((q) => parseInt(q, 10)).filter((q) => q > 0);
          const headers = {
            Referer: `${host}/spa/videoPlayPage/movies/${slug}?id=${dub.id}&type=/movie/detail&detailSe=${se}&detailEp=${ep}&lang=en`,
            ...(signCookie ? { Cookie: String(signCookie) } : {}),
            ...(signKey && stream.signCookie ? { [String(signKey)]: String(stream.signCookie) } : {}),
          };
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
    const collect = async (s, e) => {
      const play = await dataOf(
        `/wefeed-mobile-bff/subject-api/play-info/v2?subjectId=${encodeURIComponent(dub.id)}&se=${s}&ep=${e}`
      ).catch(() => null);
      const streams = (play && play.streams) ||
        (play && play.data && play.data.streams) || [];
      let found = 0;
      for (const stream of streams.filter(Boolean)) {
        const quality = parseInt(String(stream.resolutions || '').split(',')[0], 10) || 0;
        const headers = stream.signCookie ? { Cookie: String(stream.signCookie) } : {};
        if (add(stream.url, quality, dub.label, stream.codecName, headers, 'mobile')) found++;
      }
      return found;
    };
    const found = await collect(se, ep);
    if (!found && ep > 0 && !out.length) await collect(0, 0);
  }

  // 2. File siap pakai di detail (resourceDetectors).
  for (const detector of ((info && info.resourceDetectors) || []).filter(Boolean)) {
    for (const res of (detector.resolutionList || []).filter(Boolean)) {
      if (ep > 0 && res.episode && res.episode !== ep) continue;
      if (se > 0 && res.se && res.se !== se) continue;
      add(res.resourceLink || res.url,
        res.resolution || detector.resolution || 0, 'Original Audio', '', {});
    }
    if (detector.downloadUrl) add(detector.downloadUrl, 0, 'Original Audio', '', {});
  }

  // 3. Resource per episode per dub.
  for (const dub of wanted) {
    const res = await dataOf(
      `/wefeed-mobile-bff/subject-api/resource/v2?subjectId=${encodeURIComponent(dub.id)}&se=${se}&ep=${ep}`
    ).catch(() => null);
    const list = ((res && res.list) || []).filter(Boolean);
    const codes = [se * 10000 + ep, se * 100 + ep];
    const chosen = list.filter((item) => codes.includes(item.episode || 0));
    for (const item of chosen.length ? chosen : list) {
      add(item.resourceLink || item.url, item.resolution || 0, dub.label, '', {});
    }
  }

  // 4. Fallback H5 bertoken (jalur lama yang sumbernya terbukti keluar).
  if (!out.length) {
    for (const dub of wanted) {
      const slug = dub.detailPath || (/^\d+$/.test(String(detailPath || '')) ? '' : String(detailPath || ''));
      if (!slug) continue;
      for (const signType of [1, 0]) {
        const data = await h5Request(`/wefeed-h5api-bff/subject/play?subjectId=${encodeURIComponent(dub.id)}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(slug)}&streamSignType=${signType}&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1`, { refererPath: `movies/${slug}?id=${dub.id}&type=/movie/detail&lang=id` }).catch(() => null);
        const streams = (data && data.streams) || [];
        for (const stream of streams.filter(Boolean)) {
          const qualities = String(stream.resolutions || '').split(',').map((q) => parseInt(q, 10)).filter((q) => q > 0);
          for (const quality of qualities.length ? qualities : [0]) add(stream.url, quality, dub.label, stream.codecName, { Referer: 'https://movie-box.co/' }, 'H5');
        }
        if (streams.length) break;
      }
    }
  }
  if (!out.length && se > 0 && ep > 0) {
    const slug = slugOf(info && info.detailUrl) ||
      (/^\d+$/.test(String(detailPath || '')) ? '' : String(detailPath || ''));
    const play = slug ? await webPlay(id, se, ep, slug) : null;
    for (const stream of ((play && play.streams) || []).filter(Boolean)) {
      const qualities = String(stream.resolutions || '').split(',')
        .map((q) => parseInt(q, 10)).filter((q) => q > 0);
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
  return out.map(({ seq: _seq, ...rest }) => rest);
}

module.exports = {
  SECTIONS, home, search, detail, sources, clientToken,
  _test: { clientToken, toItem, canonicalUrl, xClientToken, xTrSignature },
};

'use strict';

// MovieBox lewat API web H5 (wefeed-h5api-bff) — jalur yang sama dengan
// situs web MovieBox, jadi server di region mana pun bisa memakainya
// (API mobile-nya menolak IP luar region). Bahasa id, dub Indonesia
// di urutan paling atas, sama seperti provider Android-nya.

const crypto = require('crypto');

const HOSTS = [
  'https://movie-box.co',
  'https://h5-api.aoneroom.com',
  'https://themoviebox.org',
  'https://123movienow.cc',
];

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
let mainHost = HOSTS[0];
let tokenPromise = null;

function clientToken() {
  const ts = Math.floor(Date.now() / 1000);
  const reversed = String(ts).split('').reverse().join('');
  return `${ts},${crypto.createHash('md5').update(reversed).digest('hex')}`;
}

async function rawRequest(path, { method = 'GET', body = null, refererPath = '' } = {}) {
  let lastError = null;
  for (const host of [mainHost, ...HOSTS.filter((h) => h !== mainHost)]) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: 'https://moviebox01.com',
      Referer: `https://moviebox01.com/${refererPath}`,
      'X-Request-Lang': 'id',
      'X-Client-Info': JSON.stringify({ timezone: 'Asia/Jakarta' }),
      'X-No-High-Risk-Restrict': '0',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : { 'X-Client-Token': clientToken() }),
    };
    let response;
    try {
      response = await fetch(host + path, {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      lastError = err.message;
      continue;
    }
    const xUser = response.headers.get('x-user');
    if (xUser) {
      try { bearer = JSON.parse(xUser).token || bearer; } catch { /* abaikan */ }
    }
    let root;
    try {
      root = await response.json();
    } catch {
      lastError = `non-JSON from ${host}`;
      continue;
    }
    if (root && root.code === 0) {
      mainHost = host;
      return root.data;
    }
    lastError = root ? `${root.code} ${root.message || ''}`.trim() : `respons kosong dari ${host}`;
    // Token basi: buang dan coba host berikutnya dengan client-token.
    if (/invalid token/i.test(lastError)) bearer = '';
  }
  throw new Error(`MovieBox: ${lastError}`);
}

// Pencarian menolak tanpa token; token anonim datang dari respons
// trending/filter pertama (header x-user).
async function ensureToken() {
  if (bearer) return;
  if (!tokenPromise) {
    tokenPromise = rawRequest('/wefeed-h5api-bff/subject/trending?page=1&perPage=1')
      .catch(() => null)
      .finally(() => { tokenPromise = null; });
  }
  await tokenPromise;
}

async function request(path, options) {
  await ensureToken();
  try {
    return await rawRequest(path, options);
  } catch (err) {
    if (/invalid token/i.test(err.message)) {
      bearer = '';
      await ensureToken();
      return rawRequest(path, options);
    }
    throw err;
  }
}

// -------------------------------------------------------------------- parse

function allowedContent(item) {
  const title = String(item.title || '').trim();
  if (!title || item.isPornographic) return false;
  const hay = `${title} ${item.countryName || ''} ${item.genre || ''}`.toLowerCase();
  if (['porn', 'xxx', 'erotic', 'adult film', 'hentai'].some((w) => hay.includes(w))) return false;
  const india = ['india', 'pakistan', 'bangladesh', 'nepal', 'sri lanka', 'bollywood', 'hindi',
    'tamil', 'telugu', 'malayalam', 'kannada', 'punjabi', 'bhojpuri', 'marathi', 'gujarati'];
  return !india.some((w) => new RegExp(`\\b${w}\\b`).test(hay));
}

function toItem(item) {
  if (!item || !item.subjectId || !allowedContent(item)) return null;
  return {
    id: String(item.subjectId),
    title: String(item.title || '').trim(),
    type: [2, 7].includes(item.subjectType) ? 'series' : 'movie',
    poster: item.cover && /^https?:/.test(item.cover.url || '') ? item.cover.url : '',
    year: String(item.releaseDate || '').slice(0, 4),
    genre: String(item.genre || ''),
    country: String(item.countryName || ''),
    rating: String(item.imdbRatingValue || ''),
    detailPath: String(item.detailPath || ''),
  };
}

function toItems(raw) {
  const seen = new Set();
  const out = [];
  for (const item of raw || []) {
    const mapped = toItem(item);
    if (mapped && !seen.has(mapped.id)) {
      seen.add(mapped.id);
      out.push(mapped);
    }
  }
  return out;
}

// ---------------------------------------------------------------------- API

async function filterItems({ genre = 'All', country = 'All', page = 1 }) {
  const data = await request('/wefeed-h5api-bff/subject/filter', {
    method: 'POST',
    body: {
      page, perPage: 20, channelId: 1, classify: 'All',
      country, year: 'All', genre, sort: 'Latest',
    },
  });
  return toItems(data && data.items);
}

async function home(sectionKey, page = 1) {
  const key = String(sectionKey || SECTIONS[0][0]);
  if (key === SECTIONS[0][0]) {
    const data = await request(`/wefeed-h5api-bff/subject/trending?page=${page}&perPage=20`);
    return toItems(data && data.subjectList);
  }
  if (key === SECTIONS[1][0]) return filterItems({ country: 'United States', page });
  if (key === SECTIONS[3][0]) return filterItems({ genre: 'Animation', country: 'Japan', page });
  const [kind, value = ''] = key.split(/:(.*)/s).filter((s) => s !== '');
  if (kind === 'hororindo') return filterItems({ genre: 'Horror', country: 'Indonesia', page });
  if (kind === 'genre') return filterItems({ genre: value, page });
  const data = await request(`/wefeed-h5api-bff/subject/trending?page=${page}&perPage=20`);
  return toItems(data && data.subjectList);
}

async function search(query, page = 1) {
  const data = await request('/wefeed-h5api-bff/subject/search', {
    method: 'POST',
    body: { keyword: query, page, perPage: 20 },
  });
  return toItems(data && data.items);
}

async function detail(detailPath) {
  const data = await request(
    `/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`,
    { refererPath: `movies/${detailPath}` }
  );
  const subject = (data && data.subject) || {};
  const isSeries = [2, 7].includes(subject.subjectType);
  const episodes = [];
  for (const season of ((data && data.resource && data.resource.seasons) || []).filter(Boolean)) {
    const se = season.se || 1;
    const maxEp = Math.min(season.maxEp || 0, 2000);
    for (let ep = 1; ep <= maxEp; ep++) episodes.push({ se, ep, name: `S${se} E${ep}` });
  }
  if (isSeries && !episodes.length) episodes.push({ se: 1, ep: 1, name: 'Episode 1' });
  return {
    id: String(subject.subjectId || ''),
    title: String(subject.title || '').trim(),
    type: isSeries ? 'series' : 'movie',
    poster: subject.cover && subject.cover.url ? subject.cover.url : '',
    year: String(subject.releaseDate || '').slice(0, 4),
    genre: String(subject.genre || ''),
    country: String(subject.countryName || ''),
    rating: String(subject.imdbRatingValue || ''),
    description: String(subject.description || ''),
    detailPath: String(subject.detailPath || detailPath),
    dubs: (subject.dubs || []).filter(Boolean).map((d) => ({
      id: String(d.subjectId || ''),
      label: String(d.lanName || ''),
      detailPath: String(d.detailPath || ''),
    })).filter((d) => d.id),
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

async function playStreams(id, detailPath, se, ep) {
  if (!detailPath) return [];
  const q = `subjectId=${id}&se=${se}&ep=${ep}&detailPath=${detailPath}` +
    '&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
  try {
    const response = await fetch(`https://movie-box.co/wefeed-h5api-bff/subject/play?${q}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36',
        Origin: 'https://movie-box.co',
        Referer: `https://movie-box.co/movies/${detailPath}?id=${id}&type=/movie/detail&detailSe=&detailEp=&lang=en`,
        Accept: 'application/json',
        'x-client-info': '{"timezone":"Asia/Calcutta"}',
        'x-request-lang': 'en',
        'x-vip-restrict': '0',
        'x-no-high-risk-restrict': '0',
        'x-source': '',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return [];
    const root = await response.json().catch(() => null);
    return (root && root.data && root.data.streams) || [];
  } catch { return []; }
}

async function sources(id, detailPath, se = 0, ep = 0) {
  const info = await detail(detailPath);
  const wanted = [];
  const pick = (pattern) => {
    const dub = info.dubs.find((d) => pattern.test(d.label));
    if (dub && !wanted.some((w) => w.id === dub.id)) wanted.push(dub);
  };
  pick(/indonesian dub/i);
  pick(/original/i);
  pick(/indonesian sub/i);
  if (!wanted.length) {
    wanted.push({ id: String(id), label: 'Original Audio', detailPath });
  }

  const out = [];
  const seen = new Set();
  for (const dub of wanted) {
    const streams = await playStreams(dub.id, dub.detailPath || detailPath, se, ep);
    for (const stream of streams.filter(Boolean)) {
      if (!isPlayableUrl(stream.url)) continue;
      const qualities = String(stream.resolutions || '').split(',')
        .map((q) => parseInt(q, 10)).filter((q) => q > 0);
      for (const quality of qualities.length ? qualities : [0]) {
        const key = `${stream.url}|${quality}|${dub.label}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          url: stream.url,
          quality,
          label: dub.label || 'Original Audio',
          codec: String(stream.codecName || ''),
          headers: { Referer: 'https://movie-box.co/' },
        });
      }
    }
  }
  const labelRank = (s) =>
    /indonesian dub/i.test(s.label) ? 0 : /original/i.test(s.label) ? 1 : 2;
  const h264First = (s) => (/h264|avc/i.test(s.codec) ? 0 : 1);
  out.sort((a, b) =>
    labelRank(a) - labelRank(b) || h264First(a) - h264First(b) || b.quality - a.quality);
  return out;
}

module.exports = {
  SECTIONS, home, search, detail, sources, clientToken,
  _test: { clientToken, toItem },
};

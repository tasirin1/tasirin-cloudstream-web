'use strict';
// RedTube (18+) lewat API resmi api.redtube.com untuk katalog/cari/detail,
// halaman embed untuk sumber putar. Scrape www.redtube.com dari IP
// datacenter Koyeb membalas varian halaman tanpa video-box (count 0
// berulang, log 2026-12-26), jadi katalog tidak lagi scrape HTML.
// Trending = searchVideos ordering=mostviewed (tanpa kata cari ordering
// diabaikan API dan hasilnya terbaru; kata generik "sex" memberi tangga
// paling banyak ditonton dunia, terverifikasi views puluhan juta).
const { UA, decodeEntities, fetchPage, pageOf } = require('./adult-common');
const API = 'https://api.redtube.com';
const EMBED = 'https://embed.redtube.com';
const CATS = ['indonesia', 'asian', 'amateur', 'milf', 'teen', 'big tits',
  'anal', 'lesbian', 'latina', 'japanese', 'korean', 'indian', 'thai',
  'threesome', 'pov', 'creampie', 'blowjob', 'hardcore', 'ebony',
  'mature', 'bbw', 'fetish', 'massage', 'public', 'homemade', 'cosplay'];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ...CATS.map((c) => [c.replace(/ /g, '-'),
    `🔞 ${c.replace(/\b\w/g, (x) => x.toUpperCase())} 18+`])];
const apiGet = (path) => fetchPage(API, path, ['redtube.com'], 'redtube-api');
const embedGet = (path) => fetchPage(EMBED, path, ['redtube.com'], 'redtube-embed');
function apiPath(search, page) {
  const q = new URLSearchParams({
    data: 'redtube.Videos.searchVideos', output: 'json',
    search, ordering: 'mostviewed', thumbsize: 'big',
    page: String(pageOf(page)),
  });
  return `/?${q}`;
}
function sectionSearch(key) {
  const cat = String(key || '').replace(/-/g, ' ');
  return CATS.includes(cat) ? cat : 'sex';
}
function toItem(v) {
  const id = String(v.video_id || '');
  if (!/^\d+$/.test(id) || !v.title) return null;
  return { id, title: decodeEntities(v.title),
    poster: String(v.default_thumb || v.thumb || ''),
    year: String(v.duration || ''), type: 'movie', rating: '',
    adult: true, provider: 'redtube', detailPath: id };
}
function parseApi(text) {
  let data = {};
  try { data = JSON.parse(text); } catch { data = {}; }
  const rows = data && Array.isArray(data.videos) ? data.videos : [];
  return rows.map((r) => toItem((r && r.video) || {})).filter(Boolean).slice(0, 60);
}
async function catalog(search, page) {
  const text = await apiGet(apiPath(search, page));
  const items = parseApi(text);
  if (!items.length) {
    // Diagnostik aman: tanpa isi halaman/URL bertoken.
    console.log(JSON.stringify({ event: 'redtube-empty', stage: 'api',
      bytes: text.length }));
  }
  return items;
}
function mediaEndpoint(html) {
  const re = /"format":"(hls|mp4)"[^}]*?"videoUrl":"([^"]+)"|"videoUrl":"([^"]+)"[^}]*?"format":"(hls|mp4)"/g;
  let m; let fallback = '';
  while ((m = re.exec(html))) {
    const fmt = m[1] || m[4];
    let url = (m[2] || m[3]).replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (url.startsWith('/')) url = EMBED + url;
    if (!/^https:\/\//.test(url)) continue;
    if (/\.m3u8/.test(url)) return { direct: url };
    if (fmt === 'hls') return { endpoint: url };
    if (!fallback) fallback = url;
  }
  return fallback ? { endpoint: fallback } : {};
}
function parseMediaJson(text) {
  const headers = { Referer: 'https://www.redtube.com/', 'User-Agent': UA };
  const out = []; const seen = new Set();
  let rows = [];
  try { rows = JSON.parse(text); } catch { rows = []; }
  for (const row of Array.isArray(rows) ? rows : []) {
    const url = String((row && row.videoUrl) || '').replace(/\\\//g, '/');
    if (!/^https:\/\//.test(url) || seen.has(url)) continue;
    seen.add(url);
    const q = Number(row && row.quality) || Number(row && row.height) || 480;
    out.push({ label: `RedTube ${q}p 🔞`, quality: q, codec: '',
      url, headers, via: 'redtube' });
  }
  return out.sort((a, b) => b.quality - a.quality).slice(0, 6);
}
function validId(dp) {
  if (!/^\d+$/.test(String(dp || ''))) throw new Error('detailPath tidak valid');
  return String(dp);
}
module.exports = {
  id: 'redtube', name: '🔞 RedTube 18+', lang: 'en', types: ['Movie'],
  adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => catalog(sectionSearch(section), page),
  search: async (query, page) =>
    catalog(String(query || 'sex').slice(0, 100) || 'sex', page),
  detail: async (dp) => {
    const id = validId(dp);
    const q = new URLSearchParams({ data: 'redtube.Videos.getVideoById',
      output: 'json', video_id: id });
    let item = null;
    try {
      const data = JSON.parse(await apiGet(`/?${q}`));
      item = toItem(data.video || {});
    } catch { item = null; }
    if (!item) item = { id, title: id, poster: '', year: '', adult: true, provider: 'redtube', detailPath: id };
    return { ...item, description: '', genre: '🔞 18+', country: '',
      episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
  },
  loadLinks: async (id, dp) => {
    const vid = validId(dp || id);
    const html = await embedGet(`/?id=${vid}`);
    const { direct, endpoint } = mediaEndpoint(html);
    if (direct) {
      return { sources: [{ label: 'RedTube HLS 🔞', quality: 720,
        codec: '', url: direct, via: 'redtube',
        headers: { Referer: 'https://www.redtube.com/', 'User-Agent': UA } }],
      captions: [] };
    }
    if (!endpoint) {
      console.log(JSON.stringify({ event: 'redtube-empty', stage: 'embed',
        bytes: html.length, hasMedia: html.includes('mediaDefinitions') }));
      return { sources: [], captions: [] };
    }
    const ep = new URL(endpoint);
    if (!(ep.hostname === 'redtube.com' ||
        ep.hostname.endsWith('.redtube.com'))) {
      return { sources: [], captions: [] };
    }
    return { sources: parseMediaJson(
      await embedGet(ep.pathname + ep.search)), captions: [] };
  },
  _parseApi: parseApi, _mediaEndpoint: mediaEndpoint,
  _parseMediaJson: parseMediaJson, _sectionSearch: sectionSearch,
  _apiPath: apiPath,
};

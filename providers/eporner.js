'use strict';
// Provider Eporner (18+), pola sama XVideos: katalog + sumber MP4.
// API publik v2 untuk daftar/cari; halaman video untuk sumber MP4.
const { UA, decodeEntities, fetchPage, pageOf, unescapeUrl } =
  require('./adult-common');
const BASE = 'https://www.eporner.com';
const HOSTS = ['www.eporner.com', 'eporner.com'];
const CATS = [['asian', 'Asian'], ['amateur', 'Amateur'], ['anal', 'Anal'],
  ['bbw', 'BBW'], ['big-tits', 'Big Tits'], ['blowjob', 'Blowjob'],
  ['creampie', 'Creampie'], ['hardcore', 'Hardcore'],
  ['homemade', 'Homemade'], ['indian', 'Indian'], ['japanese', 'Japanese'],
  ['latina', 'Latina'], ['lesbian', 'Lesbian'], ['milf', 'MILF'],
  ['pov', 'POV'], ['teen', 'Teen 18+'], ['thai', 'Thai'],
  ['threesome', 'Threesome']];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ...CATS.map(([key, name]) => [key, `🔞 ${name} 18+`])];
const get = (path) => fetchPage(BASE, path, HOSTS, 'eporner');
function apiPath(query, page) {
  const p = pageOf(page);
  return `/api/v2/video/search/?query=${encodeURIComponent(query || 'all')}` +
    `&per_page=30&page=${p}&thumbsize=big&order=top-weekly&format=json`;
}
function parseApi(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const videos = Array.isArray(data && data.videos) ? data.videos : [];
  return videos.filter((v) => v && v.id && v.title).slice(0, 60).map((v) => ({
    id: String(v.id),
    title: decodeEntities(v.title),
    poster: String((v.default_thumb && v.default_thumb.src) || ''),
    year: decodeEntities(v.length_min || ''),
    type: 'movie', rating: v.rate ? String(v.rate) : '',
    adult: true, provider: 'eporner',
    detailPath: String(v.id),
  }));
}
function parseSources(html) {
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const out = []; const seen = new Set();
  const re = /https?:\\?\/\\?\/[^"'\\\s]+\.mp4(?:\?[^"'\\\s]*)?/g;
  let m;
  while ((m = re.exec(html))) {
    const url = unescapeUrl(m[0].replace(/\\\//g, '/'));
    if (seen.has(url)) continue;
    seen.add(url);
    const q = Number((/(\d{3,4})p/.exec(url) || [])[1]) || 480;
    out.push({ label: `Eporner ${q}p 🔞`, quality: q, codec: '', url,
      headers, via: 'eporner' });
    if (out.length >= 6) break;
  }
  return out.sort((a, b) => b.quality - a.quality);
}
function detailPathOf(dp) {
  const id = String(dp || '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('detailPath tidak valid');
  return id;
}
module.exports = {
  id: 'eporner', name: '🔞 Eporner 18+', lang: 'en', types: ['Movie'],
  adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseApi(await get(apiPath(
    !section || section === 'trending' ? 'all' : section, page))),
  search: async (query, page) => parseApi(await get(apiPath(query, page))),
  detail: async (dp) => {
    const id = detailPathOf(dp);
    const items = parseApi(await get(apiPath(id, 1)));
    const item = items.find((x) => x.id === id) || {};
    return { id, adult: true, provider: 'eporner', detailPath: id,
      title: item.title || id, poster: item.poster || '', year: '',
      type: 'movie', rating: '', description: '', genre: '🔞 18+',
      country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
  },
  loadLinks: async (id, dp) => {
    const vid = detailPathOf(dp || id);
    const html = await get(`/video-${vid}/`);
    return { sources: parseSources(html), captions: [] };
  },
  _parseApi: parseApi, _parseSources: parseSources, _apiPath: apiPath,
};

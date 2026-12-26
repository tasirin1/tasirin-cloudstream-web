'use strict';
// Provider SexVid (18+), layout sama XVideos. detailPath = slug .html.
// Beranda = Most Viewed This Month (trending), kategori /c/<slug>/,
// sumber MP4 get_file bertoken v-acctoken (terverifikasi 2026-12-26
// Range 206; tanpa token 403, jadi hanya URL bertoken yang dipakai).
const { UA, decodeEntities, fetchPage, pageOf, posterFromBlock,
  unescapeUrl } = require('./adult-common');
const BASE = 'https://www.sexvid.xxx';
const HOSTS = ['www.sexvid.xxx', 'sexvid.xxx'];
const CATS = [['asian', 'Asian'], ['amateur', 'Amateur'], ['anal', 'Anal'],
  ['bbw', 'BBW'], ['big-boobs', 'Big Boobs'], ['blowjobs', 'Blowjobs'],
  ['chinese', 'Chinese'], ['cream-pie', 'Creampie'], ['hardcore', 'Hardcore'],
  ['homemade', 'Homemade'], ['indian', 'Indian'], ['japanese', 'Japanese'],
  ['latina', 'Latina'], ['lesbian', 'Lesbian'], ['milf', 'MILF'],
  ['pov', 'POV'], ['public', 'Public'], ['teens', 'Teen 18+'],
  ['thai', 'Thai'], ['threesome', 'Threesome']];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ...CATS.map(([key, name]) => [key, `🔞 ${name} 18+`])];
function sectionPath(key, page) {
  const p = pageOf(page);
  if (!key || key === 'trending' || !CATS.some(([k]) => k === key)) {
    return p === 1 ? '/' : `/p/${p}/`;
  }
  return p === 1 ? `/c/${key}/` : `/c/${key}/${p}/`;
}
const get = (path) => fetchPage(BASE, path, HOSTS, 'sexvid');
function parseList(html) {
  const items = []; const seen = new Set();
  const re = /<a href=["'](?:https?:\/\/(?:www\.)?sexvid\.xxx)?\/([a-z0-9-]+)\.html["'] title="([^"]*)" class="thumb[^"]*"[^>]*>([\s\S]{0,3000}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (seen.has(m[1])) continue;
    const title = decodeEntities(m[2]);
    if (!title) continue;
    const poster = posterFromBlock(m[3]);
    const dur = (/class="[^"]*duration[^"]*"[^>]*>([^<]+)</i.exec(m[3]) || [])[1] || '';
    seen.add(m[1]);
    items.push({ id: m[1], title, poster, year: decodeEntities(dur),
      type: 'movie', rating: '', adult: true, provider: 'sexvid',
      detailPath: m[1] });
    if (items.length >= 60) break;
  }
  return items;
}
function parseDetail(html, detailPath) {
  return { id: detailPath, adult: true, provider: 'sexvid', detailPath,
    title: decodeEntities((/property="og:title" content="([^"]*)"/.exec(html) || [])[1] || detailPath),
    poster: ((/property="og:image" content="([^"]*)"/.exec(html) || [])[1] || '').replace(/&amp;/g, '&'),
    year: '', type: 'movie', rating: '', description: '', genre: '🔞 18+',
    country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
}
function parseSources(html) {
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const out = []; const seen = new Set();
  // v-acctoken tidak harus parameter pertama query.
  const re = /https:\/\/www\.sexvid\.xxx\/get_file\/[^"'\s]{1,300}?\/\d+(?:_(\d+)p)?\.mp4\/?\?[^"'\s]{0,300}?\bv-acctoken=[^"'\s&]+(?:&[^"'\s]*)?/g;
  let m;
  while ((m = re.exec(html))) {
    const url = unescapeUrl(m[0]);
    if (seen.has(url)) continue;
    seen.add(url);
    const q = Number(m[1]) || 480;
    out.push({ label: `SexVid ${q}p 🔞`, quality: q, codec: '', url,
      headers, via: 'sexvid' });
  }
  return out.sort((a, b) => b.quality - a.quality).slice(0, 6);
}
function detailUrl(detailPath) {
  if (!/^[a-z0-9-]+$/i.test(String(detailPath || ''))) {
    throw new Error('detailPath tidak valid');
  }
  return `/${detailPath}.html`;
}
module.exports = {
  id: 'sexvid', name: '🔞 SexVid 18+', lang: 'en', types: ['Movie'],
  adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseList(await get(sectionPath(section, page))),
  // Pencarian bebas sexvid tidak punya rute GET yang jalan (404);
  // kata yang cocok kategori memakai kategori itu, selain itu trending.
  search: async (query, page) => {
    const slug = String(query || '').toLowerCase().trim().replace(/\s+/g, '-');
    return parseList(await get(sectionPath(
      CATS.some(([k]) => k === slug) ? slug : 'trending', page)));
  },
  detail: async (dp) => parseDetail(await get(detailUrl(dp)), dp),
  loadLinks: async (id, dp) => ({ sources: parseSources(await get(detailUrl(dp || id))), captions: [] }),
  _parseList: parseList, _parseDetail: parseDetail,
  _parseSources: parseSources, _sectionPath: sectionPath,
};

'use strict';
// Provider PornTrex (18+), layout sama XVideos. detailPath="<id>~<slug>".
// Trending /most-popular/, kategori/cari /search/<kata>/, sumber MP4
// get_file per kualitas (terverifikasi 2026-12-26 Range 206).
const { UA, decodeEntities, fetchPage, pageOf, posterFromBlock } = require('./adult-common');
const { boundBlock, unescapeUrl } = require('./adult-common');
const BASE = 'https://www.porntrex.com';
const HOSTS = ['www.porntrex.com', 'porntrex.com'];
const CATS = ['indonesia', 'asian', 'amateur', 'milf', 'teen', 'big tits',
  'anal', 'lesbian', 'latina', 'japanese', 'korean', 'indian', 'thai',
  'threesome', 'pov', 'creampie', 'blowjob', 'hardcore', 'ebony',
  'mature', 'bbw', 'fetish', 'massage', 'public', 'homemade', 'cosplay'];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ...CATS.map((c) => [c.replace(/ /g, '-'),
    `🔞 ${c.replace(/\b\w/g, (x) => x.toUpperCase())} 18+`])];
function sectionPath(key, page) {
  const p = pageOf(page);
  if (!key || key === 'trending' ||
      !CATS.includes(String(key).replace(/-/g, ' '))) {
    return p === 1 ? '/most-popular/' : `/most-popular/${p}/`;
  }
  const q = encodeURIComponent(String(key).replace(/-/g, ' '));
  return p === 1 ? `/search/${q}/` : `/search/${q}/${p}/`;
}
const get = (path) => fetchPage(BASE, path, HOSTS, 'porntrex');
function parseList(html) {
  const items = []; const seen = new Set();
  for (const rawBlock of String(html || '').split('thumb-item').slice(1)) {
    const block = boundBlock(rawBlock);
    const link = /href=["'](?:https?:\/\/(?:www\.)?porntrex\.com)?\/video\/(\d+)\/([^"']+)["']/i.exec(block);
    if (!link || seen.has(link[1])) continue;
    const slug = link[2].replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 150) || 'video';
    const title = decodeEntities((/alt="([^"]*)"/i.exec(block) || [])[1] || slug);
    if (!title) continue;
    const poster = posterFromBlock(block);
    const dur = (/class="[^"]*duration[^"]*"[^>]*>([^<]+)</i.exec(block) || [])[1] || '';
    seen.add(link[1]);
    items.push({ id: link[1], title, poster, year: decodeEntities(dur),
      type: 'movie', rating: '', adult: true, provider: 'porntrex',
      detailPath: `${link[1]}~${slug}` });
    if (items.length >= 60) break;
  }
  return items;
}
function parseDetail(html, detailPath) {
  return { id: String(detailPath).split('~')[0], adult: true,
    provider: 'porntrex', detailPath,
    title: decodeEntities((/property="og:title" content="([^"]*)"/.exec(html) || [])[1] || detailPath),
    poster: ((/property="og:image" content="([^"]*)"/.exec(html) || [])[1] || '').replace(/&amp;/g, '&'),
    year: '', type: 'movie', rating: '', description: '', genre: '🔞 18+',
    country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
}
function parseSources(html) {
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const out = []; const seen = new Set();
  const re = /https:\/\/www\.porntrex\.com\/get_file\/[^"']{1,300}?\/(\d+)(?:_(\d+)p)?\.mp4\//g;
  let m;
  while ((m = re.exec(html))) {
    const url = unescapeUrl(m[0]);
    if (seen.has(url)) continue;
    seen.add(url);
    const q = Number(m[2]) || 480;
    out.push({ label: `PornTrex ${q}p 🔞`, quality: q, codec: '', url,
      headers, via: 'porntrex' });
  }
  return out.sort((a, b) => b.quality - a.quality).slice(0, 6);
}
function detailUrl(detailPath) {
  const [id, slug] = String(detailPath || '').split('~');
  if (!/^\d+$/.test(id || '')) throw new Error('detailPath tidak valid');
  const s = String(slug || 'video').replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 150) || 'video';
  return `/video/${id}/${s}`;
}
module.exports = {
  id: 'porntrex', name: '🔞 PornTrex 18+', lang: 'en', types: ['Movie'],
  adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseList(await get(sectionPath(section, page))),
  search: async (query, page) => { const p = pageOf(page);
    const q = encodeURIComponent(String(query || '').slice(0, 100));
    return parseList(await get(p === 1 ? `/search/${q}/` : `/search/${q}/${p}/`)); },
  detail: async (dp) => parseDetail(await get(detailUrl(dp)), dp),
  loadLinks: async (id, dp) => ({ sources: parseSources(await get(detailUrl(dp || id))), captions: [] }),
  _parseList: parseList, _parseDetail: parseDetail,
  _parseSources: parseSources, _sectionPath: sectionPath,
};

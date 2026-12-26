'use strict';
// Provider PornHub (18+), layout sama XVideos. detailPath = viewkey.
// Kategori pertama trending/paling banyak ditonton dunia (?o=mv,
// terverifikasi 2026-12-26 keluar item + sumber HLS mediaDefinitions);
// kategori lain pencarian terurut most-viewed.
const { UA, decodeEntities, fetchPage, pageOf } = require('./adult-common');
const BASE = 'https://www.pornhub.com';
const HOSTS = ['www.pornhub.com', 'pornhub.com'];
const CATS = ['indonesia', 'asian', 'amateur', 'milf', 'teen', 'big tits',
  'anal', 'lesbian', 'latina', 'japanese', 'korean', 'indian', 'thai',
  'threesome', 'pov', 'creampie', 'blowjob', 'hardcore', 'ebony',
  'mature', 'bbw', 'fetish', 'massage', 'public', 'homemade', 'cosplay'];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ['terbaru', '🔞 Terbaru 18+'],
  ...CATS.map((c) => [c.replace(/ /g, '-'),
    `🔞 ${c.replace(/\b\w/g, (x) => x.toUpperCase())} 18+`])];
function sectionPath(key, page) {
  const p = pageOf(page);
  if (key === 'terbaru') return `/video?o=cm&page=${p}`;
  if (!key || key === 'trending' ||
      !CATS.includes(String(key).replace(/-/g, ' '))) {
    return `/video?o=mv&page=${p}`;
  }
  const q = encodeURIComponent(String(key).replace(/-/g, ' '));
  return `/video/search?search=${q}&o=mv&page=${p}`;
}
const get = (path) => fetchPage(BASE, path, HOSTS, 'pornhub');
function parseList(html) {
  const items = []; const seen = new Set();
  for (const block of String(html || '').split('pcVideoListItem').slice(1)) {
    const vk = (/data-video-vkey="([a-z0-9]+)"/i.exec(block) || [])[1];
    if (!vk || seen.has(vk)) continue;
    const title = decodeEntities(
      (/class="[^"]*linkVideoThumb[^"]*"[^>]*title="([^"]*)"/i.exec(block) || [])[1] ||
      (/href="\/view_video\.php\?viewkey=[^"]*" title="([^"]*)"/i.exec(block) || [])[1] ||
      (/title="([^"]*)" class="[^"]*linkVideoThumb/i.exec(block) || [])[1] || '');
    if (!title) continue;
    const poster = ((/data-image="(https:\/\/[^"]+)"/i.exec(block) || [])[1] ||
      (/<img src="(https:\/\/[^"]+)"/i.exec(block) || [])[1] || '')
      .replace(/&amp;/g, '&');
    const dur = (/<var class="duration">([^<]+)<\/var>/i.exec(block) || [])[1] || '';
    seen.add(vk);
    items.push({ id: vk, title, poster, year: decodeEntities(dur),
      type: 'movie', rating: '', adult: true, provider: 'pornhub',
      detailPath: vk });
    if (items.length >= 60) break;
  }
  return items;
}
function parseDetail(html, detailPath) {
  return { id: detailPath, adult: true, provider: 'pornhub', detailPath,
    title: decodeEntities((/property="og:title" content="([^"]*)"/.exec(html) || [])[1] || detailPath),
    poster: ((/property="og:image" content="([^"]*)"/.exec(html) || [])[1] || '').replace(/&amp;/g, '&'),
    year: '', type: 'movie', rating: '', description: '', genre: '🔞 18+',
    country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
}
function parseSources(html) {
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const out = []; const seen = new Set();
  // mediaDefinitions: [{"format":"hls","quality":"720","videoUrl":"https:\/\/..."}]
  const re = /"format":"(hls|mp4)"[^}]*?"videoUrl":"([^"]+)"|"videoUrl":"([^"]+)"[^}]*?"format":"(hls|mp4)"/g;
  let m;
  while ((m = re.exec(html))) {
    const url = (m[2] || m[3]).replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!/^https:\/\//.test(url) || seen.has(url)) continue;
    // Kualitas dari entri yang sama: cari mundur "quality":"NNN".
    const before = html.slice(Math.max(0, m.index - 300), m.index + m[0].length);
    const q = Number((/"quality":"(\d+)"/.exec(before) || [])[1]) || 480;
    seen.add(url);
    out.push({ label: `PornHub ${q}p 🔞`, quality: q, codec: '', url,
      headers, via: 'pornhub' });
  }
  const byQ = new Map();
  for (const s of out.sort((a, b) => b.quality - a.quality)) {
    if (!byQ.has(s.quality)) byQ.set(s.quality, s);
  }
  return [...byQ.values()].slice(0, 6);
}
function detailUrl(detailPath) {
  if (!/^[a-z0-9]+$/i.test(String(detailPath || ''))) {
    throw new Error('detailPath tidak valid');
  }
  return `/view_video.php?viewkey=${detailPath}`;
}
module.exports = {
  id: 'pornhub', name: '🔞 PornHub 18+', lang: 'en', types: ['Movie'], adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseList(await get(sectionPath(section, page))),
  search: async (query, page) => parseList(await get(
    `/video/search?search=${encodeURIComponent(String(query || '').slice(0, 100))}&o=mv&page=${pageOf(page)}`)),
  detail: async (dp) => parseDetail(await get(detailUrl(dp)), dp),
  loadLinks: async (id, dp) => ({ sources: parseSources(await get(detailUrl(dp || id))), captions: [] }),
  _parseList: parseList, _parseDetail: parseDetail, _parseSources: parseSources, _sectionPath: sectionPath,
};

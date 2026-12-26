'use strict';
// Provider XNXX (18+), layout sama XVideos. Mesin sama (html5player),
// detailPath = "<eid>~<slug>". Kategori pertama trending dunia (/best,
// tangga paling banyak ditonton, terverifikasi 2026-12-26 keluar item
// + sumber HLS/MP4); kategori lain via /search/<kata> (terverifikasi).
const { UA, decodeEntities, fetchPage, pageOf, posterFromBlock, safeDecode } = require('./adult-common');
const { boundBlock, unescapeUrl } = require('./adult-common');
const BASE = 'https://www.xnxx.com';
const HOSTS = ['www.xnxx.com', 'xnxx.com'];
const CATS = ['indonesia', 'asian', 'amateur', 'milf', 'teen', 'big tits',
  'anal', 'lesbian', 'latina', 'japanese', 'korean', 'indian', 'thai',
  'threesome', 'pov', 'creampie', 'blowjob', 'hardcore', 'ebony',
  'mature', 'bbw', 'fetish', 'massage', 'public', 'homemade', 'cosplay'];
const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
  ...CATS.map((c) => [c.replace(/ /g, '-'),
    `🔞 ${c.replace(/\b\w/g, (x) => x.toUpperCase())} 18+`])];
function sectionPath(key, page, now = new Date()) {
  const p = pageOf(page);
  if (!key || key === 'trending' || !CATS.includes(String(key).replace(/-/g, ' '))) {
    if (p === 1) return '/best';
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    return `/best/${ym}/${p - 1}`;
  }
  const q = encodeURIComponent(String(key).replace(/-/g, ' '));
  return p === 1 ? `/search/${q}` : `/search/${q}/${p - 1}`;
}
const get = (path) => fetchPage(BASE, path, HOSTS, 'xnxx');
function parseList(html) {
  const items = []; const seen = new Set();
  for (const rawBlock of String(html || '').split('thumb-block').slice(1)) {
    const block = boundBlock(rawBlock);
    const link = /href=["'](?:https?:\/\/[^/'"]+)?\/video-([a-z0-9]+)\/([^"']+)["']/i.exec(block);
    if (!link || seen.has(link[1])) continue;
    const slug = safeDecode(link[2]).replace(/[^A-Za-z0-9._~-]/g, '')
      .slice(0, 150) || 'video';
    const titleMatch = /<p class="title"><a[^>]*title="([^"]*)"/i.exec(block) ||
      /alt="([^"]*)"/i.exec(block);
    const title = decodeEntities(titleMatch ? titleMatch[1] : slug);
    if (!title) continue;
    const poster = posterFromBlock(block);
    const dur = (/<span class="duration">([^<]+)<\/span>/i.exec(block) || [])[1] || '';
    seen.add(link[1]);
    items.push({ id: link[1], title, poster,
      year: decodeEntities(dur), type: 'movie', rating: '', adult: true,
      provider: 'xnxx', detailPath: `${link[1]}~${slug}` });
    if (items.length >= 60) break;
  }
  return items;
}
function parseDetail(html, detailPath) {
  const eid = String(detailPath || '').split('~')[0];
  return { id: eid, adult: true, provider: 'xnxx', detailPath,
    title: decodeEntities((/html5player\.setVideoTitle\('([^']*)'\)/.exec(html) || [])[1] || eid),
    poster: ((/html5player\.setThumbUrl\('([^']*)'\)/.exec(html) || [])[1] || '').replace(/&amp;/g, '&'),
    year: '', type: 'movie', rating: '', description: '', genre: '🔞 18+',
    country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
}
function parseSources(html) {
  const pick = (n) => { const m = new RegExp(`html5player\\.${n}\\('([^']*)'\\)`).exec(html);
    return m ? unescapeUrl(m[1]) : ''; };
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const out = [];
  const hls = pick('setVideoHLS'), high = pick('setVideoUrlHigh'), low = pick('setVideoUrlLow');
  if (/^https:\/\//.test(hls)) out.push({ label: 'XNXX HLS 🔞', quality: 720, codec: '', url: hls, headers, via: 'xnxx' });
  if (/^https:\/\//.test(high)) out.push({ label: 'XNXX MP4 🔞', quality: 480, codec: '', url: high, headers, via: 'xnxx' });
  if (/^https:\/\//.test(low) && low !== high) out.push({ label: 'XNXX MP4 rendah 🔞', quality: 240, codec: '', url: low, headers, via: 'xnxx' });
  return out;
}
function detailUrl(detailPath) {
  const [eid, slug] = String(detailPath || '').split('~');
  if (!/^[a-z0-9]+$/i.test(eid || '')) throw new Error('detailPath tidak valid');
  const s = String(slug || 'video').replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 150) || 'video';
  return `/video-${eid}/${s}`;
}
module.exports = {
  id: 'xnxx', name: '🔞 XNXX 18+', lang: 'en', types: ['Movie'], adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseList(await get(sectionPath(section, page))),
  search: async (query, page) => { const p = pageOf(page);
    const q = encodeURIComponent(String(query || '').slice(0, 100));
    return parseList(await get(p === 1 ? `/search/${q}` : `/search/${q}/${p - 1}`)); },
  detail: async (dp) => parseDetail(await get(detailUrl(dp)), dp),
  loadLinks: async (id, dp) => ({ sources: parseSources(await get(detailUrl(dp || id))), captions: [] }),
  _parseList: parseList, _parseDetail: parseDetail, _parseSources: parseSources, _sectionPath: sectionPath,
};

'use strict';
// Pabrik provider keluarga MindGeek (RedTube/YouPorn/Tube8, 18+),
// layout sama XVideos. detailPath = id numerik. Sumber: mediaDefinitions
// menunjuk endpoint /media/hls/?s=... yang membalas JSON daftar kualitas
// HLS (terverifikasi 2026-12-26: katalog + JSON + Range HLS 206).
const { UA, decodeEntities, fetchPage, pageOf } = require('./adult-common');
const CATS = ['indonesia', 'asian', 'amateur', 'milf', 'teen', 'big tits',
  'anal', 'lesbian', 'latina', 'japanese', 'korean', 'indian', 'thai',
  'threesome', 'pov', 'creampie', 'blowjob', 'hardcore', 'ebony',
  'mature', 'bbw', 'fetish', 'massage', 'public', 'homemade', 'cosplay'];
function make(cfg) {
  const SECTIONS = [['trending', '🔞 Trending Dunia 18+'],
    ...CATS.map((c) => [c.replace(/ /g, '-'),
      `🔞 ${c.replace(/\b\w/g, (x) => x.toUpperCase())} 18+`])];
  const get = (path) => fetchPage(cfg.base, path, cfg.hosts, cfg.id);
  function sectionPath(key, page) {
    const p = pageOf(page);
    if (!key || key === 'trending' ||
        !CATS.includes(String(key).replace(/-/g, ' '))) {
      return cfg.trending(p);
    }
    return cfg.search(String(key).replace(/-/g, ' '), p);
  }
  function parseList(html) {
    const items = []; const seen = new Set();
    for (const block of String(html || '').split('data-testid="video-box"').slice(1)) {
      const id = (cfg.linkRe.exec(block) || [])[1];
      if (!id || seen.has(id)) continue;
      const title = decodeEntities(
        (/aria-label="([^"]*)"/i.exec(block) || [])[1] ||
        (/title="([^"]*)"/i.exec(block) || [])[1] ||
        (/alt="([^"]*)"/i.exec(block) || [])[1] || '');
      if (!title) continue;
      const poster = ((/data-src="(https:\/\/[^"]+\.jpg[^"]*)"/i.exec(block) || [])[1] ||
        (/data-srcset="(https:\/\/[^"\s]+)/i.exec(block) || [])[1] || '')
        .replace(/&amp;/g, '&');
      const dur = (/<var[^>]*>([^<]+)<\/var>/i.exec(block) || [])[1] ||
        (/class="[^"]*duration[^"]*"[^>]*>([^<]+)</i.exec(block) || [])[1] || '';
      seen.add(id);
      items.push({ id, title, poster, year: decodeEntities(dur),
        type: 'movie', rating: '', adult: true, provider: cfg.id,
        detailPath: id });
      if (items.length >= 60) break;
    }
    if (items.length) return items;
    // Cadangan: varian markup tanpa data-testid video-box (mis.
    // gerbang umur/region di IP datacenter) — pindai tautan video
    // + judul/poster di sekitarnya.
    const re = new RegExp(cfg.linkRe.source, 'g');
    let m;
    while ((m = re.exec(String(html || ''))) && items.length < 60) {
      const id = m[1];
      if (!id || seen.has(id)) continue;
      const around = String(html).slice(m.index, m.index + 1200);
      const title = decodeEntities(
        (/aria-label="([^"]*)"/i.exec(around) || [])[1] ||
        (/title="([^"]*)"/i.exec(around) || [])[1] ||
        (/alt="([^"]*)"/i.exec(around) || [])[1] || '');
      if (!title) continue;
      const poster = ((/(?:data-src|src)="(https:\/\/[^"]+\.jpg[^"]*)"/i
        .exec(around) || [])[1] || '').replace(/&amp;/g, '&');
      seen.add(id);
      items.push({ id, title, poster, year: '', type: 'movie',
        rating: '', adult: true, provider: cfg.id, detailPath: id });
    }
    return items;
  }
  function parseDetail(html, detailPath) {
    return { id: detailPath, adult: true, provider: cfg.id, detailPath,
      title: decodeEntities((/property="og:title" content="([^"]*)"/.exec(html) || [])[1] || detailPath),
      poster: ((/property="og:image" content="([^"]*)"/.exec(html) || [])[1] || '').replace(/&amp;/g, '&'),
      year: '', type: 'movie', rating: '', description: '', genre: '🔞 18+',
      country: '', episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }] };
  }
  // URL endpoint media dari mediaDefinitions (hls didahulukan).
  function mediaEndpoint(html) {
    const re = /"format":"(hls|mp4)"[^}]*?"videoUrl":"([^"]+)"|"videoUrl":"([^"]+)"[^}]*?"format":"(hls|mp4)"/g;
    let m; let fallback = '';
    while ((m = re.exec(html))) {
      const fmt = m[1] || m[4];
      let url = (m[2] || m[3]).replace(/\\\//g, '/').replace(/&amp;/g, '&');
      if (url.startsWith('/')) url = cfg.base + url;
      if (!/^https:\/\//.test(url)) continue;
      if (/\.m3u8/.test(url)) return { direct: url };
      if (fmt === 'hls') return { endpoint: url };
      if (!fallback) fallback = url;
    }
    return fallback ? { endpoint: fallback } : {};
  }
  function parseMediaJson(text) {
    const headers = { Referer: `${cfg.base}/`, 'User-Agent': UA };
    const out = []; const seen = new Set();
    let rows = [];
    try { rows = JSON.parse(text); } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const url = String(row.videoUrl || '').replace(/\\\//g, '/');
      if (!/^https:\/\//.test(url) || seen.has(url)) continue;
      seen.add(url);
      const q = Number(row.quality) || 480;
      out.push({ label: `${cfg.label} ${q}p 🔞`, quality: q, codec: '',
        url, headers, via: cfg.id });
    }
    return out.sort((a, b) => b.quality - a.quality).slice(0, 6);
  }
  function detailUrl(detailPath) {
    if (!/^\d+$/.test(String(detailPath || ''))) {
      throw new Error('detailPath tidak valid');
    }
    return cfg.detail(detailPath);
  }
  return {
    id: cfg.id, name: cfg.name, lang: 'en', types: ['Movie'], adult: true,
    sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
    home: async (section, page) => {
      const items = parseList(await get(sectionPath(section, page)));
      if (items.length || !cfg.fallbacks) return items;
      for (const path of cfg.fallbacks(pageOf(page))) {
        try {
          const alt = parseList(await get(path));
          if (alt.length) return alt;
        } catch { /* coba jalur berikutnya */ }
      }
      return items;
    },
    search: async (query, page) => parseList(await get(
      cfg.search(String(query || '').slice(0, 100), pageOf(page)))),
    detail: async (dp) => parseDetail(await get(detailUrl(dp)), dp),
    loadLinks: async (id, dp) => {
      const html = await get(detailUrl(dp || id));
      const { direct, endpoint } = mediaEndpoint(html);
      if (direct) {
        return { sources: [{ label: `${cfg.label} HLS 🔞`, quality: 720,
          codec: '', url: direct, via: cfg.id,
          headers: { Referer: `${cfg.base}/`, 'User-Agent': UA } }],
        captions: [] };
      }
      if (!endpoint) return { sources: [], captions: [] };
      const path = endpoint.slice(cfg.base.length);
      return { sources: parseMediaJson(await get(path)), captions: [] };
    },
    _parseList: parseList, _parseDetail: parseDetail,
    _mediaEndpoint: mediaEndpoint, _parseMediaJson: parseMediaJson,
    _sectionPath: sectionPath,
  };
}
module.exports = { make };

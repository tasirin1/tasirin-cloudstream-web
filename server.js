'use strict';

const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const dns = require('dns').promises;
const providers = require('./providers');
const { ProxyAgent, Agent, fetch: undiciFetch } = require('undici');
function makeWarpDispatcher(raw) {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (!/^(https?|socks5):$/.test(u.protocol)) throw new Error('skema proxy tidak didukung');
    return new ProxyAgent(raw);
  } catch (err) {
    console.log(`[log] WARP_PROXY tidak valid (${err.message}), jalan langsung tanpa WARP`);
    return undefined;
  }
}
const warpDispatcher = makeWarpDispatcher(process.env.WARP_PROXY);
const VERSION = require('./package.json').version;
const STARTED_AT = Date.now();

const DEFAULT_REPOS = [
  'https://raw.githubusercontent.com/tasirin1/moviebox-tasirin/main/repo.json',
];
const CATALOG_TTL_MS = 10 * 60 * 1000;
const MAX_CHAT_HISTORY = 100;
const MAX_MEMBERS_PER_ROOM = 50;
const MAX_ROOMS = 500;

function parseRepos(raw) {
  if (!raw || !String(raw).trim()) return [...DEFAULT_REPOS];
  return String(raw)
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
}

function cleanText(value, max) {
  // Bentuk aneh (objek/array) jangan jadi "[object Object]".
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, max);
}
// Gerbang konkurensi provider: cap global + cap per-IP. Satu IP
// rakus tidak boleh menghabiskan semua slot global (regresi cap
// global 24 saja), dan pemanggil yang tidak ke upstream
// (cache-hit/sections) tidak ikut antre di gerbang ini.
function createConcurrencyGate(globalMax, perIpMax) {
  let active = 0;
  const byIp = new Map();
  return {
    acquire(ip) {
      const key = ip || 'unknown';
      if (active >= globalMax || (byIp.get(key) || 0) >= perIpMax) {
        return null;
      }
      active++;
      byIp.set(key, (byIp.get(key) || 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active--;
        const left = (byIp.get(key) || 1) - 1;
        if (left <= 0) byIp.delete(key); else byIp.set(key, left);
      };
    },
    get active() { return active; },
  };
}
const busyError = () => {
  const err = new Error('server sibuk, tunggu sebentar');
  err.status = 429;
  return err;
};

function cleanRoomCode(value) {
  return cleanText(value, 12).toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizePlugin(plugin, repoName) {
  if (!plugin || typeof plugin !== 'object') return null;
  const name = cleanText(plugin.name || plugin.internalName, 120);
  if (!name) return null;
  return {
    name,
    internalName: cleanText(plugin.internalName, 120),
    version: plugin.version == null ? '' : String(plugin.version).slice(0, 30),
    description: cleanText(plugin.description, 400),
    iconUrl: isHttpUrl(plugin.iconUrl) ? plugin.iconUrl.replace(/%size%/g, '128') : '',
    language: cleanText(plugin.language, 20),
    tvTypes: Array.isArray(plugin.tvTypes)
      ? plugin.tvTypes.map((t) => cleanText(t, 30)).filter(Boolean).slice(0, 12)
      : [],
    repo: repoName || '',
  };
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


async function assertPublicHost(hostname) {
  if (isPrivateHost(hostname)) throw new Error('host tidak diizinkan');
  const host = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return;
  let records;
  try {
    records = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('dns timeout')), 5000)),
    ]);
  } catch {
    throw new Error('host tidak ter-resolve');
  }
  if (!records.length || records.some((r) => isPrivateHost(r.address))) {
    throw new Error('host tidak diizinkan');
  }
}

// Lookup saat koneksi aktual: menutup celah DNS rebinding antara
// assertPublicHost (resolve pertama) dan fetch (resolve kedua).
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const host = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isPrivateHost(host)) {
    callback(new Error('host tidak diizinkan'));
    return;
  }
  let settled = false;
  const done = (...args) => { if (!settled) { settled = true; callback(...args); } };
  setTimeout(() => done(new Error('dns timeout')), 5000).unref();
  require('dns').lookup(host, { all: true, verbatim: true }, (err, records) => {
    if (err) { done(err); return; }
    if (!records.length || records.some((r) => isPrivateHost(r.address))) {
      done(new Error('host tidak diizinkan'));
      return;
    }
    if (options && options.all) done(null, records);
    else done(null, records[0].address, records[0].family);
  });
}
const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } });
function clientIpFromXff(xff, remoteAddress) {
  // Di belakang satu proxy tepercaya, entri terakhir ditambahkan proxy;
  // entri pertama bisa dipalsukan klien.
  const parts = String(xff || '').split(',').map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : (remoteAddress || 'unknown');
}
// Suffix publik + registrable domain: satu daftar bersama dengan
// providers/custom.js (providers/public-suffixes.js), termasuk
// suffix regional multi-tenant (digitaloceanspaces/cloudapp/r2.dev/
// s3 regional/hf.space).
const { isIpHost, registrableDomain } =
  require('./providers/public-suffixes');
function sanitizeUrlForLog(value) {
  try {
    const u = new URL(value);
    u.username = ''; u.password = ''; u.search = ''; u.hash = '';
    return u.href;
  } catch { return ''; }
}

async function fetchJson(url, fetchFn, deadline = Date.now() + 30000) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (Date.now() > deadline) throw new Error('katalog timeout');
    const target = new URL(current);
    if (!/^https?:$/.test(target.protocol)) throw new Error('host tidak diizinkan');
    if (target.port && !['80', '443'].includes(target.port)) throw new Error('host tidak diizinkan');
    if (fetchFn === fetch) await assertPublicHost(target.hostname);
    else if (isPrivateHost(target.hostname)) throw new Error('host tidak diizinkan');
    const res = await (fetchFn === fetch ? undiciFetch : fetchFn)(current, {
      headers: { 'user-agent': 'tasirin-cloudstream-web/0.1' },
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1000, Math.min(15000, deadline - Date.now()))),
      ...(fetchFn === fetch ? { dispatcher: guardedDispatcher } : {}),
    });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
      if (res.body) res.body.cancel().catch(() => {});
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    if (!res.ok) {
      if (res.body) res.body.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.body) throw new Error('respons kosong');
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 2 * 1024 * 1024) {
        await reader.cancel().catch(() => {});
        throw new Error('JSON terlalu besar');
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  throw new Error('terlalu banyak redirect');
}

// Repository ekstensi CloudStream: repo.json -> pluginLists[] -> plugins.json[]
async function fetchCatalog(repos, fetchFn = fetch) {
  const catalog = { repos: [], plugins: [], errors: [] };
  const deadline = Date.now() + 30000;
  for (const repoUrl of repos.slice(0, 10)) {
    if (Date.now() > deadline) {
      catalog.errors.push({ url: sanitizeUrlForLog(repoUrl), error: 'katalog timeout' });
      break;
    }
    try {
      const repo = await fetchJson(repoUrl, fetchFn, deadline);
      const repoName = cleanText(repo && repo.name, 120) || repoUrl;
      catalog.repos.push({
        name: repoName,
        description: cleanText(repo && repo.description, 400),
        url: sanitizeUrlForLog(repoUrl),
      });
      const lists = (Array.isArray(repo && repo.pluginLists) ? repo.pluginLists : []).slice(0, 20);
      for (const listUrl of lists) {
        if (!isHttpUrl(listUrl)) continue;
        if (Date.now() > deadline) throw new Error('katalog timeout');
        try {
          const plugins = await fetchJson(listUrl, fetchFn, deadline);
          if (!Array.isArray(plugins)) continue;
          for (const plugin of plugins) {
            if (catalog.plugins.length >= 500) break;
            const normalized = normalizePlugin(plugin, repoName);
            if (normalized) catalog.plugins.push(normalized);
          }
        } catch (err) {
          catalog.errors.push({ url: sanitizeUrlForLog(listUrl), error: String(err.message || err) });
        }
      }
    } catch (err) {
      catalog.errors.push({ url: sanitizeUrlForLog(repoUrl), error: String(err.message || err) });
    }
  }
  return catalog;
}

// Mode langsung: hanya Pixeldrain (CORS *, Range 206 terverifikasi) dan
// Filedon/R2 (playback <video> cross-origin tanpa CORS, URL bertanda
// tangan 1 jam) yang boleh diputar dari perangkat penonton. Blogger/
// googlevideo terikat IP + Referer (403) dan extractor lain belum
// terverifikasi langsung: tetap lewat proksi server.
function sourceKind(source) {
  const label = String((source && source.label) || '').toLowerCase();
  const url = String((source && (source.url || source.directUrl)) || '').toLowerCase();
  if (label.includes('pixeldrain') || url.includes('pixeldrain.')) return 'pixeldrain';
  if (label.includes('filedon') || url.includes('r2.cloudflarestorage.com')) return 'filedon';
  if (label.includes('blogger') || url.includes('googlevideo') ||
      url.includes('blogger.googleusercontent')) return 'blogger';
  return 'lain';
}
function directEligible(source) {
  // Label tidak dipercaya: hanya host asli Pixeldrain/Filedon(R2).
  let host = '';
  try { host = new URL(String((source && (source.url || source.directUrl)) || '')).hostname.toLowerCase(); } catch { return false; }
  return host === 'pixeldrain.com' || host.endsWith('.pixeldrain.com') ||
    host.endsWith('.r2.cloudflarestorage.com');
}

function currentPosition(state, now = Date.now()) {
  if (!state.playing) return state.position;
  return state.position + Math.max(0, (now - state.updatedAt) / 1000);
}

function publicState(state, now = Date.now(), adultAllowed = true) {
  const hideAdult = Boolean(state.meta && state.meta.adult && !adultAllowed);
  return {
    url: hideAdult ? '' : state.url,
    title: hideAdult ? '[18+]' : state.title,
    playing: state.playing,
    position: currentPosition(state, now),
    // Patokan waktu server: klien menghitung posisi kini dengan offset
    // jamnya (ping/pong), bukan jam lokal yang bisa miring.
    serverTime: now,
    by: state.by,
    meta: hideAdult ? { adult: true, provider: state.meta.provider || '' }
      : (state.meta || null),
  };
}

const POSTER_PROVIDER_HOSTS = [
  ['moviebox', ['hakunaymatata.com', 'aoneroom.com', 'inmoviebox.com']],
  ['xvideos', ['xvideos-cdn.com', 'xvideos.com']],
  ['xnxx', ['xnxx-cdn.com', 'xnxx.com']],
  ['pornhub', ['phncdn.com', 'pornhub.com']],
  ['redtube', ['rdtcdn.com', 'redtube.com']],
  ['youporn', ['ypncdn.com', 'youporn.com']],
  ['tube8', ['t8cdn.com', 'tube8.com']],
  ['porntrex', ['cdntrex.com', 'porntrex.com']],
  ['sexvid', ['sexvid.xxx', 'ahcdn.com']],
  ['eporner', ['eporner.com']],
];
function posterProviderOf(host) {
  // Titik di ujung host (xvideos-cdn.com.) adalah host yang sama:
  // tanpa strip, poster/sumber 18+ lolos sebagai 'lainnya'.
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  for (const [provider, domains] of POSTER_PROVIDER_HOSTS) {
    if (domains.some((d) => h === d || h.endsWith(`.${d}`))) return provider;
  }
  return 'lainnya';
}

// Poster MovieBox dari CDN OSS (aoneroom/hakunaymatata) sering
// >3 MB padahal grid cuma ~200px: minta varian resize 500px lewat
// parameter x-oss-process. Host lain tidak diubah (parameter ukuran
// tidak dikenal di sana). Null = tidak ada varian lebih kecil.
function posterVariantUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (posterProviderOf(u.hostname) !== 'moviebox') return null;
  const existing = u.searchParams.get('x-oss-process') || '';
  const w = /resize[^/]*w_(\d+)/.exec(existing);
  if (w && Number(w[1]) <= 500) return null;
  u.searchParams.set('x-oss-process', 'image/resize,w_500/quality,q_80');
  return u.toString();
}

function decodeDashAttr(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    Tab: '\t', NewLine: '\n', sol: '/', colon: ':', period: '.',
    bsol: '\\', percnt: '%', num: '#', quest: '?', equals: '=' };
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      const cp = parseInt(h, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (m, d) => {
      const cp = Number(d);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([A-Za-z][\w.-]*);/g, (m, name) =>
      Object.prototype.hasOwnProperty.call(named, name) ? named[name] : '');
}
function escapeDashAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
function rewriteDashManifest(text, base) {
  // Scanner linear per tag: regex [^>]* kuadratik pada manifest
  // berisi ribuan '<Location ' tanpa '>'. CDATA/entity/backslash
  // dinetralkan: isi BaseURL/Location dibuang, atribut absolut
  // dipotong jadi nama berkas di proksi.
  const src = String(text || '');
  const lower = src.toLowerCase();
  let out = ''; let i = 0;
  let baseSeen = false;
  let baseInsertAt = -1;
  const findClose = (name, from) => {
    let at = lower.indexOf(`</${name}`, from);
    while (at >= 0) {
      const next = src[at + name.length + 2] || '';
      if (/[\s>]/.test(next)) {
        const gt = src.indexOf('>', at);
        return gt < 0 ? src.length : gt + 1;
      }
      at = lower.indexOf(`</${name}`, at + 1);
    }
    return -1;
  };
  // Lewati deklarasi <!DOCTYPE ... [ <!ENTITY ...> ]> utuh termasuk
  // subset internalnya: definisi ENTITY dibuang, bukan diteruskan
  // ke parser XML browser (entity bisa mengembang jadi URL absolut
  // di atribut yang lolos scanner).
  const skipDeclaration = (lt) => {
    let quote = ''; let depth = 0;
    for (let j = lt + 2; j < src.length; j++) {
      const c = src[j];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '[') depth++;
      else if (c === ']') depth = Math.max(0, depth - 1);
      else if (c === '>' && depth === 0) return j + 1;
    }
    return src.length;
  };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { out += src.slice(i); break; }
    out += src.slice(i, lt);
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt);
      i = end < 0 ? src.length : end + 3; continue;
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt);
      const stop = end < 0 ? src.length : end + 3;
      out += src.slice(lt, stop); i = stop; continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt);
      const stop = end < 0 ? src.length : end + 2;
      // PI xml-stylesheet bisa menunjuk XSLT host asing: buang.
      if (!/^<\?xml-stylesheet[\s?]/i.test(src.slice(lt, stop))) {
        out += src.slice(lt, stop);
      }
      i = stop; continue;
    }
    if (src.startsWith('<!', lt)) { i = skipDeclaration(lt); continue; }
    let gt = -1; let quote = '';
    for (let j = lt + 1; j < src.length; j++) {
      const c = src[j];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') { gt = j; break; }
    }
    if (gt < 0) break;
    let tag = src.slice(lt, gt + 1);
    const nameM = /^<\/?\s*([A-Za-z][\w:-]*)/.exec(tag);
    const name = nameM ? nameM[1].toLowerCase() : '';
    // Nama lokal tanpa prefix namespace (dash:BaseURL, mpd:Location):
    // prefix tidak boleh menyelundupkan elemen yang wajib dibuang.
    const local = name.split(':').pop();
    const closing = /^<\//.test(tag);
    const selfClosing = /\/>$/.test(tag);
    if (local === 'location' || local === 'utctiming' ||
        local === 'contentsteering' || local === 'patchlocation') {
      if (!closing && !selfClosing) {
        const stop = findClose(name, gt);
        i = stop < 0 ? src.length : stop;
      } else i = gt + 1;
      continue;
    }
    if (local === 'baseurl') {
      if (!closing) {
        baseSeen = true;
        out += `<BaseURL>${base}</BaseURL>`;
        if (!selfClosing) {
          const stop = findClose(name, gt);
          i = stop < 0 ? src.length : stop;
        } else i = gt + 1;
      } else i = gt + 1;
      continue;
    }
    // Atribut URL tanpa cap panjang: nilai >4000 (URL bertanda
    // tangan panjang) dulu tidak cocok regex dan lolos mentah.
    // Entity tab/newline/slash/colon didecode dan whitespace kontrol
    // dibuang sebelum deteksi: parser URL browser membuang tab/
    // newline, jadi https:&#9;//evil adalah URL absolut juga.
    tag = tag.replace(
      /(\s)(media|initialization|sourceURL|xlink:href|href)(\s*=\s*)("([^"]*)"|'([^']*)')/g,
      (m, pre, attr, eq, quoted, dq, sq) => {
        const val = dq !== undefined ? dq : sq;
        const q = quoted[0];
        const dec = decodeDashAttr(val).replace(/\\/g, '/');
        const cleaned = dec.replace(/[\u0000-\u0020\u007f]/g, '');
        const unknownEntity = /&(?!(?:amp|lt|gt|quot|apos|Tab|NewLine|sol|colon|period|bsol|percnt|num|quest|equals|#\d+|#x[0-9a-f]+);)[A-Za-z][\w.-]*;/i
          .test(val);
        const absolute = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(cleaned) ||
          /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith('/');
        const traversal = cleaned.replace(/%2e/gi, '.')
          .split('/').includes('..');
        if (!absolute && !traversal && !unknownEntity) return m;
        const file = dec.replace(/[\t\n\r]/g, '').trim()
          .split('/').filter(Boolean).pop() || '';
        // Basename hasil decode wajib di-escape ulang: &quot; di
        // nilai asal tidak boleh jadi penutup atribut + atribut
        // URL baru yang mem-bypass proksi.
        return `${pre}${attr}${eq}${q}${base}${escapeDashAttr(file)}${q}`;
      });
    out += tag; i = gt + 1;
    if (local === 'mpd' && !closing && baseInsertAt < 0) {
      baseInsertAt = out.length;
    }
  }
  if (!baseSeen && baseInsertAt >= 0) {
    out = `${out.slice(0, baseInsertAt)}<BaseURL>${base}</BaseURL>` +
      out.slice(baseInsertAt);
  }
  return out;
}
// Sniff isi manifest: ekstensi/content-type bisa bohong (playlist
// disajikan sebagai .mp4/octet-stream), isi #EXTM3U/<MPD yang
// menentukan wajib rewrite, bukan hint-nya. Prolog PI/komentar/
// DOCTYPE besar dilewati utuh dan root berprefix (<mpd:MPD>)
// dikenali; 'pending' = prolog belum lengkap di potongan ini,
// pembaca prefix wajib lanjut membaca, bukan menyerah jadi video.
function sniffManifestKind(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const head = src.trimStart();
  if (head.startsWith('#EXTM3U')) return 'hls';
  if (!head.startsWith('<')) return '';
  let pos = src.length - head.length;
  for (;;) {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
    if (pos >= src.length) return 'pending';
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos);
      if (end < 0) return 'pending';
      pos = end + 2; continue;
    }
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos);
      if (end < 0) return 'pending';
      pos = end + 3; continue;
    }
    if (/^<!doctype/i.test(src.slice(pos, pos + 9)) ||
        src.startsWith('<!', pos)) {
      let quote = ''; let depth = 0; let stop = -1;
      for (let j = pos + 2; j < src.length; j++) {
        const c = src[j];
        if (quote) { if (c === quote) quote = ''; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === '[') depth++;
        else if (c === ']') depth = Math.max(0, depth - 1);
        else if (c === '>' && depth === 0) { stop = j; break; }
      }
      if (stop < 0) return 'pending';
      pos = stop + 1; continue;
    }
    break;
  }
  const rest = src.slice(pos);
  if (/^<([A-Za-z_][\w.-]*:)?MPD(?=[\s/>])/.test(rest)) return 'dash';
  // Nama root belum lengkap (<mpd:MP, <mpd:, <mpd): bisa jadi MPD.
  if (/^<[A-Za-z_][\w.-]*(:[A-Za-z_]*)?$/.test(rest) ||
      rest === '<') return 'pending';
  return '';
}
// Registry stream dengan cap per pemilik (IP pendaftar/fetcher):
// pembanjir mengorbankan entrinya sendiri dulu, entri room lain
// tidak terdesak keluar oleh registrasi segmen massal. Batch
// playlist atomik: evict hanya sesudah batch utuh terdaftar dan
// batch itu dilindungi (cap pemilik naik sebesar batch), segmen
// yang sedang putar (baru dipakai / playlist induknya baru dipakai)
// tidak diusir selama masih ada entri tak aktif yang bisa dibuang;
// pembuangan global adil dari pemilik tak-aktif terbesar.
function createStreamRegistry(maxTotal = 12000, maxPerOwner = 3500) {
  const entries = new Map();
  const byKey = new Map();
  const owners = new Map();
  const ACTIVE_MS = 15 * 60 * 1000;
  const ownerOf = (entry) => String((entry && entry.owner) || '');
  function remove(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    entries.delete(id);
    if (byKey.get(entry.key) === id) byKey.delete(entry.key);
    const set = owners.get(ownerOf(entry));
    if (set) {
      set.delete(id);
      if (!set.size) owners.delete(ownerOf(entry));
    }
    return true;
  }
  function touch(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entries.set(id, entry);
    const set = owners.get(ownerOf(entry));
    if (set) { set.delete(id); set.add(id); }
  }
  function set(id, entry) {
    entries.set(id, entry);
    if (entry.key) byKey.set(entry.key, id);
    const owner = ownerOf(entry);
    if (!owners.has(owner)) owners.set(owner, new Set());
    owners.get(owner).add(id);
  }
  const ownerCount = (owner) => {
    const set = owners.get(String(owner || ''));
    return set ? set.size : 0;
  };
  function isActive(id, entry, now) {
    if (entry.lastUsed && now - entry.lastUsed < ACTIVE_MS) return true;
    const parent = entry.parentId && entries.get(entry.parentId);
    return Boolean(parent && parent.lastUsed &&
      now - parent.lastUsed < ACTIVE_MS);
  }
  function evict(owner = '', options = {}) {
    const protectedIds = options.protectedIds || new Set();
    const allowance = Math.max(0, Number(options.allowance) || 0);
    const now = Date.now();
    let scanned = 0;
    for (const [id, entry] of entries) {
      if (++scanned > 2000 && entries.size <= maxTotal) break;
      if (entry.expires < now && !protectedIds.has(id)) remove(id);
    }
    // Cap pemilik: buang tak-aktif tertua milik pemilik ini dulu.
    // Semua aktif/terlindungi = cap lunak terlampaui sementara,
    // kecuali jauh di atas cap (2x) barulah yang tertua non-batch
    // ikut dibuang supaya registry tidak tumbuh tanpa batas.
    while (owner && ownerCount(owner) > maxPerOwner + allowance) {
      const set = owners.get(owner);
      if (!set) break;
      let victim = null;
      for (const id of set) {
        if (protectedIds.has(id)) continue;
        const entry = entries.get(id);
        if (!entry) continue;
        if (!isActive(id, entry, now)) { victim = id; break; }
        // Cap keras: allowance batch tidak melipatgandakan batas.
        if (!victim && ownerCount(owner) >
            maxPerOwner + allowance + 1000) victim = id;
      }
      if (!victim || !remove(victim)) break;
    }
    // Antrean tak-aktif per pemilik dibangun sekali: evict batch
    // besar tidak memindai ulang seluruh registry per korban.
    const inactiveQueues = [];
    if (entries.size > maxTotal) {
      for (const set of owners.values()) {
        const queue = [];
        for (const id of set) {
          if (protectedIds.has(id)) continue;
          const entry = entries.get(id);
          if (entry && !isActive(id, entry, now)) queue.push(id);
        }
        if (queue.length) inactiveQueues.push({ queue, at: 0 });
      }
    }
    while (entries.size > maxTotal) {
      // Adil global: pemilik dengan entri tak-aktif terbanyak
      // membuang tak-aktif tertuanya, bukan korban kecil yang
      // kebetulan paling tua / segmen yang sedang putar.
      let victim = null;
      let victimQueue = null;
      let victimLeft = 0;
      for (const item of inactiveQueues) {
        const left = item.queue.length - item.at;
        if (left > victimLeft) {
          victimLeft = left;
          victim = item.queue[item.at];
          victimQueue = item;
        }
      }
      if (victim) victimQueue.at++;
      if (!victim && entries.size > maxTotal + 2500) {
        for (const id of entries.keys()) {
          if (!protectedIds.has(id)) { victim = id; break; }
        }
      }
      if (!victim || !remove(victim)) break;
    }
  }
  return { entries, byKey, remove, touch, set, evict, ownerCount,
    get size() { return entries.size; } };
}
function createAppServer(options = {}) {
  const repos = options.repos || parseRepos(process.env.EXTENSION_REPOS);
  const fetchFn = options.fetchFn || fetch;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self' ws: wss: https://movie-box.co https://h5-api.aoneroom.com https://api.inmoviebox.com https://api7.aoneroom.com https://api6.aoneroom.com https://api5.aoneroom.com https://api4sg.aoneroom.com https://api4.aoneroom.com https://apig.inmoviebox.com https://apii.inmoviebox.com",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    next();
  });
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') || req.path.startsWith('/api/stream/') ||
        req.path === '/api/poster') {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    const started = Date.now();
    res.on('finish', () => {
      logEvent('http', {
        method: req.method, path: req.path, status: res.statusCode,
        durationMs: Date.now() - started,
      });
    });
    next();
  });
  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }));

  // Log diagnosis stream + sumber: 20 terakhir di memori, kelihatan di
  // /healthz (lastStreams/lastSources) dan console, tanpa nilai rahasia.
  const lastStreams = [];
  const lastSources = [];
  const lastEvents = [];
  // Log terstruktur satu baris JSON per kejadian: console (log Koyeb)
  // + 100 terakhir di /healthz. Tanpa URL bertanda tangan/secret/IP utuh.
  function logEvent(event, fields = {}) {
    const record = { at: new Date().toISOString(), event, ...fields };
    lastEvents.unshift(record);
    if (lastEvents.length > 100) lastEvents.length = 100;
    console.log(`[log] ${JSON.stringify(record)}`);
    return record;
  }
  const roomLogSalt = crypto.randomBytes(16);
  const roomLogId = (code) => crypto.createHmac('sha256', roomLogSalt)
    .update(String(code || '')).digest('hex').slice(0, 8);
  function hostOf(url) {
    try { return new URL(url).hostname; } catch { return ''; }
  }
  function describeHeaders(headers) {
    return Object.entries(headers || {}).map(([name, value]) => {
      const lower = name.toLowerCase();
      const secret = lower === 'cookie' || lower.includes('sign') ||
        lower.includes('token') || lower === 'authorization' ||
        !['referer', 'user-agent', 'range', 'accept', 'accept-language'].includes(lower);
      return secret ? `${name}=***(${String(value).length})` : name;
    });
  }
  function noteStream(entry) {
    const record = { at: new Date().toISOString(), ...entry };
    lastStreams.unshift(record);
    if (lastStreams.length > 20) lastStreams.length = 20;
    // Segmen sukses tidak dicetak (banjir log); yang gagal tetap lengkap.
    // LOG_STREAM=1 mengembalikan log semua segmen.
    if (process.env.LOG_STREAM === '1' || record.status >= 400 || record.error) {
      console.log(`[stream] ${JSON.stringify(record)}`);
    }
    return record;
  }
  function noteSources(via, sources, extra = {}) {
    const list = (sources || []).slice(0, 20).map((x) => ({
      label: cleanText(x.label, 60), codec: cleanText(x.codec, 30),
      quality: Number(x.quality) || 0, via: cleanText(x.via || via, 30),
      ext: cleanText(x.ext || String(x.url || '').toLowerCase()
        .split('?')[0].split('.').pop(), 10),
    }));
    const byVia = {};
    for (const x of list) byVia[x.via] = (byVia[x.via] || 0) + 1;
    const record = {
      at: new Date().toISOString(), via, count: list.length, byVia,
      sources: list, ...extra,
    };
    lastSources.unshift(record);
    if (lastSources.length > 20) lastSources.length = 20;
    console.log(`[sources] ${JSON.stringify(record)}`);
    return record;
  }

  // Rate limit per IP per kelompok endpoint.
  const rateHits = new Map();
  function rateLimit(bucket, max, windowMs = 60000) {
    return (req, res, next) => {
      const key = `${bucket}:${req.ip || 'unknown'}`;
      const now = Date.now();
      const hits = (rateHits.get(key) || []).filter((at) => now - at < windowMs);
      if (hits.length >= max) {
        res.status(429).json({ error: 'terlalu sering, tunggu sebentar' });
        return;
      }
      hits.push(now);
      rateHits.set(key, hits);
      if (rateHits.size > 5000) {
        for (const [k, v] of rateHits) {
          if (!v.length || now - v[v.length - 1] > windowMs) rateHits.delete(k);
        }
        while (rateHits.size > 5000) rateHits.delete(rateHits.keys().next().value);
      }
      next();
    };
  }
  // Token room: diterbitkan saat join WS, wajib untuk endpoint yang
  // mendaftarkan URL proksi / menulis log, supaya bukan proksi terbuka.
  const roomTokens = new Map();
  function issueRoomToken(room, name) {
    const now = Date.now();
    for (const [k, v] of roomTokens) {
      if (v.expires < now) roomTokens.delete(k);
    }
    // Token aktif tidak pernah dibuang demi token baru: penuh = tolak
    // join baru, pengguna yang sudah terhubung tidak kena 401 mendadak.
    if (roomTokens.size >= 2000) return null;
    const token = crypto.randomBytes(18).toString('base64url');
    roomTokens.set(token, { room, name, expires: now + 12 * 3600 * 1000 });
    return token;
  }
  function requireRoomToken(req, res, next) {
    const entry = roomTokens.get(String(req.headers['x-room-token'] || ''));
    if (!entry || entry.expires < Date.now()) {
      if (entry) roomTokens.delete(String(req.headers['x-room-token'] ||
        (req.path === '/api/poster' ? req.query.t || '' : '')));
      res.status(401).json({ error: 'gabung room dulu' });
      return;
    }
    req.roomToken = entry;
    next();
  }

  app.get('/healthz', rateLimit('healthz', 120), (req, res) => {
    const given = String(req.headers['x-healthz-token'] || '');
    const full = process.env.HEALTHZ_TOKEN &&
      given.length === process.env.HEALTHZ_TOKEN.length &&
      crypto.timingSafeEqual(Buffer.from(given),
        Buffer.from(process.env.HEALTHZ_TOKEN));
    if (!full) return res.json({ ok: true });
    return res.json({
      ok: true, version: VERSION,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      rooms: rooms.size,
      members: [...rooms.values()].reduce((n, r) => n + r.members.size, 0),
      warpProxy: false, // WARP dimatikan: guardedLookup wajib
      lastStream: lastStreams[0] || null, lastStreams, lastSources, lastEvents,
    });
  });
  // Browser melaporkan sumber fallback-nya supaya ikut tercatat.
  app.post('/api/movie/sources-log', rateLimit('sources-log', 30), requireRoomToken,
    express.json({ limit: '16kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sources = Array.isArray(body.sources) ? body.sources : [];
    noteSources('browser', sources.map((x) => ({ ...x, via: 'browser' })),
      { diag: cleanText(body.diag, 200) });
    res.json({ ok: true });
  });
  // Browser melaporkan hasil putar (berhasil/gagal + probe URL).
  app.post('/api/movie/play-log', rateLimit('play-log', 30), requireRoomToken,
    express.json({ limit: '16kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    logEvent('play', {
      ok: body.ok === true,
      label: cleanText(body.label, 60), codec: cleanText(body.codec, 30),
      quality: Number(body.quality) || 0, ext: cleanText(body.ext, 10),
      via: cleanText(body.via, 20), origin: cleanText(body.origin, 20),
      // adult tak diketahui (klien lama) ikut dimask, bukan bocor.
      title: body.adult === false ? cleanText(body.title, 120) : '[18+]',
      probe: cleanText(body.probe, 200),
      error: cleanText(body.error, 200),
      support: cleanText(body.support, 60),
    });
    res.json({ ok: true });
  });

  // Browser melaporkan thumbnail termuat/gagal secara batch (bukan
  // per gambar): ringkasan per provider+host, tanpa URL/judul.
  app.post('/api/movie/thumbnail-log', rateLimit('thumbnail-log', 60),
    requireRoomToken, express.json({ limit: '16kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const batches = (Array.isArray(body.batches) ? body.batches : [])
      .slice(0, 20).map((x) => ({
        provider: cleanText(x && x.provider, 30).replace(/[^a-z0-9_-]/gi, ''),
        host: cleanText(x && x.host, 80).replace(/[^a-z0-9.-]/gi, ''),
        ok: Math.min(500, Math.max(0, parseInt(x && x.ok, 10) || 0)),
        fail: Math.min(500, Math.max(0, parseInt(x && x.fail, 10) || 0)),
        missing: Math.min(500, Math.max(0, parseInt(x && x.missing, 10) || 0)),
      })).filter((x) => x.ok || x.fail || x.missing);
    if (batches.length) {
      logEvent('thumbnail-client', {
        room: roomLogId(req.roomToken.room),
        ok: batches.reduce((n, x) => n + x.ok, 0),
        fail: batches.reduce((n, x) => n + x.fail, 0),
        missing: batches.reduce((n, x) => n + x.missing, 0),
        batches,
      });
    }
    res.json({ ok: true });
  });

  let catalogCache = null;
  let catalogCacheAt = 0;
  let catalogRetryAt = 0;
  let catalogInFlight = null;
  app.get('/api/catalog', rateLimit('catalog', 60), requireRoomToken, async (req, res) => {
    try {
      const now = Date.now();
      if ((!catalogCache || now - catalogCacheAt > CATALOG_TTL_MS) &&
          now >= catalogRetryAt) {
        if (!catalogInFlight) {
          const started = Date.now();
          catalogInFlight = fetchCatalog(repos, fetchFn)
            .then((catalog) => {
              // Hasil berisi error tidak disimpan: permintaan berikut
              // mencoba lagi, bukan mengunci kegagalan 10 menit.
              if (!catalog.errors || !catalog.errors.length) {
                catalogCache = catalog;
                catalogCacheAt = Date.now();
                catalogRetryAt = 0;
              } else {
                // Sajikan cache lama, coba lagi paling cepat 60 detik
                // lagi (bukan refetch tiap permintaan).
                catalogRetryAt = Date.now() + 60 * 1000;
                if (!catalogCache) {
                  catalogCache = catalog;
                  // Error pertama pun punya TTL: sajikan 60 detik,
                  // jangan anggap selalu kedaluwarsa.
                  catalogCacheAt = Date.now() - CATALOG_TTL_MS + 60 * 1000;
                }
              }
              logEvent('catalog', {
                plugins: (catalog.plugins || []).length,
                errors: (catalog.errors || []).map((e) => cleanText(e.error, 160)),
                durationMs: Date.now() - started,
              });
              return catalog;
            })
            .finally(() => { catalogInFlight = null; });
        }
        await catalogInFlight;
      }
      res.json(catalogCache);
    } catch (err) {
      logEvent('catalog-error', { error: cleanText(err.message || err, 200) });
      res.status(502).json({ error: 'katalog gagal dimuat' });
    }
  });

  // ---- MovieBox: menu kategori, pencarian, detail, sumber putar ----
  const providerGate = createConcurrencyGate(24, 8);
  const movieCache = new Map();
  const movieInFlight = new Map();
  const movieNewKeysByIp = new Map();
  async function cached(key, ttlMs, fn, ip = '') {
    const hit = movieCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    if (movieInFlight.has(key)) return movieInFlight.get(key);
    // Anti-polusi: satu IP hanya boleh menambah 60 kunci cache baru
    // per menit; selebihnya tetap dilayani tapi tidak disimpan,
    // jadi cache sah tidak terdesak query unik beruntun.
    let store = true;
    let recordNewKey = null;
    if (ip) {
      const nowKeys = Date.now();
      const hits = (movieNewKeysByIp.get(ip) || [])
        .filter((at) => nowKeys - at < 60000);
      if (hits.length >= 60) store = false;
      // Jatah dibakar sinkron di awal: 300 request unik paralel
      // tidak lagi semuanya lolos cek jatah yang sama.
      if (store) hits.push(nowKeys);
      movieNewKeysByIp.set(ip, hits);
      recordNewKey = null;
      if (movieNewKeysByIp.size > 5000) {
        for (const [k, v] of movieNewKeysByIp) {
          if (!v.length || nowKeys - v[v.length - 1] > 60000) {
            movieNewKeysByIp.delete(k);
          }
        }
        while (movieNewKeysByIp.size > 5000) {
          movieNewKeysByIp.delete(movieNewKeysByIp.keys().next().value);
        }
      }
    }
    // Cache-hit/in-flight di atas tidak kena cap; hanya fetch
    // upstream baru yang mengambil slot global+per-IP.
    const release = providerGate.acquire(ip);
    if (!release) throw busyError();
    const promise = cachedInner(key, ttlMs, fn, store, recordNewKey)
      .finally(() => { release(); movieInFlight.delete(key); });
    movieInFlight.set(key, promise);
    return promise;
  }
  async function cachedInner(key, ttlMs, fn, store = true, recordNewKey = null) {
    const value = await fn();
    // Hasil kosong tidak disimpan: katalog/sumber 0 (mis. varian
    // halaman upstream sesaat) tidak boleh terkunci TTL + ETag 304.
    // Katalog yang mayoritas posternya kosong juga tidak disimpan:
    // itu tanda varian markup lazy belum ke-parse, bukan katalog
    // sehat (log 2026-12-26: pornhub 0/26, youporn/tube8 1/15).
    const posterKosong = value && Array.isArray(value.items) &&
      value.items.length > 0 &&
      value.items.filter((i) => hostOf(i && i.poster)).length * 2 <
        value.items.length;
    const empty = value && ((Array.isArray(value.items) && !value.items.length) ||
      (Array.isArray(value.sources) && !value.sources.length) || posterKosong);
    if (!store || empty) return value;
    if (recordNewKey) recordNewKey();
    if (movieCache.size >= 300) {
      for (const [oldKey, old] of movieCache) {
        if (Date.now() - old.at > 10 * 60 * 1000) movieCache.delete(oldKey);
      }
      while (movieCache.size >= 300) movieCache.delete(movieCache.keys().next().value);
    }
    movieCache.set(key, { at: Date.now(), value });
    return value;
  }
  const movieRoute = (fn) => async (req, res) => {
    const started = Date.now();
    try {
      const data = await fn(req);
      // Item dewasa dari provider campuran (custom/MovieBox) tidak
      // keluar di katalog normal, konsisten dengan gerbang detail.
      if (data && Array.isArray(data.items) && req.query.adult !== '1') {
        data.items = data.items.filter((item) => !(item && item.adult));
      }
      const count = Array.isArray(data && data.items) ? data.items.length
        : Array.isArray(data && data.sources) ? data.sources.length
        : Array.isArray(data && data.episodes) ? data.episodes.length : undefined;
      logEvent('movie', {
        path: req.path, durationMs: Date.now() - started,
        ...(count === undefined ? {} : { count }),
        ...(data && data.title ? { title: data.adult ? '[18+]' : cleanText(data.title, 80) } : {}),
      });
      // Katalog keluar != thumbnail termuat: catat berapa item punya
      // poster + host CDN-nya, buat dicocokkan thumbnail-summary/client.
      if (data && Array.isArray(data.items)) {
        const hosts = {};
        let withPoster = 0;
        for (const item of data.items) {
          const host = hostOf(item && item.poster);
          if (host) { withPoster++; hosts[host] = (hosts[host] || 0) + 1; }
        }
        logEvent('catalog-thumbnails', {
          provider: cleanText((req.path.match(/provider\/([^/]+)/) || [])[1] || 'moviebox', 30),
          path: req.path, count: data.items.length, withPoster,
          missing: data.items.length - withPoster,
          hosts: Object.fromEntries(Object.entries(hosts)
            .sort((a, b) => b[1] - a[1]).slice(0, 8)),
        });
      }
      if (count === 0) res.set('cache-control', 'no-store');
      // Katalog mayoritas poster kosong: jangan terkunci ETag 304
      // browser, refresh berikutnya wajib coba upstream lagi.
      if (data && Array.isArray(data.items) && data.items.length &&
          data.items.filter((i) => hostOf(i && i.poster)).length * 2 <
            data.items.length) {
        res.set('cache-control', 'no-store');
      }
      res.json(data);
    } catch (err) {
      logEvent('movie-error', {
        path: req.path, durationMs: Date.now() - started,
        error: cleanText(err.message || err, 300),
      });
      res.status(err.status === 429 ? 429 : 502)
        .json({ error: err.status === 429
          ? 'server sibuk, tunggu sebentar' : 'sumber gagal dimuat' });
    }
  };

  // Rute provider ala CloudStream; /api/movie/* tetap sebagai alias
  // provider bawaan supaya klien lama tidak putus.
  const providerOf = (req) => {
    const provider = req.params.provider
      ? providers.get(req.params.provider) : providers.defaultProvider();
    if (!provider) throw new Error('provider tidak dikenal');
    if (provider.adult && req.query.adult !== '1') {
      throw new Error('provider 18+ hanya di Mode 18+');
    }
    return provider;
  };
  app.get('/api/providers', rateLimit('providers', 120), requireRoomToken, (req, res) => {
    res.json({ providers: providers.list() });
  });
  app.get(['/api/movie/client-token', '/api/provider/:provider/client-token'],
    rateLimit('movie', 300), requireRoomToken, (req, res) => {
      try {
        const provider = providerOf(req);
        res.json({ token: provider.clientToken ? provider.clientToken() : '' });
      } catch {
        res.status(404).json({ error: 'provider tidak dikenal' });
      }
    });
  // Sections provider custom itu request upstream: cache 5 menit
  // supaya home/pagination tidak memukul /sections tiap request
  // dan kegagalannya tidak menggagalkan katalog yang ter-cache.
  const playlistQuota = new Map();
  const sectionsCache = new Map();
  const sectionsInFlight = new Map();
  async function sectionsOf(provider, ip = '') {
    const hit = sectionsCache.get(provider.id);
    if (hit && hit.expires > Date.now()) return hit.sections;
    if (sectionsInFlight.has(provider.id)) return sectionsInFlight.get(provider.id);
    const promise = (async () => {
      const release = providerGate.acquire(ip);
      if (!release) return hit ? hit.sections : [];
      try {
        const sections = ((await provider.sections()) || []).slice(0, 50);
        sectionsCache.set(provider.id, { sections,
          expires: Date.now() + (sections.length ? 5 * 60 * 1000 : 30000) });
        return sections;
      } catch {
        sectionsCache.set(provider.id, { sections: hit ? hit.sections : [],
          expires: Date.now() + 30000 });
        return hit ? hit.sections : [];
      } finally { release(); }
    })();
    sectionsInFlight.set(provider.id, promise);
    // Hapus sesudah set: IIFE bisa selesai sinkron (gerbang penuh)
    // sebelum set, delete di dalam IIFE jadi no-op dan promise
    // basi terkunci selamanya.
    promise.finally(() => {
      if (sectionsInFlight.get(provider.id) === promise) {
        sectionsInFlight.delete(provider.id);
      }
    });
    return promise;
  }
  const sectionAdult = (section) => Boolean(section &&
    (section.adult || /^adult:/i.test(String(section.key || ''))));
  app.get(['/api/movie/sections', '/api/provider/:provider/sections'],
    rateLimit('movie', 300), requireRoomToken, movieRoute(async (req) => ({
      sections: (await sectionsOf(providerOf(req), req.ip || ''))
        .filter((section) => req.query.adult === '1' ||
          !sectionAdult(section)),
    })));
  app.get(['/api/movie/home', '/api/provider/:provider/home'], rateLimit('movie', 300), requireRoomToken, movieRoute(async (req) => {
    const provider = providerOf(req);
    const sections = await sectionsOf(provider, req.ip || '').catch(() => []);
    const wanted = cleanText(req.query.section, 80);
    const chosen = sections.find((x) => x && x.key === wanted) ||
      sections.find((x) => x && !sectionAdult(x)) || sections[0];
    const section = wanted || (chosen && chosen.key) || '';
    // Section ber-flag adult (key apa pun, mis. custom "midnight")
    // tidak bisa dibuka langsung di mode normal.
    if (req.query.adult !== '1' &&
        (/^adult:/i.test(section) ||
         sectionAdult(sections.find((x) => x && x.key === section)))) {
      throw new Error('section 18+ hanya di Mode 18+');
    }
    const page = Math.min(50, Math.max(1, parseInt(req.query.page, 10) || 1));
    return cached(JSON.stringify([provider.id,'home',req.query.adult==='1',section,page]), 5 * 60 * 1000, async () => ({
      items: (await provider.home(section, page) || []).slice(0, 100),
    }), req.ip || '');
  }));
  app.get(['/api/movie/search', '/api/provider/:provider/search'], rateLimit('movie', 300), requireRoomToken, movieRoute((req) => {
    const provider = providerOf(req);
    const q = cleanText(req.query.q, 100);
    const page = Math.min(50, Math.max(1, parseInt(req.query.page, 10) || 1));
    if (!q) return { items: [] };
    return cached(JSON.stringify([provider.id,'search',req.query.adult==='1',q.toLowerCase(),page]), 5 * 60 * 1000, async () => ({
      items: (await provider.search(q, page, req.query.adult === '1') || []).slice(0, 100),
    }), req.ip || '');
  }));
  app.get(['/api/movie/detail', '/api/provider/:provider/detail'], rateLimit('movie', 300), requireRoomToken, movieRoute((req) => {
    const provider = providerOf(req);
    const detailPath = cleanText(req.query.detailPath, 200).replace(/[^A-Za-z0-9._~-]/g, '');
    if (!detailPath) throw new Error('detailPath kosong');
    return cached(JSON.stringify([provider.id,'detail',req.query.adult==='1',detailPath]), 10 * 60 * 1000,
      async () => {
        const detail = await provider.detail(detailPath, req.query.adult === '1') || {};
        if (detail.adult && req.query.adult !== '1') {
          throw new Error('detail 18+ hanya di Mode 18+');
        }
        if (Array.isArray(detail.episodes)) {
          detail.episodes = detail.episodes.slice(0, 2000);
        }
        return detail;
      }, req.ip || '');
  }));

  // Sumber video didaftarkan server lalu diproksi, supaya header yang
  // dibutuhkan CDN (Referer/Cookie) bisa dipasang dan semua anggota
  // room memutar alamat yang sama.
  const streamRegistry = createStreamRegistry();
  function registerStreamEntry(url, headers, parentUrl = '', meta = null,
      owner = '', options = {}) {
    const safeHeaders = {};
    for (const [name, value] of Object.entries(headers || {}).slice(0, 20)) {
      if (!/^[a-z0-9-]{1,64}$/i.test(name) ||
          /^(host|content-length|connection|transfer-encoding|cookie2?|set-cookie)$/i.test(name) &&
          name.toLowerCase() !== 'cookie') continue;
      const cleanValue = String(value).replace(/[\r\n]/g, '').slice(0, 2000);
      if (cleanValue) safeHeaders[name] = cleanValue;
    }
    const key = crypto.createHash('sha256')
      .update(String(url)).update(JSON.stringify(safeHeaders)).digest('hex');
    const existingId = streamRegistry.byKey.get(key);
    const existing = existingId && streamRegistry.entries.get(existingId);
    if (existing && existing.expires > Date.now()) {
      if (meta) {
        // Registrasi ulang tidak boleh menurunkan flag dewasa.
        existing.meta = { ...(existing.meta || {}), ...meta,
          adult: Boolean((existing.meta && existing.meta.adult) ||
            meta.adult) };
      }
      existing.lastUsed = Date.now();
      if (parentUrl) existing.parentUrl = String(parentUrl);
      if (options.parentId) existing.parentId = String(options.parentId);
      existing.expires = Math.min(Date.now() + 6 * 3600 * 1000, (existing.createdAt || Date.now()) + 24 * 3600 * 1000);
      streamRegistry.touch(existingId);
      return { id: existingId, path: `/api/stream/${existingId}`,
        created: false };
    }
    const id = crypto.randomBytes(12).toString('base64url');
    streamRegistry.set(id, { url, headers: safeHeaders, key, meta,
      owner: String(owner || '').slice(0, 80), createdAt: Date.now(),
      parentUrl: String(parentUrl || ''),
      parentId: String(options.parentId || ''),
      expires: Date.now() + 6 * 3600 * 1000, lastUsed: Date.now() });
    // Batch playlist: evict ditunda sampai batch utuh, supaya
    // segmen yang baru didaftarkan tidak diusir registrasi
    // berikutnya dalam batch yang sama.
    if (!options.deferEvict) {
      streamRegistry.evict(String(owner || '').slice(0, 80));
    }
    return { id, path: `/api/stream/${id}`, created: true };
  }
  function registerStream(url, headers, parentUrl = '', meta = null,
      owner = '', options = {}) {
    return registerStreamEntry(url, headers, parentUrl, meta, owner,
      options).path;
  }
  function sameRegistrableDomain(a, b) {
    const ha = hostOf(a); const hb = hostOf(b);
    if (!ha || !hb || isIpHost(ha) || isIpHost(hb)) return ha === hb && Boolean(ha);
    if (!ha.includes('.') || !hb.includes('.')) return ha === hb;
    return registrableDomain(ha) === registrableDomain(hb);
  }
  function headersForHost(headers, fromUrl, toUrl) {
    // Segmen sibling se-registrable-domain tetap butuh cookie/sign
    // header playlist induknya, sama seperti host yang sama persis.
    if (hostOf(fromUrl) === hostOf(toUrl) ||
        sameRegistrableDomain(fromUrl, toUrl)) {
      return headers || {};
    }
    return Object.fromEntries(Object.entries(headers || {})
      .filter(([name]) => !/^(cookie|authorization)$/i.test(name) &&
        !/sign|token/i.test(name)));
  }
  async function fetchPublic(url, options, deadlineAt = 0) {
    const deadline = deadlineAt || Date.now() + 45000;
    let current = url;
    const redirects = [];
    let headers = { ...(options.headers || {}) };
    for (let hop = 0; hop < 5; hop++) {
      const target = new URL(current);
      if (!/^https?:$/.test(target.protocol)) throw new Error('host tidak diizinkan');
      if (target.port && !['80', '443'].includes(target.port)) {
        throw new Error('host tidak diizinkan');
      }
      if (Date.now() >= deadline) throw new Error('deadline upstream habis');
      await assertPublicHost(target.hostname);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(30000, deadline - Date.now())));
      let res;
      try {
        res = await undiciFetch(current, { ...options, headers, redirect: 'manual',
          signal: controller.signal,
          dispatcher: guardedDispatcher }); // WARP tidak dipakai fetchPublic: guardedLookup anti-rebinding wajib
      } finally {
        // Timeout hanya untuk header; body stream boleh berjalan lama.
        clearTimeout(timer);
      }
      if (![301, 302, 303, 307, 308].includes(res.status)) return { res, redirects };
      const location = res.headers.get('location');
      if (!location) return { res, redirects };
      const next = new URL(location, current).href;
      const nextUrl = new URL(next);
      if (hostOf(next) !== hostOf(current) &&
          registrableDomain(hostOf(next)) !== registrableDomain(hostOf(current)) &&
          !proxyHostAllowed(hostOf(next))) {
        if (res.body) res.body.cancel().catch(() => {});
        throw new Error('redirect ke host tidak diizinkan');
      }
      if (nextUrl.port && !['80', '443'].includes(nextUrl.port)) {
        if (res.body) res.body.cancel().catch(() => {});
        throw new Error('redirect ke host tidak diizinkan');
      }
      redirects.push({ status: res.status, fromHost: hostOf(current), toHost: hostOf(next) });
      // Cookie/otorisasi tidak menyeberang ke host lain.
      if (hostOf(next) !== hostOf(current) ||
          (current.startsWith('https:') && next.startsWith('http:'))) {
        headers = Object.fromEntries(Object.entries(headers)
          .filter(([name]) => /^(user-agent|range|referer)$/i.test(name)));
      }
      if (res.body) res.body.cancel().catch(() => {});
      current = next;
    }
    throw new Error('terlalu banyak redirect');
  }

  // Host yang boleh diproksi/redirect lintas host: CDN provider
  // bawaan + host provider custom + env PROXY_ALLOWED_HOSTS.
  // '*' membuka semua host publik (sangat tidak disarankan).
  const proxyAllowedHosts = [
    'hakunaymatata.com', 'aoneroom.com', 'inmoviebox.com',
    'pixeldrain.com', 'r2.cloudflarestorage.com',
    'googlevideo.com', 'blogger.googleusercontent.com',
    'xvideos-cdn.com', 'xvideos.com', 'xnxx-cdn.com', 'xnxx.com',
    'phncdn.com', 'pornhub.com', 'rdtcdn.com', 'redtube.com',
    'ypncdn.com', 'youporn.com', 't8cdn.com', 'tube8.com',
    'cdntrex.com', 'porntrex.com', 'sexvid.xxx', 'ahcdn.com', 'eporner.com',
    ...(process.env.CUSTOM_PROVIDER_URL
      ? [hostOf(process.env.CUSTOM_PROVIDER_URL)] : []),
    ...String(process.env.PROXY_ALLOWED_HOSTS || '').split(',')
      .map((x) => x.trim().toLowerCase()).filter(Boolean),
  ];
  if (proxyAllowedHosts.includes('*')) {
    console.log('[log] PERINGATAN KERAS: PROXY_ALLOWED_HOSTS=* membuka proksi ke semua host publik bagi anggota room');
  }
  const proxyHostAllowed = (hostname) => {
    const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
    return proxyAllowedHosts.some((allowed) => allowed === '*' ||
      host === allowed || host.endsWith(`.${allowed}`));
  };
  const cdnCooldownUntil = new Map();
  // Poster juga lewat proksi server (token room via query karena <img>
  // tidak bisa mengirim header). Hanya gambar, maks 5 MB.
  const posterCache = new Map();
  const posterInFlight = new Map();
  const posterFailUntil = new Map();
  let posterCacheBytes = 0;
  let activePosters = 0;
  const activePostersByIp = new Map();
  const POSTER_MAX_BYTES = 5 * 1024 * 1024;
  const POSTER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
  // Deteksi thumbnail termuat/gagal tanpa banjir log per gambar:
  // hasil poster diagregasi per provider+host, diringkas tiap
  // 25 hasil atau 15 detik (thumbnail-summary). Kegagalan upstream
  // tetap satu baris poster-fail lengkap provider/host/status/alasan.
  const posterStats = new Map();
  let posterPending = 0;
  let posterWindowStart = Date.now();
  function flushPosterStats(reason) {
    if (!posterPending) return;
    const rows = [...posterStats.values()];
    const sum = (k) => rows.reduce((n, x) => n + x[k], 0);
    logEvent('thumbnail-summary', {
      reason, windowMs: Date.now() - posterWindowStart,
      total: posterPending, ok: sum('ok'), cache: sum('cache'),
      stale: sum('stale'), fail: sum('fail'), negative: sum('negative'),
      busy: sum('busy'), invalid: sum('invalid'),
      byProviderHost: rows,
    });
    posterStats.clear();
    posterPending = 0;
    posterWindowStart = Date.now();
  }
  const posterFlushTimer = setInterval(() => flushPosterStats('interval'), 15000);
  posterFlushTimer.unref();
  function notePoster(host, result, extra = {}) {
    const provider = posterProviderOf(host);
    const key = `${provider}|${host || '-'}`;
    let row = posterStats.get(key);
    if (!row) {
      row = { provider, host: host || '-', total: 0, ok: 0, cache: 0,
        stale: 0, fail: 0, negative: 0, busy: 0, invalid: 0,
        upstream: {}, reasons: {}, bytes: 0, maxDurationMs: 0 };
      posterStats.set(key, row);
    }
    row.total++;
    if (row[result] !== undefined) row[result]++;
    if (extra.upstreamStatus) {
      const st = String(extra.upstreamStatus);
      row.upstream[st] = (row.upstream[st] || 0) + 1;
    }
    if (extra.reason) row.reasons[extra.reason] = (row.reasons[extra.reason] || 0) + 1;
    row.bytes += Number(extra.bytes) || 0;
    row.maxDurationMs = Math.max(row.maxDurationMs, Number(extra.durationMs) || 0);
    posterPending++;
    if (posterPending >= 25) flushPosterStats('batch');
  }
  function clampPosterBytes(context) {
    if (posterCacheBytes < 0) {
      logEvent('poster-cache-drift', { context, bytes: posterCacheBytes });
      posterCacheBytes = 0;
    }
  }
  function storePoster(url, type, buf) {
    // Hitung dari entri yang benar-benar ada saat ini (bukan tangkapan
    // basi sebelum fetch), supaya race tidak membuat penghitung negatif.
    const existing = posterCache.get(url);
    if (existing) posterCacheBytes -= existing.buf.length;
    posterCache.delete(url);
    posterCache.set(url, { type, buf, at: Date.now() });
    posterCacheBytes += buf.length;
    while (posterCache.size > 300 ||
           posterCacheBytes > POSTER_CACHE_MAX_BYTES) {
      const oldestKey = posterCache.keys().next().value;
      const oldest = posterCache.get(oldestKey);
      posterCache.delete(oldestKey);
      if (oldest) posterCacheBytes -= oldest.buf.length;
    }
    clampPosterBytes('store');
  }
  async function fetchPoster(url) {
    // CDN poster (mis. xvideos-cdn) menolak UA telanjang/tanpa
    // Referer dari IP datacenter: kirim UA browser penuh + Referer
    // situs asalnya khusus host XVideos.
    const host = hostOf(url);
    const headers = {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      accept: 'image/png,image/jpeg,image/webp,image/gif,image/avif',
    };
    const posterSites = [['xvideos', 'xvideos-cdn.com'],
      ['xnxx', 'xnxx-cdn.com'], ['pornhub', 'phncdn.com'],
      ['redtube', 'rdtcdn.com'], ['youporn', 'ypncdn.com'],
      ['tube8', 't8cdn.com'], ['porntrex', 'cdntrex.com']];
    for (const [site, cdn] of posterSites) {
      if (host === `${site}.com` || host.endsWith(`.${site}.com`) ||
          host === cdn || host.endsWith(`.${cdn}`)) {
        headers.referer = `https://www.${site}.com/`;
      }
    }
    if (host === 'sexvid.xxx' || host.endsWith('.sexvid.xxx')) {
      headers.referer = 'https://www.sexvid.xxx/';
    }
    const started = Date.now();
    let attempts = 0;
    // Satu kandidat URL: hasil {type,buf} atau {failed,reason,...}
    // tanpa log; log poster-fail hanya untuk kegagalan akhir.
    async function tryPoster(candidate) {
      // Upstream poster sesekali gagal sesaat: coba dua kali.
      let upstream = null;
      let failStatus = 0;
      let failReason = 'fetch-error';
      for (let attempt = 0; attempt < 2; attempt++) {
        attempts++;
        try {
          ({ res: upstream } = await fetchPublic(candidate, { headers }));
          if (upstream.ok) break;
          failStatus = upstream.status;
          failReason = 'upstream-status';
          if (upstream.body) upstream.body.cancel().catch(() => {});
          upstream = null;
          if (failStatus < 500 && failStatus !== 429) break;
        } catch { upstream = null; failReason = 'fetch-error'; }
      }
      const fail = (reason, status = failStatus) => ({
        failed: true, upstreamStatus: status, reason,
        durationMs: Date.now() - started,
      });
      if (!upstream) return fail(failReason);
      const type = (upstream.headers.get('content-type') || '')
        .split(';')[0].trim().toLowerCase();
      const declared = Number(upstream.headers.get('content-length')) || 0;
      if (!/^image\/(png|jpeg|webp|gif|avif)$/.test(type) ||
          declared > POSTER_MAX_BYTES || !upstream.body) {
        if (upstream.body) upstream.body.cancel().catch(() => {});
        return fail(!upstream.body ? 'no-body'
          : declared > POSTER_MAX_BYTES ? 'too-large' : `bad-type:${type || '-'}`,
          upstream.status);
      }
      // Baca streaming dengan cap + idle timeout: body raksasa/lambat
      // diputus di tengah, tidak ditampung dulu baru ditolak.
      const reader = upstream.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          if (Date.now() - started > 30000) {
            await reader.cancel().catch(() => {});
            return fail('read-timeout', upstream.status);
          }
          const { done, value } = await readChunkIdle(reader, 10000);
          if (done) break;
          total += value.length;
          if (total > POSTER_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            return fail('too-large', upstream.status);
          }
          chunks.push(Buffer.from(value));
        }
      } catch { return fail('read-error', upstream.status); }
      return { type, buf: Buffer.concat(chunks),
        upstreamStatus: upstream.status,
        durationMs: Date.now() - started };
    }
    // Varian kecil dulu (poster MovieBox raksasa jadi ringan);
    // varian ditolak CDN (404/bad-type/dll) -> URL asli. Varian
    // too-large berarti parameter resize diabaikan CDN dan aslinya
    // lebih besar lagi, jadi tidak dicoba.
    const variant = posterVariantUrl(url);
    let result = variant ? await tryPoster(variant) : null;
    if (!result || (result.failed && result.reason !== 'too-large')) {
      result = await tryPoster(url);
    }
    if (result.failed) {
      logEvent('poster-fail', {
        provider: posterProviderOf(host), host,
        status: result.upstreamStatus, reason: result.reason,
        attempts, durationMs: Date.now() - started,
      });
      return result;
    }
    storePoster(url, result.type, result.buf);
    return result;
  }
  app.get('/api/poster', rateLimit('poster', 600), requireRoomToken,
    async (req, res) => {
      const started = Date.now();
      const url = String(req.query.u || '');
      const host = hostOf(url);
      const posterProv = posterProviderOf(host);
      if (posterProv !== 'moviebox' && posterProv !== 'lainnya' &&
          !/(?:^|;\s*)csweb-adult-mode=1(?:;|$)/.test(String(req.headers.cookie || ''))) {
        return res.status(403).json({ error: 'poster 18+ hanya di Mode 18+' });
      }
      const cachedPoster = posterCache.get(url);
      if (cachedPoster && Date.now() - cachedPoster.at < 86400000) {
        notePoster(host, 'cache', { bytes: cachedPoster.buf.length,
          durationMs: Date.now() - started });
        posterCache.delete(url);
        posterCache.set(url, cachedPoster);
        res.set('content-type', cachedPoster.type);
        res.set('cache-control', 'private, max-age=86400');
        return res.send(cachedPoster.buf);
      }
      if (!isHttpUrl(url) || url.length > 2000 ||
          isPrivateHost(hostOf(url)) || !proxyHostAllowed(hostOf(url))) {
        notePoster(host, 'invalid', { reason: 'invalid-url',
          durationMs: Date.now() - started });
        return res.status(400).json({ error: 'poster tidak valid' });
      }
      // Negative-cache singkat: poster yang baru gagal tidak
      // ditembak ulang beruntun oleh retry klien/grid berikutnya.
      if ((posterFailUntil.get(url) || 0) > Date.now()) {
        notePoster(host, cachedPoster ? 'stale' : 'negative',
          { reason: 'negative-cache', durationMs: Date.now() - started });
        if (cachedPoster) {
          res.set('content-type', cachedPoster.type);
          res.set('cache-control', 'no-cache');
          return res.send(cachedPoster.buf);
        }
        return res.status(502).json({ error: 'poster gagal' });
      }
      // Dedupe in-flight: permintaan kembar berbagi satu fetch,
      // penunggu per URL dibatasi supaya koneksi tidak menumpuk.
      let entry = posterInFlight.get(url);
      if (entry && entry.followers >= 64) {
        if (cachedPoster) {
          notePoster(host, 'stale', { reason: 'busy-stale',
            bytes: cachedPoster.buf.length, durationMs: Date.now() - started });
          res.set('content-type', cachedPoster.type);
          res.set('cache-control', 'no-cache');
          return res.send(cachedPoster.buf);
        }
        notePoster(host, 'busy', { reason: 'busy',
          durationMs: Date.now() - started });
        return res.status(429).json({ error: 'poster sibuk, tunggu sebentar' });
      }
      if (!entry) {
        if (activePosters >= 32 || (activePostersByIp.get(req.ip || '') || 0) >= 12) {
          if (cachedPoster) {
            res.set('content-type', cachedPoster.type);
            res.set('cache-control', 'no-cache');
            return res.send(cachedPoster.buf);
          }
          return res.status(429).json({ error: 'poster sibuk, tunggu sebentar' });
        }
        activePosters++;
        activePostersByIp.set(req.ip || '', (activePostersByIp.get(req.ip || '') || 0) + 1);
        entry = { followers: 0, promise: null };
        entry.promise = fetchPoster(url)
          .catch(() => ({ failed: true, reason: 'fetch-error' }))
          .finally(() => {
            activePosters--;
            const leftP = (activePostersByIp.get(req.ip || '') || 1) - 1;
            if (leftP <= 0) activePostersByIp.delete(req.ip || '');
            else activePostersByIp.set(req.ip || '', leftP);
            posterInFlight.delete(url);
          });
        posterInFlight.set(url, entry);
      } else entry.followers++;
      const fetched = await entry.promise;
      const fresh = fetched && !fetched.failed ? fetched : null;
      const serve = fresh || posterCache.get(url) || cachedPoster;
      if (!serve) {
        notePoster(host, 'fail', {
          upstreamStatus: fetched && fetched.upstreamStatus,
          reason: (fetched && fetched.reason) || 'fetch-error',
          durationMs: Date.now() - started,
        });
        // too-large itu deterministik dan penolakannya murah
        // (content-length dicek sebelum body dibaca): jangan
        // di-negative-cache, banjir baris negative di log dan
        // retry klien selalu kena tembok. Gagal lain tetap 30 dtk.
        if (fetched && fetched.reason === 'too-large') {
          posterFailUntil.delete(url);
        } else {
          while (posterFailUntil.size > 1000) {
            posterFailUntil.delete(posterFailUntil.keys().next().value);
          }
          posterFailUntil.set(url, Date.now() + 30000);
        }
        return res.status(502).json({ error: 'poster gagal' });
      }
      notePoster(host, fresh ? 'ok' : 'stale', {
        upstreamStatus: fetched && fetched.upstreamStatus,
        reason: fresh ? '' : (fetched && fetched.reason) || 'stale-cache',
        bytes: serve.buf.length, durationMs: Date.now() - started,
      });
      posterFailUntil.delete(url);
      res.set('content-type', serve.type);
      // Poster basi jangan dikunci browser 24 jam: upstream pulih,
      // permintaan berikut harus mengambil yang segar.
      res.set('cache-control', fresh ? 'private, max-age=86400' : 'no-cache');
      return res.send(serve.buf);
    });
  const sourcesInFlight = new Map();
  app.get(['/api/movie/sources', '/api/provider/:provider/sources'],
    rateLimit('sources', 60), requireRoomToken, movieRoute(async (req) => {
    const provider = providerOf(req);
    const id = cleanText(req.query.id, 40).replace(/[^A-Za-z0-9_-]/g, '');
    const detailPath = cleanText(req.query.detailPath, 200).replace(/[^A-Za-z0-9._~-]/g, '');
    const se = Math.min(100, Math.max(0, parseInt(req.query.se, 10) || 0));
    const ep = Math.min(2000, Math.max(0, parseInt(req.query.ep, 10) || 0));
    if (!id || !detailPath) throw new Error('id/detailPath kosong');
    // URL bertanda tangan tidak disimpan di cache bersama; hanya
    // permintaan bersamaan yang persis sama berbagi satu resolve
    // (dedupe in-flight), sesudah selesai resolve berikutnya segar.
    const fresh = true;
    const fromCache = false;
    const adultAllowed = req.query.adult === '1';
    const sourcesKey = `${provider.id}:${adultAllowed ? '18:' : ''}` +
      `${id}:${detailPath}:${se}:${ep}`;
    let sourcesPromise = sourcesInFlight.get(sourcesKey);
    if (!sourcesPromise) {
      // Hanya resolve baru yang kena cap global+per-IP; pengikut
      // dedupe in-flight tidak ikut 429.
      const release = providerGate.acquire(req.ip || '');
      if (!release) throw busyError();
      sourcesPromise = Promise.resolve()
        .then(() => provider.loadLinks(id, detailPath, se, ep, adultAllowed))
        .finally(() => release());
      if (sourcesInFlight.size < 200) {
        sourcesInFlight.set(sourcesKey, sourcesPromise
          .finally(() => sourcesInFlight.delete(sourcesKey)));
        sourcesPromise = sourcesInFlight.get(sourcesKey);
      }
    }
    const sources = await sourcesPromise;
    // Provider campuran bisa menandai hasil dewasa (MovieBox
    // isPornographic/custom adult): tanpa adult=1 ditolak di sini
    // juga, konsisten dengan gerbang detail.
    const resultAdult = Boolean(provider.adult ||
      (!Array.isArray(sources) && sources && sources.adult));
    if (resultAdult && !adultAllowed) {
      throw new Error('sumber 18+ hanya di Mode 18+');
    }
    const sourceList = Array.isArray(sources) ? sources : (sources.sources || []);
    const captions = Array.isArray(sources) ? [] : (sources.captions || []);
    noteSources('server', sourceList, resultAdult || adultAllowed
      ? { se, ep, cached: fromCache, fresh, adult: true }
      : { id, detailPath, se, ep, cached: fromCache, fresh });
    const sourceBatchIds = new Set();
    let sourceBatchCreated = 0;
    const result = {
      captions: (Array.isArray(captions) ? captions : []).slice(0, 20)
        .map((c) => c && ({ lang: cleanText(c.lang, 40),
          url: safeCaptionUrl(c.url) }))
        .filter((c) => c && c.url),
      sources: sourceList
        .filter((s) => {
          if (!s || !isHttpUrl(s.url) || isPrivateHost(hostOf(s.url))) return false;
          let parsed;
          try { parsed = new URL(s.url); } catch { return false; }
          if (parsed.port && !['80', '443'].includes(parsed.port)) return false;
          return proxyHostAllowed(hostOf(s.url));
        })
        .slice(0, 30).map((s) => {
        const kind = sourceKind(s);
        return {
          label: cleanText(s.label, 60),
          quality: Math.max(0, parseInt(s.quality, 10) || 0),
          codec: cleanText(s.codec, 30),
          via: cleanText(s.via, 30) || 'mobile',
          // Sumber rute ini sudah terdaftar di proksi server (url
          // /api/stream/...): klien jangan mendaftarkannya lagi ke
          // register-source (URL relatif -> host kosong -> 400).
          origin: 'server',
          ext: cleanText(s.ext || new URL(s.url).pathname
            .split('.').pop(), 10).toLowerCase(),
          kind,
          // Semua lewat proksi server; directUrl tidak lagi dikirim.
          url: (() => {
            const reg = registerStreamEntry(s.url, s.headers, '',
              { adult: Boolean(resultAdult || adultAllowed || (posterProviderOf(hostOf(s.url)) !== 'moviebox' && posterProviderOf(hostOf(s.url)) !== 'lainnya')),
                provider: provider.id }, req.ip || '',
              { deferEvict: true });
            sourceBatchIds.add(reg.id);
            if (reg.created) sourceBatchCreated++;
            return reg.path;
          })(),
          directUrl: '',
        };
      }),
    };
    // Batch sumber atomik: evict sekali sesudah semua terdaftar,
    // batch ini dilindungi dan cap pemilik naik sebesar batch.
    streamRegistry.evict(req.ip || '', {
      protectedIds: sourceBatchIds, allowance: sourceBatchCreated });
    return result;
  }));

  // Caption hanya dari host allowlist; host asing ditolak supaya
  // browser penonton tidak mengambil URL arbitrer dari host room.
  const captionRejectLoggedAt = new Map();
  const safeCaptionUrl = (raw) => {
    const url = String(raw || '').slice(0, 2000);
    if (!url) return '';
    let ok = isHttpUrl(url) && !isPrivateHost(hostOf(url)) &&
      proxyHostAllowed(hostOf(url));
    if (ok) {
      try {
        const parsed = new URL(url);
        if (parsed.port && !['80', '443'].includes(parsed.port)) ok = false;
      } catch { ok = false; }
    }
    if (!ok) {
      const host = hostOf(url) || '(tidak valid)';
      const last = captionRejectLoggedAt.get(host) || 0;
      if (Date.now() - last > 10 * 60 * 1000) {
        if (captionRejectLoggedAt.size > 500) captionRejectLoggedAt.clear();
        captionRejectLoggedAt.set(host, Date.now());
        logEvent('caption-rejected', { host });
      }
      return '';
    }
    return url;
  };
  // Browser mendaftarkan URL sumbernya supaya bisa diproksi server.
  app.post('/api/movie/register-source', rateLimit('register', 120), requireRoomToken,
    express.json({ limit: '16kb' }), async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const url = String(body.url || '');
    let parsedUrl = null;
    try { parsedUrl = new URL(url); } catch { /* ditolak di bawah */ }
    if (url.length > 2000 || String(body.signCookie || '').length > 1000 ||
        !isHttpUrl(url) || isPrivateHost(hostOf(url)) ||
        (parsedUrl && parsedUrl.port && !['80', '443'].includes(parsedUrl.port)) ||
        !proxyHostAllowed(hostOf(url))) {
      logEvent('register-source', { ok: false, host: hostOf(url) });
      res.status(400).json({ error: 'URL tidak diizinkan' });
      return;
    }
    try { await assertPublicHost(hostOf(url)); } catch {
      logEvent('register-source', { ok: false, host: hostOf(url) });
      res.status(400).json({ error: 'URL tidak diizinkan' });
      return;
    }
    const headers = {};
    const signCookie = cleanText(body.signCookie, 1000);
    if (signCookie) headers.Cookie = signCookie;
    // Meta tidak lagi null: host CDN dewasa menurunkan provider+
    // adult, flag klien hanya bisa menaikkan, bukan menurunkan.
    const derivedProvider = posterProviderOf(hostOf(url));
    const derivedAdult = derivedProvider !== 'moviebox' &&
      derivedProvider !== 'lainnya';
    const meta = {
      adult: Boolean(derivedAdult || body.adult === true ||
        ['xvideos','xnxx','pornhub','redtube','youporn','tube8','porntrex','sexvid','eporner']
          .includes(String(body.provider || '').toLowerCase())),
      provider: cleanText(derivedAdult ? derivedProvider
        : body.provider, 40),
    };
    logEvent('register-source', {
      ok: true, host: hostOf(url), adult: meta.adult,
      provider: meta.provider,
      ext: url.toLowerCase().split('?')[0].split('.').pop().slice(0, 10),
      signCookie: Boolean(signCookie),
    });
    res.json({ url: registerStream(url, headers, '', meta, req.ip || '') });
  });

  async function readChunkIdle(reader, idleMs = 30000) {
    let timer;
    try {
      return await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reader.cancel().catch(() => {});
            reject(new Error('upstream diam terlalu lama'));
          }, idleMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }
  let activeStreams = 0;
  const activeStreamsByIp = new Map();
  const stream404Hits = new Map();
  const streamHandlerInner = async (req, res) => {
    // URL capability stream tidak boleh disimpan cache browser/
    // perantara mana pun.
    res.setHeader('Cache-Control', 'private, no-store');
    const registered = streamRegistry.entries.get(req.params.id);
    // Segmen DASH/HLS relatif: /api/stream/<id>/<path segmen> diteruskan
    // ke folder yang sama di CDN, host wajib sama dengan URL terdaftar.
    let entry = registered;
    const rest = req.params[0] || '';
    if (registered && rest) {
      try {
        const target = new URL(rest, registered.url);
        const registeredUrl = new URL(registered.url);
        const dir = registeredUrl.pathname.replace(/[^/]*$/, '');
        const rootExtOk = dir !== '/' ||
          /\.(ts|m4s|mp4|m4a|mpd|m3u8|vtt|srt|webm|mov|aac|mp3)$/i.test(target.pathname);
        if (target.host === registeredUrl.host &&
            target.pathname.startsWith(dir) && rootExtOk) {
          target.search = '';
          entry = { ...registered, url: target.href };
        } else entry = null;
      } catch { entry = null; }
    }
    const range = String(req.headers.range || '').slice(0, 100);
    if (entry && entry.meta && entry.meta.adult &&
        !/(?:^|;\s*)csweb-adult-mode=1(?:;|$)/.test(String(req.headers.cookie || ''))) {
      res.status(403).type('text/plain').send('Konten 18+ hanya di Mode 18+.');
      return;
    }
    if (registered && entry && registered.expires > Date.now()) {
      registered.lastUsed = Date.now();
      registered.expires = Math.min(Date.now() + 6 * 3600 * 1000, (registered.createdAt || Date.now()) + 24 * 3600 * 1000);
      streamRegistry.touch(req.params.id);
    }
    if (!entry || entry.expires < Date.now()) {
      const now404 = Date.now();
      const ip404 = req.ip || 'unknown';
      const hits404 = (stream404Hits.get(ip404) || [])
        .filter((at) => now404 - at < 60000);
      hits404.push(now404);
      stream404Hits.set(ip404, hits404);
      if (stream404Hits.size > 5000) {
        for (const [k, v] of stream404Hits) {
          if (!v.length || now404 - v[v.length - 1] > 60000) stream404Hits.delete(k);
        }
        while (stream404Hits.size > 5000) stream404Hits.delete(stream404Hits.keys().next().value);
      }
      if (hits404.length > 120) {
        res.status(429).send('Terlalu sering, tunggu sebentar.');
        return;
      }
      noteStream({ status: 404, host: '', range, error: 'sumber kedaluwarsa/tidak dikenal' });
      res.status(404).send('Sumber kedaluwarsa, pilih lagi dari daftar sumber.');
      return;
    }
    // Kunci cooldown dari URL saja (tanpa header/query): mendaftarkan
    // ulang URL sama dengan header lain tidak melewati cooldown, dan
    // 429 segmen ikut mendinginkan playlist induknya.
    const cooldownKeyOf = (u) => {
      try { const x = new URL(u); return `${x.origin}${x.pathname}`; }
      catch { return String(u || ''); }
    };
    const cooldownKeys = [...new Set([
      cooldownKeyOf(entry.url),
      ...(registered && registered.url !== entry.url
        ? [cooldownKeyOf(registered.url)] : []),
      ...(entry.parentUrl ? [cooldownKeyOf(entry.parentUrl)] : []),
      ...(registered && registered.parentUrl
        ? [cooldownKeyOf(registered.parentUrl)] : []),
    ])];
    if (cooldownKeys.some((k) => Date.now() < (cdnCooldownUntil.get(k) || 0))) {
      noteStream({ status: 503, host: hostOf(entry.url), range, error: 'cooldown 429 aktif' });
      res.status(503).type('text/plain')
        .send('CDN lagi membatasi server, tunggu dulu baru coba lagi.');
      return;
    }
    const sentHeaders = {
      ...entry.headers,
      'User-Agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/154.0.0.0 Mobile Safari/537.36',
      ...(range ? { Range: range } : {}),
    };
    // Deadline total fase sebelum byte pertama ke klien: header +
    // redirect + prefix sniff + manifest/error body berbagi satu
    // anggaran 60 detik. Byte pertama ditunggu sampai deadline itu
    // (bukan idle 15 detik), jadi CDN lambat tidak kena 502
    // prematur, tapi tetesan byte tidak menahan slot tanpa batas.
    const streamDeadline = Date.now() + 60000;
    const remainingMs = () => streamDeadline - Date.now();
    let clientGone = false;
    req.once('close', () => { clientGone = true; });
    async function attempt(n) {
      const started = Date.now();
      try {
        const { res: upstream, redirects } = await fetchPublic(entry.url, {
          headers: sentHeaders,
        }, streamDeadline);
        const record = {
          attempt: n, status: upstream.status,
          host: hostOf(upstream.url || entry.url),
          contentType: upstream.headers.get('content-type') || '',
          contentLength: upstream.headers.get('content-length') || '',
          contentRange: upstream.headers.get('content-range') || '',
          headersSent: describeHeaders(sentHeaders),
          range, redirects, durationMs: Date.now() - started,
        };
        if (!upstream.ok && upstream.status !== 206 && upstream.body) {
          const reader = upstream.body.getReader();
          const chunks = [];
          let total = 0;
          try {
            let snippetReads = 0;
            while (total < 8192 && snippetReads++ < 128 &&
                remainingMs() > 0) {
              const { done, value } = await readChunkIdle(reader,
                Math.min(5000, remainingMs()));
              if (done) break;
              chunks.push(Buffer.from(value));
              total += value.length;
            }
          } catch { /* abaikan */ }
          reader.cancel().catch(() => {});
          record.bodySnippet = Buffer.concat(chunks).toString('utf8')
            .replace(/https?:\/\/\S+/g, '[url]')
            .replace(/[A-Za-z0-9_-]{32,}/g, '[token]').slice(0, 500);
        }
        noteStream(record);
        return upstream;
      } catch (err) {
        noteStream({
          attempt: n, status: 0, host: hostOf(entry.url), contentType: '',
          headersSent: describeHeaders(sentHeaders), range, redirects: [],
          durationMs: Date.now() - started,
          error: String((err.cause && err.cause.message) || err.message || err).slice(0, 500),
        });
        throw err;
      }
    }
    let upstream;
    let contentType = '';
    let manifestKind = '';
    let prefixReader = null;
    let prefixChunks = [];
    let prefixDone = false;
    // Maksimal dua kali ambil upstream dalam deadline yang sama:
    // 5xx, error jaringan, dan prefix yang gagal sebelum byte
    // pertama ke klien dicoba ulang sekali, bukan langsung 502.
    for (let fetchTry = 1; fetchTry <= 2; fetchTry++) {
      try {
        upstream = await attempt(fetchTry);
      } catch (err) {
        if (fetchTry < 2 && !clientGone && remainingMs() > 5000) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        res.status(502).type('text/plain')
          .send(`Gagal mengambil video: ${err.message}`);
        return;
      }
      if (upstream.status >= 500 && fetchTry < 2 && !clientGone &&
          remainingMs() > 5000) {
        if (upstream.body) upstream.body.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      if (upstream.status === 429) {
        for (const k of cooldownKeys) {
          cdnCooldownUntil.set(k, Date.now() + 10 * 60 * 1000);
          while (cdnCooldownUntil.size > 1000) {
            cdnCooldownUntil.delete(cdnCooldownUntil.keys().next().value);
          }
        }
      }
      if (!upstream.ok && upstream.status !== 206) {
        logEvent('stream-error', { host: hostOf(entry.url),
          status: upstream.status,
          ext: String(entry.url).split('?')[0].split('.').pop() });
        res.status(502).type('text/plain')
          .send(`CDN menolak video (HTTP ${upstream.status}), coba sumber lain.`);
        return;
      }
      contentType = upstream.headers.get('content-type') || '';
      const hintDash = /dash\+xml/i.test(contentType) ||
        /\.mpd($|\?)/i.test(entry.url);
      const hintPlaylist = /mpegurl/i.test(contentType) ||
        /\.m3u8($|\?)/i.test(entry.url);
      manifestKind = hintDash ? 'dash' : hintPlaylist ? 'hls' : '';
      // Intip isi awal passthrough: manifest yang menyamar sebagai
      // .mp4/octet-stream (atau hint .mpd berisi HLS dan sebaliknya)
      // tetap di-rewrite; byte intipan diteruskan apa adanya bila
      // ternyata bukan manifest, jadi video tidak berubah. Prolog
      // PI/komentar/DOCTYPE besar ('pending') dibaca terus sampai
      // root MPD ketemu, cap 512 KB, dalam deadline total.
      prefixReader = null;
      prefixChunks = [];
      prefixDone = false;
      if (upstream.ok && upstream.body) {
        prefixReader = upstream.body.getReader();
        req.once('close', () => prefixReader.cancel().catch(() => {}));
        let prefixBytes = 0;
        let prefixReads = 0;
        let prefixText = '';
        let sniffState = '';
        let lastSniffLen = 0;
        const decoder = new TextDecoder();
        try {
          while (prefixBytes < 512 * 1024 && prefixReads < 4096) {
            if (remainingMs() <= 0) {
              throw new Error('deadline upstream habis');
            }
            prefixReads++;
            // Byte pertama: tunggu sampai deadline total, bukan
            // idle pendek. Chunk berikutnya idle 15 detik.
            const idle = prefixReads === 1
              ? remainingMs() : Math.min(15000, remainingMs());
            const { done, value } =
              await readChunkIdle(prefixReader, idle);
            if (done) { prefixDone = true; break; }
            prefixChunks.push(Buffer.from(value));
            prefixBytes += value.length;
            const chunkText = decoder.decode(value, { stream: true });
            prefixText += chunkText;
            // Prolog pending tanpa '>' di chunk ini belum bisa
            // berubah keputusan: jangan sniff ulang teks raksasa.
            if (sniffState === 'pending' &&
                (!chunkText.includes('>') ||
                 prefixText.length - lastSniffLen < 65536)) {
              continue;
            }
            lastSniffLen = prefixText.length;
            const sniffed = sniffManifestKind(prefixText);
            sniffState = sniffed;
            if (sniffed === 'dash' || sniffed === 'hls') {
              manifestKind = sniffed; break;
            }
            if (sniffed === 'pending') continue;
            const head = prefixText.replace(/^\uFEFF/, '').trimStart();
            if (head && !head.startsWith('#') && !head.startsWith('<')) break;
            if (head.startsWith('#') && head.length >= 7) break;
            if (head.startsWith('<')) break;
          }
        } catch {
          if (fetchTry < 2 && !clientGone && remainingMs() > 5000) {
            if (prefixReader) prefixReader.cancel().catch(() => {});
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          res.status(502).type('text/plain').send('Stream gagal dibaca.');
          return;
        }
        // Sniff akhir sekali + prolog pending mentok cap: jangan
        // passthrough mentah (BaseURL/segmen absolut asing lolos),
        // perlakukan DASH dan baca+rewrite dalam batas readLimited.
        if (sniffState === 'pending' && !prefixDone) {
          const finalSniff = sniffManifestKind(prefixText);
          manifestKind = finalSniff === 'hls' ? 'hls' : 'dash';
        }
      }
      break;
    }
    const readLimited = async (limit) => {
      if (!upstream.body && !prefixReader) return '';
      const reader = prefixReader || upstream.body.getReader();
      if (!prefixReader) {
        req.once('close', () => reader.cancel().catch(() => {}));
      }
      const chunks = [...prefixChunks];
      let total = chunks.reduce((n, c) => n + c.length, 0);
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('terlalu besar');
      }
      if (prefixDone) return Buffer.concat(chunks).toString('utf8');
      for (;;) {
        if (remainingMs() <= 0) {
          await reader.cancel().catch(() => {});
          throw new Error('manifest deadline habis');
        }
        const { done, value } = await readChunkIdle(reader,
          Math.min(15000, remainingMs()));
        if (done) break;
        total += value.length;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new Error('terlalu besar');
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString('utf8');
    };
    if (manifestKind === 'dash' && upstream.ok) {
      let text;
      try { text = await readLimited(2 * 1024 * 1024); }
      catch { res.status(502).type('text/plain').send('Manifest rusak.'); return; }
      // Arahkan segmen relatif ke proksi ini; template absolut dipotong
      // jadi nama berkasnya saja supaya $Number$ tetap bekerja.
      const base = `/api/stream/${req.params.id}/`;
      const rewritten = rewriteDashManifest(text, base);
      logEvent('dash-manifest', { host: hostOf(entry.url), bytes: text.length });
      res.status(200);
      res.setHeader('Content-Type', 'application/dash+xml');
      res.send(rewritten);
      return;
    }
    if (manifestKind === 'hls' && upstream.ok) {
      // Body hasil rewrite bukan potongan Range: status selalu 200.
      res.status(200);
      let text;
      try { text = await readLimited(2 * 1024 * 1024); }
      catch { res.status(502).type('text/plain').send('Playlist rusak.'); return; }
      const lines = text.split('\n');
      const segmentTotal = lines
        .filter((line) => line.trim() && !line.trim().startsWith('#')).length;
      if (lines.length > 6000 || segmentTotal > 2500) {
        res.status(502).type('text/plain').send('Playlist terlalu panjang.');
        return;
      }
      // Segmen/URI hanya didaftarkan bila https port standar dan
      // host-nya allowlist atau se-registrable-domain (domain asli,
      // bukan IP/satu label) dengan playlist; URL asli tidak bocor.
      const segmentAllowed = (target) => {
        let parsed;
        try { parsed = new URL(target); } catch { return false; }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
        if (parsed.port && parsed.port !== '443') return false;
        const host = parsed.hostname;
        if (isPrivateHost(host)) return false;
        return proxyHostAllowed(host) ||
          sameRegistrableDomain(entry.url, target);
      };
      const out = [];
      let rejectPlaylist = false;
      let registeredTotal = 0;
      // Batch segmen atomik, dibebankan ke fetcher playlist ini
      // (req.ip), bukan owner playlist: penonton yang mengambil
      // playlist tidak menghabiskan cap host, dan evict baru jalan
      // sesudah batch utuh dengan batch dilindungi.
      const batchIds = new Set();
      const batchCreatedIds = [];
      const registerSegment = (target) => {
        const reg = registerStreamEntry(target,
          headersForHost(entry.headers, entry.url, target), entry.url,
          entry.meta || null, req.ip || '',
          { deferEvict: true, parentId: req.params.id });
        batchIds.add(reg.id);
        if (reg.created) batchCreatedIds.push(reg.id);
        return reg.path;
      };
      // URI tanpa kutip/kutip tunggal/spasi di sekitar '=' tetap
      // dihitung kuota dan di-rewrite, bukan lolos mentah.
      const uriTotal = (text.match(
        /URI\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,]+)/g) || []).length;
      if (uriTotal + segmentTotal > 2500) {
        res.status(502).type('text/plain').send('Playlist terlalu banyak URI.');
        return;
      }
      const quotaKey = req.ip || '';
      const quotaNow = Date.now();
      const quota = playlistQuota.get(quotaKey);
      if (quota && quotaNow - quota.at < 60000 &&
          quota.count + uriTotal + segmentTotal > 3000) {
        res.status(429).type('text/plain').send('Terlalu banyak playlist.');
        return;
      }
      playlistQuota.set(quotaKey, quota && quotaNow - quota.at < 60000
        ? { at: quota.at, count: quota.count + uriTotal + segmentTotal }
        : { at: quotaNow, count: uriTotal + segmentTotal });
      if (playlistQuota.size > 5000) playlistQuota.clear();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) { out.push(line); continue; }
        if (trimmed.startsWith('#')) {
          let dropLine = false;
          const rewrittenLine = line.replace(
            /URI\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g,
            (m, dq, sq, uq) => {
            const uri = dq !== undefined ? dq : sq !== undefined ? sq : uq;
            try {
              const target = new URL(uri, entry.url).href;
              if (!segmentAllowed(target)) {
                // Key/map asing: playlist tidak bisa diputar utuh,
                // tolak semuanya daripada URI="" yang merusak.
                if (/^#EXT-X-(KEY|MAP)\b/.test(trimmed)) rejectPlaylist = true;
                else dropLine = true;
                return m;
              }
              if (++registeredTotal > 2500) { rejectPlaylist = true; return m; }
              return `URI="${registerSegment(target)}"`;
            } catch {
              if (/^#EXT-X-(KEY|MAP)\b/.test(trimmed)) rejectPlaylist = true;
              else dropLine = true;
              return m;
            }
          });
          if (!dropLine) out.push(rewrittenLine);
          continue;
        }
        try {
          const target = new URL(trimmed, entry.url).href;
          if (!segmentAllowed(target)) {
            // Buang segmen asing beserta EXTINF/STREAM-INF di atasnya
            // supaya playlist hasil tetap valid.
            const prev = out.length ? out[out.length - 1].trim() : '';
            if (/^#EXTINF\b/.test(prev) || /^#EXT-X-STREAM-INF\b/.test(prev)) out.pop();
            continue;
          }
          if (++registeredTotal > 2500) { rejectPlaylist = true; continue; }
          out.push(registerSegment(target));
        } catch {
          const prev = out.length ? out[out.length - 1].trim() : '';
          if (/^#EXTINF\b/.test(prev) || /^#EXT-X-STREAM-INF\b/.test(prev)) out.pop();
        }
      }
      if (rejectPlaylist) {
        // Batch yatim dibuang lagi (entri lama bersama tidak ikut),
        // lalu evict biasa tanpa perlindungan batch.
        for (const id of batchCreatedIds) streamRegistry.remove(id);
        streamRegistry.evict(req.ip || '');
        res.status(502).type('text/plain')
          .send('Playlist berisi key/map dari host tidak diizinkan.');
        return;
      }
      streamRegistry.evict(req.ip || '', {
        protectedIds: batchIds, allowance: batchCreatedIds.length });
      const rewritten = out.join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.send(rewritten);
      return;
    }
    res.status(upstream.status);
    res.setHeader('Content-Type', /^(video|audio)\//i.test(contentType) ? contentType : 'video/mp4');
    for (const header of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    if (!upstream.body && !prefixReader) {
      res.end();
      return;
    }
    const reader = prefixReader || upstream.body.getReader();
    if (!prefixReader) req.on('close', () => reader.cancel().catch(() => {}));
    let bytes = 0;
    let truncated = false;
    const streamStarted = Date.now();
    const writeBuf = async (buf) => {
      bytes += buf.length;
      if (res.write(buf)) return true;
      // Klien lambat yang berhenti membaca juga dibatasi:
      // drain tidak datang 30 detik = putus, slot bebas.
      const drained = await new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); resolve(false); }, 30000);
        const cleanup = () => {
          clearTimeout(timer);
          res.off('drain', onDrain); res.off('close', onClose);
        };
        const onDrain = () => { cleanup(); resolve(true); };
        const onClose = () => { cleanup(); resolve(false); };
        res.once('drain', onDrain);
        res.once('close', onClose);
      });
      return drained && !res.destroyed;
    };
    try {
      for (const chunk of prefixChunks) {
        if (!(await writeBuf(chunk))) {
          truncated = !res.destroyed;
          await reader.cancel().catch(() => {});
          break;
        }
      }
      for (;;) {
        if (truncated || prefixDone) break;
        // Batas durasi total: upstream yang menetes 1 byte/29 detik
        // tidak boleh menahan slot stream selamanya.
        if (Date.now() - streamStarted > 10 * 60 * 1000) {
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        const { done, value } = await readChunkIdle(reader, 30000);
        if (done) break;
        if (!(await writeBuf(Buffer.from(value)))) {
          truncated = !res.destroyed;
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } catch { /* klien putus di tengah */ }
    if (process.env.LOG_STREAM === '1' || bytes > 5 * 1024 * 1024) {
      logEvent('stream-end', {
        host: hostOf(entry.url), bytes, durationMs: Date.now() - streamStarted,
      });
    }
    // Terpotong di tengah (batas 30 menit/drain macet): hancurkan
    // koneksi, jangan end normal yang terlihat seperti selesai.
    if (truncated && !res.destroyed) res.destroy();
    else res.end();
  };
  const streamHandler = async (req, res) => {
    const ip = req.ip || 'unknown';
    if (activeStreams >= 64 || (activeStreamsByIp.get(ip) || 0) >= 8) {
      res.status(429).type('text/plain').send('Terlalu banyak stream bersamaan, tunggu sebentar.');
      return;
    }
    activeStreams++;
    activeStreamsByIp.set(ip, (activeStreamsByIp.get(ip) || 0) + 1);
    try {
      await streamHandlerInner(req, res);
    } catch {
      if (!res.headersSent) res.status(502).type('text/plain').send('Stream gagal.');
      else if (!res.destroyed) res.destroy();
    } finally {
      activeStreams--;
      const left = (activeStreamsByIp.get(ip) || 1) - 1;
      if (left <= 0) activeStreamsByIp.delete(ip);
      else activeStreamsByIp.set(ip, left);
    }
  };
  app.get('/api/stream/:id', streamHandler);
  app.get('/api/stream/:id/*', streamHandler);

  app.use((err, req, res, next) => {
    if (res.headersSent) { next(err); return; }
    if (err && (err.type === 'entity.parse.failed' ||
        err instanceof SyntaxError)) {
      res.status(400).json({ error: 'JSON tidak valid' });
      return;
    }
    if (err && err.type === 'entity.too.large') {
      res.status(413).json({ error: 'body terlalu besar' });
      return;
    }
    logEvent('http-error', { path: req.path,
      error: cleanText(err && err.message || err, 200) });
    res.status(500).json({ error: 'server error' });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
  const rooms = new Map();

  function getRoom(code) {
    if (!rooms.has(code)) {
      rooms.set(code, {
        code,
        hostId: '',
        hostSeenAt: 0,
        members: new Map(),
        chat: [],
        state: { url: '', title: '', playing: false, position: 0, updatedAt: Date.now(), by: '', meta: null },
      });
    }
    return rooms.get(code);
  }

  function broadcast(room, payload, except) {
    const text = JSON.stringify(payload);
    for (const member of room.members.values()) {
      if (member.ws !== except && member.ws.readyState === member.ws.OPEN) {
        if (member.ws.bufferedAmount > 1024 * 1024) {
          member.ws.terminate();
          continue;
        }
        member.ws.send(text);
      }
    }
  }

  function broadcastState(room, action, exceptWs) {
    for (const member of room.members.values()) {
      if (member.ws === exceptWs || member.ws.readyState !== member.ws.OPEN) continue;
      if (member.ws.bufferedAmount > 1024 * 1024) { member.ws.terminate(); continue; }
      member.ws.send(JSON.stringify({ type: 'sync', action, hostId: room.hostId,
        state: publicState(room.state, Date.now(), Boolean(member.adultMode)) }));
    }
  }
  function memberNames(room) {
    return [...room.members.values()].map((m) => m.name);
  }

  const joinHits = new Map();
  const wsByIp = new Map();
  let globalJoinHits = [];
  wss.on('connection', (ws, req) => {
    if (wss.clients.size > 1000) { ws.close(); return; }
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) { ws.close(); return; }
      } catch { ws.close(); return; }
    }
    const wsIp = clientIpFromXff(req.headers['x-forwarded-for'],
      req.socket.remoteAddress);
    if ((wsByIp.get(wsIp) || 0) >= 20) { ws.close(); return; }
    wsByIp.set(wsIp, (wsByIp.get(wsIp) || 0) + 1);
    const joinTimer = setTimeout(() => { if (!joined) ws.close(); }, 30000);
    joinTimer.unref();
    ws.on('error', () => {});
    let joined = null;
    let lastChatAt = 0;
    let lastSyncAt = 0;
    let lastStopAt = 0;
    let lastUrlAt = 0;
    let lastAnchorAt = 0;
    let lastPingAt = 0;
    let joinAttempts = 0;
    let messageHits = [];
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw) => {
      const nowMsg = Date.now();
      messageHits = messageHits.filter((at) => nowMsg - at < 60000);
      messageHits.push(nowMsg);
      if (messageHits.length > 300) { ws.close(); return; }
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'join' && !joined) {
        const nowJoin = Date.now();
        const hits = (joinHits.get(wsIp) || []).filter((at) => nowJoin - at < 60000);
        globalJoinHits = globalJoinHits.filter((at) => nowJoin - at < 60000);
        if (hits.length >= 30 || globalJoinHits.length >= 300 ||
            ++joinAttempts > 10) { ws.close(); return; }
        hits.push(nowJoin);
        globalJoinHits.push(nowJoin);
        joinHits.set(wsIp, hits);
        if (joinHits.size > 5000) {
          for (const [k, v] of joinHits) {
            if (!v.length || nowJoin - v[v.length - 1] > 60000) joinHits.delete(k);
          }
          while (joinHits.size > 5000) joinHits.delete(joinHits.keys().next().value);
        }
        const name = cleanText(msg.name, 32);
        const code = cleanRoomCode(msg.room);
        if (!name || code.length < 4) {
          ws.send(JSON.stringify({ type: 'error', error: 'Nama dan kode room (min. 4 karakter) wajib diisi.' }));
          return;
        }
        if (!rooms.has(code) && rooms.size >= MAX_ROOMS) {
          ws.send(JSON.stringify({ type: 'error', error: 'Server penuh, coba lagi nanti.' }));
          return;
        }
        const room = getRoom(code);
        if (room.members.size >= MAX_MEMBERS_PER_ROOM) {
          ws.send(JSON.stringify({ type: 'error', error: 'Room penuh.' }));
          return;
        }
        const id = crypto.randomBytes(9).toString('base64url');
        const roomToken = issueRoomToken(code, name);
        if (!roomToken) {
          ws.send(JSON.stringify({ type: 'error', error: 'Server penuh, coba lagi nanti.' }));
          return;
        }
        joined = { room, id, name, roomToken, adultMode: msg.adultMode === true };
        room.members.set(id, { ws, name, adultMode: msg.adultMode === true });
        if (!room.hostId) { room.hostId = id; room.hostSeenAt = Date.now(); }
        ws.send(
          JSON.stringify({
            type: 'joined',
            room: code,
            name,
            id,
            hostId: room.hostId,
            isHost: room.hostId === id,
            serverTime: Date.now(),
            members: memberNames(room),
            state: publicState(room.state, Date.now(), msg.adultMode === true),
            chat: room.chat,
            roomToken,
          })
        );
        broadcast(room, { type: 'members', members: memberNames(room), hostId: room.hostId }, ws);
        broadcast(
          room,
          { type: 'chat', message: { system: true, text: `${name} bergabung`, at: Date.now() } },
          ws
        );
        logEvent('room-join', { room: roomLogId(code), name, members: room.members.size });
        return;
      }

      if (msg.type === 'ping') {
        if (joined && joined.room.hostId === joined.id) {
          joined.room.hostSeenAt = Date.now();
        }
        if (Date.now() - lastPingAt < 200) return;
        lastPingAt = Date.now();
        // Ukur offset jam klien<->server buat patokan anchor.
        ws.send(JSON.stringify({
          type: 'pong',
          t0: Number.isFinite(msg.t0) ? msg.t0 : 0,
          serverTime: Date.now(),
        }));
        return;
      }
      if (!joined) return;
      const { room, name } = joined;
      if (msg.type === 'adult-mode') {
        joined.adultMode = msg.adultMode === true;
        const mem = room.members.get(joined.id);
        if (mem) mem.adultMode = joined.adultMode;
        ws.send(JSON.stringify({ type: 'sync', action: 'anchor', hostId: room.hostId,
          state: publicState(room.state, Date.now(), joined.adultMode) }));
        return;
      }

      if (msg.type === 'chat') {
        const now = Date.now();
        if (now - lastChatAt < 300) return;
        lastChatAt = now;
        const text = cleanText(msg.text, 500);
        if (!text) return;
        const message = { name, text, at: now };
        room.chat.push(message);
        if (room.chat.length > MAX_CHAT_HISTORY) room.chat.shift();
        broadcast(room, { type: 'chat', message });
        return;
      }

      if (msg.type === 'sync') {
        const now = Date.now();
        // Wasit: hanya host yang boleh menggerakkan anchor
        // (play/pause/seek/heartbeat). Memulai judul baru (url)
        // mengambil alih host. Penonton tidak bisa menggeser room.
        const isHost = room.hostId === joined.id;
        // Ganti film hanya host. Penonton hanya boleh mengambil alih
        // bila memang tidak ada host yang masih di room (mis. sesudah
        // host keluar tanpa pengganti); sesudah stop pun host tetap
        // host, penonton tidak bisa merebut room.
        const hasHost = Boolean(room.hostId) && room.members.has(room.hostId);
        // Host macet (tab suspend, anchor/ping basi >2 menit) boleh
        // digantikan penonton yang memulai judul baru.
        const hostStale = hasHost && now - (room.hostSeenAt || 0) > 2 * 60 * 1000;
        if (msg.action === 'url' && !isHost && hasHost && !hostStale) return;
        if (isHost) room.hostSeenAt = now;
        if (msg.action !== 'url' && !isHost) return;
        // Anchor punya timestamp sendiri: heartbeat tidak boleh
        // menelan perintah play/pause/seek host sesudahnya.
        if (msg.action === 'anchor') {
          if (now - lastAnchorAt < 2000) return;
          lastAnchorAt = now;
        } else if (msg.action === 'stop') {
          // Stop punya ember sendiri: play/pause sesaat sebelumnya
          // tidak boleh menelan stop (penonton jalan terus).
          if (now - lastStopAt < 200) return;
          lastStopAt = now;
        } else if (msg.action === 'url') {
          // Url juga ember sendiri: stop sesaat sebelumnya tidak
          // menelan film baru.
          if (now - lastUrlAt < 500) return;
          lastUrlAt = now;
        } else {
          if ((msg.action === 'play' || msg.action === 'pause' ||
               msg.action === 'caption' || msg.action === 'seek') &&
              now - lastSyncAt < 200) return;
          lastSyncAt = now;
        }
        const state = room.state;
        const position = Number.isFinite(msg.position) ? Math.min(24 * 3600, Math.max(0, msg.position)) : currentPosition(state, now);
        if (msg.action === 'url') {
          // Semua lewat proksi server: hanya path /api/stream/<id>
          // yang diterima, URL luar/CDN langsung ditolak.
          let proxyPath = '';
          try {
            const parsed = new URL(String(msg.url || ''),
              'http://proxy.invalid');
            if (/^\/api\/stream\/[A-Za-z0-9_-]+$/.test(parsed.pathname)) {
              proxyPath = parsed.pathname;
            }
          } catch { /* ditolak di bawah */ }
          const streamId = proxyPath.split('/').pop();
          const registeredStream = streamId &&
            streamRegistry.entries.get(streamId);
          if (!proxyPath || !registeredStream ||
              registeredStream.expires < Date.now()) return;
          registeredStream.expires = Math.min(Date.now() + 6 * 3600 * 1000, (registeredStream.createdAt || Date.now()) + 24 * 3600 * 1000);
          state.url = proxyPath;
          state.title = cleanText(msg.title, 200);
          state.meta = msg.meta && typeof msg.meta === 'object' ? {
            id: cleanText(msg.meta.id, 40),
            detailPath: cleanText(msg.meta.detailPath, 200).replace(/[^A-Za-z0-9._~-]/g, ''),
            se: Math.min(100, Math.max(0, parseInt(msg.meta.se, 10) || 0)),
            ep: Math.min(2000, Math.max(0, parseInt(msg.meta.ep, 10) || 0)),
            label: cleanText(msg.meta.label, 60),
            quality: Math.max(0, parseInt(msg.meta.quality, 10) || 0),
            kind: cleanText(msg.meta.kind, 20),
            ext: cleanText(msg.meta.ext, 10),
            captionUrl: safeCaptionUrl(msg.meta.captionUrl),
            captionLang: cleanText(msg.meta.captionLang, 40),
            adult: Boolean(registeredStream.meta && registeredStream.meta.adult) ||
              msg.meta.adult === true,
            provider: cleanText((registeredStream.meta &&
              registeredStream.meta.provider) || msg.meta.provider, 40),
            mode: 'proksi',
          } : (registeredStream.meta ? {
            // Klien tanpa meta: meta registry (turunan host CDN/
            // provider) tetap dipakai, gerbang 18+ penonton jalan
            // dan judul dewasa tidak bocor ke log.
            id: '', detailPath: '', se: 0, ep: 0, label: '',
            quality: 0, kind: '', ext: '', captionUrl: '',
            captionLang: '',
            adult: Boolean(registeredStream.meta.adult),
            provider: cleanText(registeredStream.meta.provider, 40),
            mode: 'proksi',
          } : null);
          room.hostId = joined.id;
          room.hostSeenAt = now;
          // Resume/quality-switch host: posisi+jeda awal ikut state,
          // penonton tidak mulai dari 0 lalu seek besar 5 detik lagi.
          state.position = position;
          state.playing = msg.playing !== false;
        } else if (msg.action === 'play') {
          state.position = position;
          state.playing = true;
        } else if (msg.action === 'pause') {
          state.position = position;
          state.playing = false;
        } else if (msg.action === 'seek') {
          state.position = position;
        } else if (msg.action === 'caption') {
          if (state.meta) {
            state.meta.captionUrl = safeCaptionUrl(msg.captionUrl);
            state.meta.captionLang = cleanText(msg.captionLang, 40);
          }
        } else if (msg.action === 'stop') {
          state.url = '';
          state.title = '';
          state.meta = null;
          state.position = 0;
          state.playing = false;
        } else if (msg.action === 'anchor') {
          // Heartbeat host: posisi + status putar terkini.
          state.position = position;
          state.playing = msg.playing === true;
        } else {
          return;
        }
        state.updatedAt = now;
        state.by = name;
        if (msg.action !== 'anchor') {
          logEvent('room-sync', {
            room: roomLogId(room.code), name, action: msg.action,
            title: state.meta && state.meta.adult ? '[18+]'
              : state.meta ? cleanText(state.title, 80)
              : '[tanpa-meta]',
            position: Math.round(state.position),
            ...(state.meta ? { label: state.meta.label, quality: state.meta.quality, mode: state.meta.mode } : {}),
          });
        }
        broadcastState(room, msg.action, ws);
      }
    });

    ws.on('close', () => {
      clearTimeout(joinTimer);
      const leftIp = (wsByIp.get(wsIp) || 1) - 1;
      if (leftIp > 0) wsByIp.set(wsIp, leftIp); else wsByIp.delete(wsIp);
      if (!joined) return;
      const { room, id, name, roomToken } = joined;
      if (roomToken) roomTokens.delete(roomToken);
      logEvent('room-leave', { room: roomLogId(room.code), name, members: room.members.size - 1 });
      room.members.delete(id);
      if (room.members.size === 0) {
        rooms.delete(room.code);
      } else {
        if (room.hostId === id) {
          room.hostId = room.members.keys().next().value;
          room.hostSeenAt = Date.now();
        }
        broadcast(room, { type: 'members', members: memberNames(room), hostId: room.hostId });
        broadcast(room, {
          type: 'chat',
          message: { system: true, text: `${name} keluar`, at: Date.now() },
        });
      }
      joined = null;
    });
  });

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of roomTokens) {
      if (v.expires < now) roomTokens.delete(k);
    }
    for (const [k, v] of streamRegistry.entries) {
      if (v.expires < now) streamRegistry.remove(k);
    }
    for (const [k, v] of posterCache) {
      if (now - v.at > 86400000) {
        posterCacheBytes -= v.buf.length;
        posterCache.delete(k);
      }
    }
    for (const [k, v] of movieCache) {
      if (now - v.at > 10 * 60 * 1000) movieCache.delete(k);
    }
    for (const [k, v] of rateHits) {
      if (!v.length || now - v[v.length - 1] > 60000) rateHits.delete(k);
    }
    for (const [k, v] of joinHits) {
      if (!v.length || now - v[v.length - 1] > 60000) joinHits.delete(k);
    }
    for (const [k, until] of cdnCooldownUntil) {
      if (until < now) cdnCooldownUntil.delete(k);
    }
    for (const [k, v] of stream404Hits) {
      if (!v.length || now - v[v.length - 1] > 60000) stream404Hits.delete(k);
    }
    for (const [k, v] of movieNewKeysByIp) {
      if (!v.length || now - v[v.length - 1] > 60000) {
        movieNewKeysByIp.delete(k);
      }
    }
    clampPosterBytes('cleanup');
  }, 10 * 60 * 1000);
  cleanup.unref();
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) { client.terminate(); continue; }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);
  heartbeat.unref();
  wss.on('close', () => { clearInterval(heartbeat); clearInterval(cleanup); });

  return { app, server, wss, rooms };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const { server } = createAppServer();
  process.on('unhandledRejection', (err) => {
    console.log(`[log] ${JSON.stringify({ at: new Date().toISOString(), event: 'unhandled-rejection', error: String(err && err.message || err).slice(0, 500) })}`);
  });
  process.on('uncaughtException', (err) => {
    console.log(`[log] ${JSON.stringify({ at: new Date().toISOString(), event: 'uncaught-exception', error: String(err && err.message || err).slice(0, 500) })}`);
    process.exit(1);
  });
  server.listen(port, () => {
    console.log(`Tasirin Streaming v${VERSION} jalan di port ${port} (node ${process.version})`);
    console.log(`Repository ekstensi: ${parseRepos(process.env.EXTENSION_REPOS).map(sanitizeUrlForLog).join(', ')}`);
    console.log('WARP proxy: mati (sengaja, IP server sama buat semua penonton)');
  });
}

module.exports = {
  createAppServer, parseRepos, normalizePlugin, fetchCatalog, cleanRoomCode,
  sourceKind, directEligible, isPrivateHost, guardedLookup, clientIpFromXff,
  posterProviderOf, posterVariantUrl, createConcurrencyGate, rewriteDashManifest,
  sniffManifestKind, createStreamRegistry, registrableDomain,
};

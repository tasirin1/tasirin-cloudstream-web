'use strict';

// Sumber putar diambil langsung dari browser pengguna:
// 1. API mobile MovieBox bertanda tangan (visitor-login + play-info/v2 +
//    resource/v2, selaras provider Android) — IP pengguna di wilayah yang
//    diterima, sedangkan IP server datacenter ditolak API mobile
//    ("Service not available in current region").
// 2. Sumber dari server (MovieBoxWeb + proksi) bila browser kosong.
// 3. API web H5 lama sebagai cadangan terakhir.
window.MovieBoxClient = (() => {
  const HOSTS = ['https://moviebox01.com', 'https://movie-box.co',
    'https://h5-api.aoneroom.com'];
  let bearer = '';
  let host = HOSTS[0];
  let roomToken = '';
  const roomHeaders = () => roomToken ? { 'x-room-token': roomToken } : {};
  const JSON_CAP = 5 * 1024 * 1024;
  async function readJsonCapped(response) {
    const declared = Number(response.headers.get('content-length')) || 0;
    if (declared > JSON_CAP) {
      if (response.body) response.body.cancel().catch(() => {});
      return null;
    }
    if (!response.body || !response.body.getReader) {
      const text = await response.text().catch(() => '');
      if (text.length > JSON_CAP) return null;
      try { return JSON.parse(text); } catch { return null; }
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > JSON_CAP) { reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const chunk of chunks) { buf.set(chunk, off); off += chunk.length; }
    try { return JSON.parse(new TextDecoder().decode(buf)); }
    catch { return null; }
  }
  // Gabung timeout + signal pembatalan; fallback manual bila
  // AbortSignal.any/timeout tidak tersedia (browser lama).
  const fetchSignal = (ms, signal) => {
    if (typeof AbortSignal.any === 'function' &&
        typeof AbortSignal.timeout === 'function') {
      const timeout = AbortSignal.timeout(ms);
      return signal ? AbortSignal.any([timeout, signal]) : timeout;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const done = () => clearTimeout(timer);
    controller.signal.addEventListener('abort', done, { once: true });
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort',
        () => controller.abort(), { once: true });
    }
    return controller.signal;
  };
  const diagPush = (ctx, msg) => { if (ctx && ctx.diag) ctx.diag.push(msg); };

  async function clientToken(ctx = null) {
    const data = await fetch('/api/provider/moviebox/client-token', {
      signal: fetchSignal(8000, ctx && ctx.signal), headers: roomHeaders(),
    }).then((r) => readJsonCapped(r));
    return data && data.token;
  }

  async function request(path, forceHost = '', body = null, ctx = null) {
    let lastError = null;
    for (const h of forceHost ? [forceHost] : [host, ...HOSTS.filter((x) => x !== host)]) {
      const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Request-Lang': 'id',
        'X-Client-Info': JSON.stringify({ timezone: 'Asia/Kolkata' }),
        'X-No-High-Risk-Restrict': '1',
        ...(bearer
          ? { Authorization: `Bearer ${bearer}` }
          : { 'X-Client-Token': await clientToken(ctx) }),
      };
      let response;
      try {
        response = await fetch(h + path, {
          method: body == null ? 'GET' : 'POST', headers,
          body: body == null ? undefined : JSON.stringify(body),
          signal: fetchSignal(12000, ctx && ctx.signal),
        });
      } catch (err) {
        lastError = err.message;
        diagPush(ctx, `${diagName(path)}@${h.split('//')[1].split('.')[0]}:ERR`);
        continue;
      }
      const xUser = response.headers.get('x-user');
      if (xUser) {
        try { bearer = JSON.parse(xUser).token || bearer; } catch { /* abaikan */ }
      }
      const root = await readJsonCapped(response).catch(() => null);
      if (root && root.code === 0) {
        host = h;
        return root.data;
      }
      lastError = root ? `${root.code} ${root.message || ''}` : `HTTP ${response.status}`;
      if (/invalid token/i.test(lastError)) bearer = '';
    }
    throw new Error(`MovieBox: ${lastError}`);
  }

  async function ensureToken(ctx = null) {
    if (!bearer) {
      await request('/wefeed-h5api-bff/subject/trending?page=1&perPage=1',
        '', null, ctx).catch(() => null);
    }
  }

  async function detail(detailPath, ctx = null) {
    await ensureToken(ctx);
    const data = await request(
      `/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`,
      '', null, ctx);
    return (data && data.subject) || {};
  }

  async function playStreams(id, detailPath, se, ep, ctx = null) {
    await detail(detailPath, ctx).catch(() => null);
    const q =
      `subjectId=${encodeURIComponent(id)}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(detailPath)}` +
      '&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
    for (const endpoint of ['download', 'play']) {
      for (const h of HOSTS) for (const signType of [0, 1]) {
        const data = await request(
          `/wefeed-h5api-bff/subject/${endpoint}?${q}&streamSignType=${signType}`,
          h, null, ctx).catch(() => null);
        const streams = (data && data.streams) || [];
        if (streams.length) return streams;
      }
    }
    return [];
  }

  function playable(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
      if (host === 'localhost' || host.endsWith('.local') ||
          /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1') return false;
    } catch { return false; }
    const u = url.toLowerCase();
    return !u.includes('placeholder') && !u.includes('anti_piracy') &&
      !u.includes('antipiracy') && !u.includes('/ad/') &&
      !u.includes('macdn.aoneroom.com/other/');
  }


  // ------------------------------------------------ API mobile bertanda tangan
  // MD5 murni JS (RFC 1321): WebCrypto tidak menyediakan MD5/HMAC-MD5.
  function md5Bytes(input) {
    const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
               5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
               4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
               6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    const K = [];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    const bytes = Array.from(input);
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 0; i < 8; i++) bytes.push(Math.floor(bitLen / Math.pow(2, 8 * i)) % 256);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const rot = (x, c) => (x << c) | (x >>> (32 - c));
    for (let off = 0; off < bytes.length; off += 64) {
      const M = [];
      for (let i = 0; i < 16; i++) {
        M[i] = bytes[off + i * 4] | (bytes[off + i * 4 + 1] << 8) |
          (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24);
      }
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + K[i] + M[g]) | 0;
        A = D; D = C; C = B;
        B = (B + rot(F, S[i])) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const out = [];
    for (const v of [a0, b0, c0, d0]) {
      for (let i = 0; i < 4; i++) out.push((v >>> (8 * i)) & 0xff);
    }
    return out;
  }
  const utf8 = (s) => Array.from(new TextEncoder().encode(s));
  const md5Hex = (s) => md5Bytes(utf8(s))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  function hmacMd5Base64(keyBytes, msg) {
    let key = keyBytes.slice();
    if (key.length > 64) key = md5Bytes(key);
    while (key.length < 64) key.push(0);
    const inner = md5Bytes(key.map((b) => b ^ 0x36).concat(utf8(msg)));
    const outer = md5Bytes(key.map((b) => b ^ 0x5c).concat(inner));
    return btoa(String.fromCharCode(...outer));
  }
  // Kunci tanda tangan provider: base64 dari base64 (sama dengan moviebox.js).
  const SIGN_KEY = Array.from(atob(atob(
    'NzZpUmwwN3MweFNOOWpxbUVXQXQ3OUVCSlp1bElRSXNWNjRGWnIyTw==')),
    (c) => c.charCodeAt(0));
  // Urutan penting: apig/apii.inmoviebox.com tidak membalas header CORS,
  // jadi dari browser host yang mendukung CORS harus dicoba lebih dulu.
  const MOBILE_HOSTS = [
    'https://api.inmoviebox.com', 'https://api7.aoneroom.com',
    'https://api6.aoneroom.com', 'https://api5.aoneroom.com',
    'https://api4sg.aoneroom.com', 'https://api4.aoneroom.com',
    'https://apig.inmoviebox.com', 'https://apii.inmoviebox.com',
  ];
  const DEVICE_ID = Array.from({ length: 32 },
    () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
  const CLIENT_INFO = JSON.stringify({
    package_name: 'com.community.oneroom', version_name: '4.0.04.1112.03',
    version_code: 50020134, os: 'android', os_version: '14',
    device_id: DEVICE_ID, install_store: 'official',
    gaid: '1b2212c1-dadf-43c3-a0c8-bd6ce48ae22d', brand: 'Google',
    model: 'Pixel 8', system_language: 'id', net: 'NETWORK_WIFI',
    region: 'ID', timezone: 'Asia/Jakarta', sp_code: '',
  });
  let mobileBearer = '';
  let mobileHost = MOBILE_HOSTS[0];
  const diagName = (path) => path.split('?')[0].split('/').slice(-2).join('/');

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
  function xTrSignature(method, accept, contentType, url, body, ts) {
    const bodyHash = body == null ? '' : md5Hex(body.slice(0, 102400));
    const bodyLength = body == null ? '' : String(utf8(body).length);
    const canonical = [method.toUpperCase(), accept, contentType, bodyLength,
      String(ts), bodyHash, canonicalUrl(url)].join('\n');
    return `${ts}|2|${hmacMd5Base64(SIGN_KEY, canonical)}`;
  }

  async function mobileRequest(path, { method = 'GET', body = null, bootstrap = false, adult = false, ctx = null } = {}) {
    const accept = 'application/json';
    const contentType = body != null ? 'application/json; charset=utf-8' : 'application/json';
    let lastError = null;
    for (const h of [mobileHost, ...MOBILE_HOSTS.filter((x) => x !== mobileHost)]) {
      const url = h + path;
      const ts = Date.now();
      const headers = {
        Accept: accept,
        'Content-Type': contentType,
        'x-client-token': xClientToken(ts),
        'x-tr-signature': xTrSignature(method, accept, contentType, url, body, ts),
        'x-client-info': CLIENT_INFO,
        'x-client-status': '0',
        'x-play-mode': '2',
        // Header X-Family-Mode/X-Content-Mode sengaja tidak dikirim
        // dari browser: preflight CORS-nya ditolak (NetworkError).
        'x-client-build': '1790144723381916466.632cf3fe507b339bc757f117f85b4c4a',
        ...(!bootstrap && mobileBearer
          ? { Authorization: `Bearer ${mobileBearer}` } : {}),
      };
      let response;
      try {
        response = await fetch(url, {
          method, headers, body: body == null ? undefined : body,
          signal: fetchSignal(10000, ctx && ctx.signal),
        });
      } catch (err) {
        lastError = err.message;
        continue;
      }
      const xUser = response.headers.get('x-user');
      if (xUser) {
        try { mobileBearer = JSON.parse(xUser).token || mobileBearer; } catch { /* abaikan */ }
      }
      const root = await readJsonCapped(response).catch(() => null);
      if (response.status === 200 && root) {
        if (root.data && root.data.token) mobileBearer = String(root.data.token);
        mobileHost = h;
        const d = root.data || {};
        const n = (d.streams || d.list || []).length;
        diagPush(ctx, `${diagName(path)}@${h.split('//')[1].split('.')[0]}:${root.code}/${n}`);
        return root;
      }
      lastError = root ? `${root.code || response.status} ${root.message || ''}`
        : `HTTP ${response.status}`;
      if (/not available in current region/i.test(lastError)) break;
    }
    diagPush(ctx, `${diagName(path)}:GAGAL ${String(lastError).slice(0, 60)}`);
    throw new Error(`MovieBox mobile: ${lastError}`);
  }
  const mobileData = async (path, options) => {
    const root = await mobileRequest(path, options);
    return (root && root.data) || null;
  };

  async function mobileToken(ctx = null) {
    if (mobileBearer) {
      try {
        const payload = JSON.parse(atob(mobileBearer.split('.')[1]
          .replace(/-/g, '+').replace(/_/g, '/')));
        if (!payload.exp || payload.exp * 1000 > Date.now() + 60000) return;
      } catch { return; }
      mobileBearer = '';
    }
    await mobileRequest('/wefeed-mobile-bff/user-api/visitor-login',
      { method: 'POST', body: '{}', bootstrap: true, ctx }).catch(() => null);
    if (!mobileBearer) {
      await mobileRequest('/wefeed-mobile-bff/tab-operating?page=1&tabId=0&version=',
        { bootstrap: true, ctx }).catch(() => null);
    }
  }

  function addCaptions(list, captions) {
    for (const c of (list || []).filter(Boolean)) {
      const url = String(c.url || '');
      if (!/^https?:\/\//i.test(url)) continue;
      const lang = String(c.language || c.lanName || c.lan || 'Unknown');
      if (!captions.some((x) => x.url === url)) captions.push({ lang, url });
    }
  }

  async function mobileSources(wanted, se, ep, add, ctx) {
    await mobileToken(ctx);
    for (const dub of wanted) {
      if (ctx.signal.aborted) return;
      // File siap pakai di detail mobile (resourceDetectors).
      const det = await mobileData(
        `/wefeed-mobile-bff/subject-api/get?subjectId=${encodeURIComponent(dub.id)}&detail=1`,
        { ctx }).catch(() => null);
      for (const detector of ((det && det.resourceDetectors) || []).filter(Boolean)) {
        for (const res of (detector.resolutionList || []).filter(Boolean)) {
          if (ep > 0 && res.episode && res.episode !== ep) continue;
          if (se > 0 && res.se && res.se !== se) continue;
          add(res.resourceLink || res.url,
            res.resolution || detector.resolution || 0, dub.label, res.codecName || '');
        }
        if (detector.downloadUrl) add(detector.downloadUrl, 0, dub.label, '');
      }
      const res = await mobileData(
        `/wefeed-mobile-bff/subject-api/resource/v2?subjectId=${encodeURIComponent(dub.id)}&se=${se}&ep=${ep}`,
        { ctx }).catch(() => null);
      const list = ((res && res.list) || []).filter(Boolean);
      const codes = [se * 10000 + ep, se * 100 + ep, ep];
      const chosen = list.filter((item) => codes.includes(item.episode || 0));
      for (const item of chosen.length ? chosen : (se === 0 && ep === 0 ? list : [])) {
        add(item.resourceLink || item.url, item.resolution || 0, dub.label, '');
        addCaptions(item.extCaptions, ctx.captions);
      }
      const collect = async (s, e, extra = '') => {
        const play = await mobileData(
          `/wefeed-mobile-bff/subject-api/play-info/v2?subjectId=${encodeURIComponent(dub.id)}&se=${s}&ep=${e}${extra}`,
          { ctx }).catch(() => null);
        let found = 0;
        let h264 = 0;
        for (const stream of ((play && play.streams) || []).filter(Boolean)) {
          addCaptions(stream.extCaptions, ctx.captions);
          if (!ctx.captions.length && stream.id) {
            // Subtitle per stream, sama seperti provider Android.
            for (const path of [
              `/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=${encodeURIComponent(dub.id)}&streamId=${encodeURIComponent(stream.id)}`,
              `/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=${encodeURIComponent(dub.id)}&resourceId=${encodeURIComponent(stream.id)}`,
              `/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=${encodeURIComponent(dub.id)}&resourceId=${encodeURIComponent(stream.id)}&episode=${e}`,
            ]) {
              const cap = await mobileData(path, { ctx }).catch(() => null);
              addCaptions(cap && cap.extCaptions, ctx.captions);
              if (ctx.captions.length) break;
            }
          }
          const qualities = String(stream.resolutions || '').split(',')
            .map((q) => parseInt(q, 10)).filter((q) => q > 0);
          for (const quality of qualities.length ? qualities : [0]) {
            if (add(stream.url, quality, dub.label, stream.codecName || '',
              stream.signCookie ? { signCookie: stream.signCookie } : null)) {
              found++;
              if (/h264|avc/i.test(stream.codecName || '')) h264++;
            }
          }
        }
        return { found, h264 };
      };
      let got = await collect(se, ep);
      if (!got.found && ep > 0) got = await collect(0, 0);
      // Browser HP umumnya tidak bisa hevc: minta varian h264 saja.
      if (!got.h264) {
        await collect(se, ep,
          '&supportCodecs%5Bh264%5D=1&supportCodecs%5Bhevc%5D=0');
      }
    }
  }

  let sourcesSeq = 0;
  let sourcesAbort = null;
  function sources(id, detailPath, se = 0, ep = 0, adult = false) {
    // Permintaan baru membatalkan run basi dan langsung jalan, tidak
    // mengantre di belakang run lama. Diag/caption per-run (ctx) jadi
    // run basi yang masih menyelesaikan diri tidak menimpa yang baru.
    const seq = ++sourcesSeq;
    if (sourcesAbort) sourcesAbort.abort();
    sourcesAbort = new AbortController();
    const ctx = { seq, signal: sourcesAbort.signal, diag: [], captions: [] };
    const inner = sourcesInner(id, detailPath, se, ep, ctx, adult);
    let timer = null;
    return Promise.race([
      inner,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          // Timeout membatalkan run aslinya, bukan cuma promise-nya:
          // run basi tidak menulis lastCaptions/diag/log sesudahnya.
          if (seq === sourcesSeq && sourcesAbort) sourcesAbort.abort();
          if (ctx.outRef && ctx.outRef.length) {
            window.MovieBoxClient.lastCaptions = ctx.captions.slice();
            resolve(ctx.outRef);
          } else reject(new Error('sumber timeout'));
        }, 45000);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  async function sourcesInner(id, detailPath, se = 0, ep = 0, ctx, adult = false) {
    const isCurrent = () => ctx.seq === sourcesSeq && !ctx.signal.aborted;
    const subject = await detail(detailPath, ctx).catch(() => ({}));
    // Slug hanya dipercaya bila detail membuktikan slug milik id
    // ini/dub-nya; detail gagal/id kosong = slug tak terverifikasi,
    // dub dan slug-nya tidak dipakai (jalur id saja).
    const subjectId = String((subject && subject.subjectId) || '');
    const rawDubs = (subject.dubs || []).filter(Boolean).map((d) => ({
      id: String(d.subjectId || ''),
      label: String(d.lanName || ''),
      detailPath: String(d.detailPath || ''),
    })).filter((d) => d.id);
    const slugVerified = Boolean(subjectId &&
      (subjectId === String(id) ||
        rawDubs.some((d) => d.id === String(id))));
    if (subjectId && !slugVerified) return [];
    const dubs = slugVerified ? rawDubs : [];
    const wanted = [];
    const pick = (pattern) => {
      const dub = dubs.find((d) => pattern.test(d.label));
      if (dub && !wanted.some((w) => w.id === dub.id)) wanted.push(dub);
    };
    pick(/indonesian dub/i);
    pick(/original/i);
    pick(/indonesian sub/i);
    if (!wanted.length) {
      wanted.push({ id: String(id), label: 'Original Audio',
        detailPath: slugVerified ? detailPath : '' });
    }

    const out = [];
    ctx.outRef = out;
    const seen = new Set();
    const add = (url, quality, label, codec, headers) => {
      if (!playable(url)) return false;
      const key = `${url}|${quality}|${label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      out.push({ url, quality, label, codec: codec || '', origin: 'browser',
        headers: headers || null });
      return true;
    };
    // 1. API web H5 dari browser pengguna dulu: web asli memberi
    // film penuh dari IP pengguna, sedangkan jalur server/mobile
    // bisa kena pratinjau terbatas 15 menit untuk judul terkunci.
    if (isCurrent()) window.MovieBoxClient.lastCaptions = [];
    for (const dub of wanted) {
      if (!isCurrent()) return out;
      const slug = dub.detailPath || (slugVerified ? detailPath : '');
      if (!slug) continue;
      const streams = await playStreams(dub.id, slug, se, ep, ctx)
        .catch(() => []);
      for (const stream of streams.filter(Boolean)) {
        const qualities = String(stream.resolutions || '').split(',')
          .map((q) => parseInt(q, 10)).filter((q) => q > 0);
        for (const quality of qualities.length ? qualities : [0]) {
          add(stream.url, quality, dub.label, stream.codecName || '');
        }
      }
      if (out.length) break;
    }
    ctx.diag.push(`web:${out.length}`);
    if (!isCurrent()) return out;
    // 2. Server (MovieBoxWeb + proksi) bila browser kosong.
    if (!out.length) {
      try {
        const data = await fetch(
          `/api/provider/moviebox/sources?id=${encodeURIComponent(id)}` +
          `&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}` +
          // adult=1 hanya untuk judul yang memang dewasa, bukan
          // sekadar Mode 18+ nyala (film normal ikut tertandai).
          `${adult ? '&adult=1' : ''}`
          , { signal: fetchSignal(30000, ctx.signal),
              headers: { 'x-room-token': roomToken } })
          .then((r) => readJsonCapped(r)) || {};
        for (const s of data.sources || []) {
          out.push({ ...s, origin: 'server',
            ext: s.ext || s.kind ||
              String(s.url || '').toLowerCase().split('?')[0].split('.').pop() });
        }
        for (const c of data.captions || []) {
          if (c && c.url) ctx.captions.push({ lang: c.lang || '', url: c.url });
        }
      } catch { /* lanjut H5 */ }
      ctx.diag.push(`server:${out.length}`);
      if (!isCurrent()) return out;
    }
    // 3. API mobile langsung dari browser pengguna (cadangan).
    if (!out.length) {
      await mobileSources(wanted, se, ep, add, ctx).catch(() => null);
      if (!isCurrent()) return out;
      ctx.diag.push(`token:${mobileBearer ? 'ya' : 'tidak'} mobile:${out.length}`);
    }
    if (!isCurrent()) return out;
    ctx.diag.push(`akhir:${out.length} sub:${ctx.captions.length}`);
    window.MovieBoxClient.lastCaptions = ctx.captions.slice();
    ctx.diag.push(out.slice(0, 6).map((x) =>
      `${String(x.url).toLowerCase().split('?')[0].split('.').pop()}/${x.codec || '?'}/${x.quality}`).join(','));
    window.MovieBoxClient.lastDiag = ctx.diag.join(' · ').slice(0, 400);
    // Laporkan sumber browser ke server supaya ikut tercatat di log.
    fetch('/api/movie/sources-log', {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        'x-room-token': roomToken },
      body: JSON.stringify({ sources: out.map((x) => ({
        label: x.label, codec: x.codec, quality: x.quality, via: x.origin || 'browser',
        ext: String(x.url || '').toLowerCase().split('?')[0].split('.').pop(),
      })), diag: window.MovieBoxClient.lastDiag }),
    }).catch(() => {});
    const rank = (s) => (/indonesian dub/i.test(s.label) ? 0 : /original/i.test(s.label) ? 1 : 2);
    // Browser HP umumnya hanya bisa MP4/HLS h264: format dan codec yang
    // didukung didahulukan, mkv/mpd/h265 ditaruh paling belakang.
    const formatRank = (s) => {
      const u = String(s.url || '').toLowerCase().split('?')[0];
      if (u.endsWith('.mp4')) return 0;
      if (u.endsWith('.m3u8')) return 1;
      if (u.endsWith('.mkv')) return 3;
      if (u.endsWith('.mpd')) return 4;
      return 2;
    };
    const codecRank = (s) => (/h264|avc/i.test(s.codec || '') ? 0
      : /h265|hevc/i.test(s.codec || '') ? 2 : 1);
    out.sort((a, b) => formatRank(a) - formatRank(b) ||
      codecRank(a) - codecRank(b) || rank(a) - rank(b) ||
      b.quality - a.quality);
    return out;
  }

  function deepSubjects(node, out = [], depth = 0) {
    if (!node || depth > 8 || out.length >= 500) return out;
    if (Array.isArray(node)) { node.forEach((x) => deepSubjects(x, out, depth + 1)); return out; }
    if (typeof node !== 'object') return out;
    if (node.subjectId && (node.title || node.name)) out.push(node);
    Object.values(node).forEach((x) => deepSubjects(x, out, depth + 1));
    return out;
  }
  const slugOf = (url) => {
    const m = String(url || '').match(/\/detail\/([^/?#]+)/);
    return m ? m[1] : '';
  };
  function adultItems(raw) {
    const seen = new Set(); const out = [];
    for (const item of raw || []) {
      if (!item || !item.subjectId || seen.has(String(item.subjectId))) continue;
      const title = String(typeof item.title === 'string' ? item.title
        : typeof item.name === 'string' ? item.name : '').trim();
      if (!title) continue;
      seen.add(String(item.subjectId));
      out.push({
        id: String(item.subjectId), title,
        type: [2, 7].includes(item.subjectType) ? 'series' : 'movie',
        poster: item.cover && /^https?:/.test(item.cover.url || '') ? item.cover.url : '',
        year: String(item.releaseDate || '').slice(0, 4),
        genre: String(item.genre || ''), country: String(item.countryName || ''),
        rating: String(item.imdbRatingValue || ''),
        detailPath: String(item.detailPath || slugOf(item.detailUrl) || item.subjectId),
        adult: true, provider: 'moviebox',
      });
    }
    return out;
  }
  async function adultSearch(query, page) {
    // Endpoint search mobile menolak CORS browser (NetworkError);
    // pencarian H5 yang sama dengan katalog normal tetap jalan.
    await ensureToken();
    const data = await request('/wefeed-h5api-bff/subject/search', '',
      { keyword: query, page, perPage: 50 });
    return adultItems(deepSubjects(data));
  }
  async function adultCatalog(page) {
    await mobileToken();
    const raw = [];
    const tab = await mobileData(
      `/wefeed-mobile-bff/tab-operating?page=1&pageSize=24&tabId=9`,
      { adult: true }).catch(() => null);
    if (tab) {
      raw.push(...deepSubjects(tab));
      const codes = []; const seenCode = new Set();
      const walk = (node, depth = 0) => {
        if (!node || depth > 8 || codes.length >= 6) return;
        if (Array.isArray(node)) { node.forEach((x) => walk(x, depth + 1)); return; }
        if (typeof node !== 'object') return;
        const code = node.tabCode || node.opCode;
        if (typeof code === 'string' && code && !seenCode.has(code)) {
          seenCode.add(code); codes.push(code);
        }
        Object.values(node).forEach((x) => walk(x, depth + 1));
      };
      walk(tab);
      const lists = await Promise.all(codes.map((tabCode) =>
        mobileData('/wefeed-mobile-bff/operating-module/item-list', {
          method: 'POST', adult: true,
          body: JSON.stringify({ tabId: 9, tabCode, page, perPage: 50 }),
        }).then((d) => deepSubjects(d)).catch(() => [])));
      for (const list of lists) raw.push(...list);
    }
    const items = adultItems(raw);
    if (page === 1 || !items.length) {
      const extra = await Promise.all(
        ['hentai', 'vivamax', 'ullu', 'erotic'].map((q) =>
          adultSearch(q, page).catch(() => [])));
      const seen = new Set(items.map((x) => x.id));
      for (const list of extra) for (const item of list) {
        if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
      }
    }
    if (!items.length) {
      throw new Error('katalog 18+ kosong dari browser juga');
    }
    return items;
  }

  function cancelSources() {
    sourcesSeq++;
    if (sourcesAbort) sourcesAbort.abort();
    window.MovieBoxClient.lastCaptions = [];
  }
  const provider = { id: 'moviebox', name: 'MovieBox', sources,
    cancelSources, adultCatalog, adultSearch,
    setRoomToken: (token) => { roomToken = String(token || ''); },
    _test: { md5Hex, xClientToken, xTrSignature } };
  if (window.Providers) {
    window.Providers.register(provider);
    // MovieBox Web memakai resolver sumber yang sama.
    window.Providers.register({ ...provider, id: 'moviebox-web',
      name: 'MovieBox Web' });
  }
  return provider;
})();

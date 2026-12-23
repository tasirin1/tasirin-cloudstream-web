'use strict';

// Sumber putar diambil langsung dari browser pengguna ke API web MovieBox:
// URL bertanda tangan CDN terikat IP peminta, jadi server (IP datacenter)
// ditolak CDN (426), sedangkan browser pengguna diterima.
window.MovieBoxClient = (() => {
  const HOSTS = ['https://movie-box.co', 'https://h5-api.aoneroom.com'];
  let bearer = '';
  let host = HOSTS[0];

  async function clientToken() {
    const data = await fetch('/api/movie/client-token', { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
    return data.token;
  }

  async function request(path, forceHost = '') {
    let lastError = null;
    for (const h of forceHost ? [forceHost] : [host, ...HOSTS.filter((x) => x !== host)]) {
      const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Request-Lang': 'id',
        'X-Client-Info': JSON.stringify({ timezone: 'Asia/Jakarta' }),
        'X-No-High-Risk-Restrict': '0',
        ...(bearer
          ? { Authorization: `Bearer ${bearer}` }
          : { 'X-Client-Token': await clientToken() }),
      };
      let response;
      try {
        response = await fetch(h + path, { headers, signal: AbortSignal.timeout(12000) });
      } catch (err) {
        lastError = err.message;
        continue;
      }
      const xUser = response.headers.get('x-user');
      if (xUser) {
        try { bearer = JSON.parse(xUser).token || bearer; } catch { /* abaikan */ }
      }
      const root = await response.json().catch(() => null);
      if (root && root.code === 0) {
        host = h;
        return root.data;
      }
      lastError = root ? `${root.code} ${root.message || ''}` : `HTTP ${response.status}`;
      if (/invalid token/i.test(lastError)) bearer = '';
    }
    throw new Error(`MovieBox: ${lastError}`);
  }

  async function ensureToken() {
    if (!bearer) {
      await request('/wefeed-h5api-bff/subject/trending?page=1&perPage=1').catch(() => null);
    }
  }

  async function detail(detailPath) {
    await ensureToken();
    const data = await request(
      `/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`);
    return (data && data.subject) || {};
  }

  async function playStreams(id, detailPath, se, ep) {
    await detail(detailPath).catch(() => null);
    const q =
      `subjectId=${encodeURIComponent(id)}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(detailPath)}` +
      '&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
    for (const [signType, h] of [[0, HOSTS[0]], [1, HOSTS[0]], [0, HOSTS[1]], [1, HOSTS[1]]]) {
      const data = await request(
        `/wefeed-h5api-bff/subject/play?${q}&streamSignType=${signType}`, h).catch(() => null);
      const streams = (data && data.streams) || [];
      if (streams.length) return streams;
    }
    return [];
  }

  function playable(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    const u = url.toLowerCase();
    return !u.includes('placeholder') && !u.includes('anti_piracy') &&
      !u.includes('antipiracy') && !u.includes('/ad/') &&
      !u.includes('macdn.aoneroom.com/other/');
  }

  async function sources(id, detailPath, se = 0, ep = 0) {
    const subject = await detail(detailPath).catch(() => ({}));
    const dubs = (subject.dubs || []).filter(Boolean).map((d) => ({
      id: String(d.subjectId || ''),
      label: String(d.lanName || ''),
      detailPath: String(d.detailPath || ''),
    })).filter((d) => d.id);
    const wanted = [];
    const pick = (pattern) => {
      const dub = dubs.find((d) => pattern.test(d.label));
      if (dub && !wanted.some((w) => w.id === dub.id)) wanted.push(dub);
    };
    pick(/indonesian dub/i);
    pick(/original/i);
    pick(/indonesian sub/i);
    if (!wanted.length) wanted.push({ id: String(id), label: 'Original Audio', detailPath });

    const out = [];
    const seen = new Set();
    // Server dulu (MovieBoxWeb + header signCookie lewat proksi);
    // browser lama hanya cadangan bila server kosong.
    try {
      const data = await fetch(
        `/api/movie/sources?id=${encodeURIComponent(id)}` +
        `&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}`
        , { signal: AbortSignal.timeout(30000) }).then((r) => r.json());
      for (const s of data.sources || []) out.push({ ...s, origin: 'server' });
    } catch { /* lanjut browser */ }
    if (out.length) {
      const rank0 = (s) => (/indonesian dub/i.test(s.label) ? 0 : /original/i.test(s.label) ? 1 : 2);
      const h2640 = (s) => (/h264|avc/i.test(s.codec) ? 0 : 1);
      out.sort((a, b) => h2640(a) - h2640(b) || rank0(a) - rank0(b) || b.quality - a.quality);
      return out;
    }
    for (const dub of wanted) {
      const streams = await playStreams(dub.id, dub.detailPath || detailPath, se, ep);
      for (const stream of streams.filter(Boolean)) {
        if (!playable(stream.url)) continue;
        const qualities = String(stream.resolutions || '').split(',')
          .map((q) => parseInt(q, 10)).filter((q) => q > 0);
        for (const quality of qualities.length ? qualities : [0]) {
          const key = `${stream.url}|${quality}|${dub.label}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ url: stream.url, quality, label: dub.label, codec: stream.codecName || '' });
        }
      }
    }
    if (!out.length) {
      // Cadangan: sumber dari server, diputar langsung oleh browser.
      try {
        const data = await fetch(
          `/api/movie/sources?id=${encodeURIComponent(id)}` +
          `&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}`
          , { signal: AbortSignal.timeout(20000) }).then((r) => r.json());
        for (const s of data.sources || []) out.push({ ...s, origin: 'server' });
      } catch { /* tetap kosong */ }
    }
    // Laporkan sumber browser ke server supaya ikut tercatat di log.
    fetch('/api/movie/sources-log', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: out.map((x) => ({
        label: x.label, codec: x.codec, quality: x.quality, via: x.origin || 'browser',
      })) }),
    }).catch(() => {});
    const rank = (s) => (/indonesian dub/i.test(s.label) ? 0 : /original/i.test(s.label) ? 1 : 2);
    const h264 = (s) => (/h264|avc/i.test(s.codec) ? 0 : 1);
    // Browser yang tak bisa h265: sumber h264 didahulukan dari label apa pun.
    out.sort((a, b) => h264(a) - h264(b) ||
      rank(a) - rank(b) || h264(a) - h264(b) || b.quality - a.quality);
    return out;
  }

  return { sources };
})();

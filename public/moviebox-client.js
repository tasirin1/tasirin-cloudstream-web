'use strict';

// Sumber putar dari server (Winbu): scrape + extractor di server,
// video lewat proksi server agar header Referer ikut terkirim.
window.MovieBoxClient = (() => {
  async function sources(id, detailPath, se = 0, ep = 0) {
    const data = await fetch(
      `/api/movie/sources?id=${encodeURIComponent(id)}` +
      `&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}`,
      { signal: AbortSignal.timeout(60000) }).then((r) => r.json());
    return (data.sources || []).map((s) => ({ ...s, origin: 'server' }));
  }
  return { sources };
})();

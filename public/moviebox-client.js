'use strict';

// Sumber putar dari server (Winbu): scrape + extractor di server.
// Pixeldrain/Filedon diputar langsung dari perangkat penonton
// (directUrl), Blogger/lainnya lewat proksi server (url).
// fresh=true: resolve ulang per penonton, URL Filedon bertanda
// tangan 1 jam tidak dibagi dari cache bersama.
window.MovieBoxClient = (() => {
  async function sources(id, detailPath, se = 0, ep = 0, fresh = false) {
    const data = await fetch(
      `/api/movie/sources?id=${encodeURIComponent(id)}` +
      `&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}` +
      (fresh ? '&fresh=1' : ''),
      { signal: AbortSignal.timeout(60000) }).then((r) => r.json());
    return (data.sources || []).map((s) => ({ ...s, origin: 'server' }));
  }
  return { sources };
})();

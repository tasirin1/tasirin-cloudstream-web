'use strict';

// Provider custom lewat env Koyeb: CUSTOM_PROVIDER_URL menunjuk API JSON
// sederhana (format di README), CUSTOM_PROVIDER_NAME nama tampilannya.
// Kosong = tidak terdaftar. Ini cara menambah sumber tanpa ubah kode.
const base = String(process.env.CUSTOM_PROVIDER_URL || '').replace(/\/+$/, '');

async function getJson(path) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`provider custom HTTP ${res.status}`);
  return res.json();
}

module.exports = !/^https?:\/\//i.test(base) ? null : {
  id: 'custom',
  name: String(process.env.CUSTOM_PROVIDER_NAME || 'Custom').slice(0, 40),
  lang: 'id',
  types: ['Movie', 'TvSeries'],
  sections: async () => (await getJson('/sections')).sections || [],
  home: async (section, page) =>
    (await getJson(`/home?section=${encodeURIComponent(section)}&page=${page}`)).items || [],
  search: async (query, page) =>
    (await getJson(`/search?q=${encodeURIComponent(query)}&page=${page}`)).items || [],
  detail: (detailPath) =>
    getJson(`/detail?detailPath=${encodeURIComponent(detailPath)}`),
  loadLinks: async (id, detailPath, se, ep) => {
    const data = await getJson(
      `/sources?id=${encodeURIComponent(id)}&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}`);
    return { sources: data.sources || [], captions: data.captions || [] };
  },
};

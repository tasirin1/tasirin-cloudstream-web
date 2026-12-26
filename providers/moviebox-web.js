'use strict';

// Provider MovieBox Web (moviebox01.com): katalog web H5 MovieBox yang
// sama dengan provider MovieBox, ditampilkan sebagai sumber tersendiri
// atas permintaan pemilik. Sumber putar tetap di-resolve browser lewat
// API mobile bertanda tangan (IP server ditolak wilayah), sama seperti
// provider MovieBox.
const moviebox = require('../moviebox');

module.exports = {
  id: 'moviebox-web',
  name: 'MovieBox Web',
  lang: 'id',
  types: ['Movie', 'TvSeries'],
  sections: () => moviebox.SECTIONS.map(([key, name]) => ({ key, name })),
  home: (section, page) => moviebox.home(section, page),
  search: (query, page, adult) => moviebox.search(query, page, adult),
  detail: (detailPath, adult) => moviebox.detail(detailPath, adult),
  loadLinks: (id, detailPath, se, ep, adult) =>
    moviebox.sources(id, detailPath, se, ep, adult),
  clientToken: () => moviebox.clientToken(),
};

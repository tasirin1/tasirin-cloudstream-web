'use strict';

// Provider MovieBox: antarmuka yang sama untuk semua sumber, meniru
// MainAPI CloudStream (home/search/detail/loadLinks). Sumber baru
// cukup membuat berkas seperti ini lalu mendaftar di providers/index.js.
const moviebox = require('../moviebox');

module.exports = {
  id: 'moviebox',
  name: 'MovieBox',
  lang: 'id',
  types: ['Movie', 'TvSeries'],
  sections: () => moviebox.SECTIONS.map(([key, name]) => ({ key, name })),
  home: (section, page) => moviebox.home(section, page),
  search: (query, page, adult) => moviebox.search(query, page, adult),
  detail: (detailPath, adult) => moviebox.detail(detailPath, adult),
  // loadLinks ala CloudStream: daftar sumber putar + header-nya.
  loadLinks: (id, detailPath, se, ep, adult) =>
    moviebox.sources(id, detailPath, se, ep, adult),
  clientToken: () => moviebox.clientToken(),
};

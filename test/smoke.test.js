'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createAppServer, parseRepos, fetchCatalog, sourceKind, directEligible, posterProviderOf } = require('../server');

test('parseRepos: env kosong pakai bawaan, env terisi dipisah koma/baris', () => {
  assert.equal(parseRepos('').length, 1);
  assert.deepEqual(
    parseRepos('https://a.example/repo.json, https://b.example/repo.json\nbukan-url'),
    ['https://a.example/repo.json', 'https://b.example/repo.json']
  );
});

test('fetchCatalog: repo.json -> pluginLists -> plugins', async () => {
  const pages = {
    'https://x.example/repo.json': {
      name: 'Repo X',
      description: 'uji',
      pluginLists: ['https://x.example/plugins.json'],
    },
    'https://x.example/plugins.json': [
      { name: 'MovieBox', version: 73, language: 'id', tvTypes: ['Movie'], iconUrl: 'https://x.example/i.png' },
      { internalName: 'TanpaNama' },
      { bogus: true },
    ],
  };
  const fetchFn = async (url) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: new Response(JSON.stringify(pages[url])).body,
  });
  const catalog = await fetchCatalog(['https://x.example/repo.json'], fetchFn);
  assert.equal(catalog.repos[0].name, 'Repo X');
  assert.equal(catalog.plugins.length, 2);
  assert.equal(catalog.plugins[0].name, 'MovieBox');
  assert.equal(catalog.plugins[0].version, '73');
});

function waitFor(ws, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout menunggu ${type}`)), 5000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) {
        clearTimeout(timer);
        resolve(msg);
      }
    });
  });
}

test('room: dua anggota sync chat + video', async (t) => {
  process.env.PROXY_ALLOWED_HOSTS = '93.184.216.34';
  t.after(() => { delete process.env.PROXY_ALLOWED_HOSTS; });
  const { server, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.close(); });
  const port = server.address().port;

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);

  const a = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => { a.close(); b.close(); });
  await Promise.all([
    new Promise((r) => a.once('open', r)),
    new Promise((r) => b.once('open', r)),
  ]);

  const aJoined = waitFor(a, 'joined');
  a.send(JSON.stringify({ type: 'join', name: 'Tasirin', room: 'nonton1' }));
  assert.equal((await aJoined).room, 'NONTON1');

  const bJoined = waitFor(b, 'joined');
  b.send(JSON.stringify({ type: 'join', name: 'Alive', room: 'NONTON1' }));
  assert.deepEqual((await bJoined).members.sort(), ['Alive', 'Tasirin']);

  const chatSeen = waitFor(b, 'chat');
  a.send(JSON.stringify({ type: 'chat', text: 'halo sayang' }));
  const chat = await chatSeen;
  // Pesan pertama yang sampai bisa system "Alive bergabung"; tunggu pesan chat aslinya.
  const realChat = chat.message.system ? await waitFor(b, 'chat') : chat;
  assert.equal(realChat.message.text, 'halo sayang');

  const aJoinedFull = await aJoined;
  const registered = await fetch(`http://127.0.0.1:${port}/api/movie/register-source`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      'x-room-token': aJoinedFull.roomToken },
    body: JSON.stringify({ url: 'https://93.184.216.34/video.mp4' }),
  }).then((r) => r.json());
  assert.match(registered.url, /^\/api\/stream\//);
  const syncSeen = waitFor(b, 'sync');
  a.send(JSON.stringify({ type: 'sync', action: 'url', url: registered.url, title: 'Film' }));
  const sync = await syncSeen;
  assert.equal(sync.state.url, registered.url);
  assert.equal(sync.state.playing, true);
  assert.equal(sync.state.by, 'Tasirin');

  // Wasit: penonton (bukan host) tidak bisa menggerakkan anchor.
  let bSyncSeen = false;
  b.once('message', (raw) => {
    if (JSON.parse(raw.toString()).type === 'sync') bSyncSeen = true;
  });
  b.send(JSON.stringify({ type: 'sync', action: 'pause', position: 42 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(bSyncSeen, false, 'anchor non-host disiarkan');

  // Host pause + heartbeat anchor sampai ke penonton, ada serverTime.
  const pauseSeen = waitFor(b, 'sync');
  a.send(JSON.stringify({ type: 'sync', action: 'pause', position: 42 }));
  const pause = await pauseSeen;
  assert.equal(pause.state.playing, false);
  assert.equal(pause.state.position, 42);
  assert.ok(Number.isFinite(pause.state.serverTime), 'serverTime hilang');

  await new Promise((r) => setTimeout(r, 2100));
  const anchorSeen = waitFor(b, 'sync');
  a.send(JSON.stringify({ type: 'sync', action: 'anchor', position: 50, playing: true }));
  const anchor = await anchorSeen;
  assert.equal(anchor.action, 'anchor');
  assert.equal(anchor.state.playing, true);
  assert.ok(anchor.state.position >= 50);

  // Ping/pong buat offset jam.
  const pongSeen = waitFor(b, 'pong');
  b.send(JSON.stringify({ type: 'ping', t0: 12345 }));
  const pong = await pongSeen;
  assert.equal(pong.t0, 12345);
  assert.ok(Number.isFinite(pong.serverTime));
});

test('semua proksi: directEligible tidak lagi membuka jalur langsung', () => {
  assert.equal(sourceKind({ label: 'Pixeldrain [DL]', url: 'https://pixeldrain.com/api/file/x?download' }), 'pixeldrain');
  assert.equal(directEligible({ label: 'Pixeldrain [DL]', url: 'https://pixeldrain.com/api/file/x?download' }), true);
  assert.equal(directEligible({ label: 'Filedon [Filedon]', url: 'https://abc.r2.cloudflarestorage.com/f.mp4?X-Amz-Expires=3600' }), true);
  assert.equal(sourceKind({ label: 'Blogger [Blogger]', url: 'https://rr1.googlevideo.com/videoplayback?ip=1.2.3.4' }), 'blogger');
  assert.equal(directEligible({ label: 'Blogger [Blogger]', url: 'https://rr1.googlevideo.com/videoplayback' }), false);
  assert.equal(directEligible({ label: 'Gofile [DL]', url: 'https://store1.gofile.io/f.mp4' }), false);
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.ok(app.includes('playbackRate = drift > 0 ? 1.05 : 0.95'), 'koreksi rate halus hilang');
  assert.ok(app.includes("sendSync('anchor')"), 'heartbeat anchor hilang');
  assert.ok(!app.includes("mode === 'langsung'"), 'mode langsung masih ada');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.ok(server.includes('dedupe in-flight'), 'resolve segar server hilang');
});

test('moviebox-client: tanda tangan mobile sama dengan server', () => {
  const fs = require('fs');
  const vm = require('vm');
  const sandbox = { window: {}, TextEncoder, URL, atob, btoa, fetch, AbortSignal, console };
  vm.runInNewContext(fs.readFileSync('public/moviebox-client.js', 'utf8'), sandbox);
  const client = sandbox.window.MovieBoxClient._test;
  const mb = require('../moviebox');
  assert.equal(client.md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  const url = 'https://apig.inmoviebox.com/wefeed-mobile-bff/subject-api/play-info/v2?subjectId=123&se=1&ep=1';
  assert.equal(
    client.xTrSignature('GET', 'application/json', 'application/json', url, null, 1700000000000),
    mb._test.xTrSignature('GET', 'application/json', 'application/json', url, null, 1700000000000));
  assert.equal(client.xClientToken(1700000000000), mb._test.xClientToken(1700000000000));
  const src = fs.readFileSync('public/moviebox-client.js', 'utf8');
  assert.ok(src.includes('visitor-login'), 'visitor-login hilang');
  assert.ok(src.includes('play-info/v2'), 'play-info/v2 hilang');
  assert.ok(src.includes('resource/v2'), 'resource/v2 hilang');
});

test('moviebox: client token dan pemetaan item', () => {
  const mb = require('../moviebox');
  assert.match(mb._test.clientToken(), /^\d+,\w{32}$/);
  const item = mb._test.toItem({
    subjectId: '123', subjectType: 2, title: 'One Piece',
    cover: { url: 'https://x.example/p.jpg' }, releaseDate: '2023-08-31',
    detailPath: 'one-piece-abc',
  });
  assert.equal(item.type, 'series');
  assert.equal(item.detailPath, 'one-piece-abc'); // kunci detail mobile = subjectId
  assert.equal(mb._test.canonicalUrl('https://api6.aoneroom.com/x?b=2&a=1'), '/x?a=1&b=2');
  assert.match(mb._test.xClientToken(1700000000000), /^1700000000000,\w{32}$/);
  assert.match(mb._test.xTrSignature('GET','application/json','application/json','https://api6.aoneroom.com/x?a=1',null,1700000000000), /^1700000000000\|2\|[A-Za-z0-9+/=]+$/);
  assert.equal(mb._test.toItem({ subjectId: '1', title: 'Film India', countryName: 'India' }), null);
  assert.equal(mb.SECTIONS.length, 30);
});

test('id yang dirujuk app.js ada di index.html', () => {
  const fs = require('fs');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const js = fs.readFileSync('public/app.js', 'utf8');
  const ids = [...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]);
  for (const id of new Set(ids)) {
    assert.ok(html.includes(`id="${id}"`), `id hilang: ${id}`);
  }
  new Function(js.replace(/'use strict';/, ''));
  new Function(fs.readFileSync('public/moviebox-client.js', 'utf8'));
});


test('selector CSS kritis dan versi konsisten', () => {
  const fs = require('fs');
  const css = fs.readFileSync('public/style.css', 'utf8');
  for (const sel of ['.danmaku-msg', '.player-wrap:fullscreen', 'body.playing .chat-panel']) {
    assert.ok(css.includes(sel), `selector hilang: ${sel}`);
  }
  const version = require('../package.json').version;
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(!html.includes(`>v${version}<`), 'label versi tampil');
  assert.ok(html.includes(`v=${version}`), 'query versi tak sama');
});


test('fetchCatalog menolak redirect ke host privat', async () => {
  const fetchFn = async () => ({
    ok: false, status: 302,
    headers: { get: (h) => (h === 'location' ? 'http://127.0.0.1/admin' : null) },
  });
  const catalog = await fetchCatalog(['https://x.example/repo.json'], fetchFn);
  assert.equal(catalog.plugins.length, 0);
  assert.match(catalog.errors[0].error, /host tidak diizinkan/);
});

test('sumber manual dan cooldown 429 terkunci', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.ok(!app.includes('attempt(index + 1)'), 'fallback otomatis kembali');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.ok(server.includes('cdnCooldownUntil'), 'cooldown hilang');
});

test('registry provider: MovieBox terdaftar dengan antarmuka CloudStream', () => {
  const providers = require('../providers');
  assert.deepEqual(providers.list().map((p) => p.id),
    ['moviebox', 'moviebox-web', 'xvideos', 'xnxx', 'pornhub', 'redtube', 'youporn',
      'tube8', 'porntrex', 'sexvid', 'eporner']);
  const provider = providers.get('moviebox');
  for (const fn of ['sections', 'home', 'search', 'detail', 'loadLinks']) {
    assert.equal(typeof provider[fn], 'function', fn);
  }
  assert.ok(provider.sections().length > 0);
  assert.equal(providers.get('tidak-ada'), null);
  assert.throws(() => providers.register({ id: 'x', name: 'X' }), /tidak punya/);
});

test('keamanan: label direct tidak dipercaya, XFF entri terakhir, lookup privat ditolak', async () => {
  const { isPrivateHost, guardedLookup, clientIpFromXff } = require('../server');
  assert.equal(directEligible({ label: 'Pixeldrain', url: 'https://jahat.example/f.mp4' }), false);
  assert.equal(directEligible({ label: 'Apa saja', url: 'https://pixeldrain.com/api/file/x' }), true);
  assert.equal(isPrivateHost('[::1]'), true);
  assert.equal(isPrivateHost('64:ff9b::a9fe:a9fe'), true);
  assert.equal(clientIpFromXff('1.2.3.4, 5.6.7.8', '9.9.9.9'), '5.6.7.8');
  assert.equal(clientIpFromXff('', '9.9.9.9'), '9.9.9.9');
  await assert.rejects(
    new Promise((resolve, reject) => guardedLookup('localhost', {}, (err) => err ? reject(err) : resolve())),
    /tidak diizinkan/);
});

test('keamanan: sources wajib token, token dicabut saat keluar, URL LAN ditolak', async (t) => {
  const { server, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.close(); });
  const port = server.address().port;
  const noToken = await fetch(`http://127.0.0.1:${port}/api/movie/sources?id=1&detailPath=x`);
  assert.equal(noToken.status, 401);
  const providersRes = await fetch(`http://127.0.0.1:${port}/api/providers`);
  assert.equal(providersRes.status, 401);

  const a = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => { a.close(); b.close(); });
  await Promise.all([
    new Promise((r) => a.once('open', r)),
    new Promise((r) => b.once('open', r)),
  ]);
  const aJoinedP = waitFor(a, 'joined');
  a.send(JSON.stringify({ type: 'join', name: 'Host', room: 'AMAN1' }));
  const aJoined = await aJoinedP;
  assert.ok(aJoined.roomToken);
  const bJoinedP = waitFor(b, 'joined');
  b.send(JSON.stringify({ type: 'join', name: 'Tamu', room: 'AMAN1' }));
  await bJoinedP;
  // URL LAN dari host tidak disiarkan ke penonton.
  let bSawSync = false;
  b.on('message', (raw) => {
    if (JSON.parse(raw.toString()).type === 'sync') bSawSync = true;
  });
  a.send(JSON.stringify({ type: 'sync', action: 'url',
    url: 'http://192.168.1.1/admin', title: 'Jahat' }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(bSawSync, false);
  // Token bekerja selama WS hidup, dicabut sesudah keluar.
  const logOk = await fetch(`http://127.0.0.1:${port}/api/movie/sources-log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-room-token': aJoined.roomToken },
    body: JSON.stringify({ sources: [] }),
  });
  assert.equal(logOk.status, 200);
  a.close();
  await new Promise((r) => setTimeout(r, 300));
  const logAfter = await fetch(`http://127.0.0.1:${port}/api/movie/sources-log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-room-token': aJoined.roomToken },
    body: JSON.stringify({ sources: [] }),
  });
  assert.equal(logAfter.status, 401);
});

test('provider custom: http dimatikan, https privat ditolak', async () => {
  const { execFileSync } = require('child_process');
  const httpOut = execFileSync(process.execPath, ['-e',
    "console.log(require('./providers/custom') === null ? 'null' : 'ada')"],
    { env: { ...process.env, CUSTOM_PROVIDER_URL: 'http://api.example.com' }, encoding: 'utf8' });
  assert.match(httpOut, /null/);
  const privOut = execFileSync(process.execPath, ['-e',
    "console.log(require('./providers/custom') === null ? 'tidak diizinkan' : 'lolos')"],
    { env: { ...process.env, CUSTOM_PROVIDER_URL: 'https://127.0.0.1' }, encoding: 'utf8' });
  assert.match(privOut, /tidak diizinkan/);
});

test('history: halaman sendiri lewat tombol sidebar, bukan di beranda', () => {
  const fs = require('fs');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const browse = html.split('id="browse-view"')[1].split('id="history-view"')[0];
  assert.ok(!browse.includes('history-grid'), 'history tidak di beranda');
  assert.match(html, /id="open-history"[^>]*>🕘 History</);
  assert.match(html, /id="history-view"/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /open-history.*showView\('history'\)/s);
  assert.match(html, /#movie-grid,#history-grid\{[^}]*repeat\(4,/);
});

test('beranda: auto muat lagi saat scroll (IntersectionObserver + guard)', () => {
  const app = require('fs').readFileSync('public/app.js', 'utf8');
  assert.match(app, /new IntersectionObserver/);
  assert.match(app, /rootMargin: '600px 0px'/);
  assert.match(app, /if \(append && \(browseLoading \|\| \(!browseHasMore && !manual\)\)\) return;/);
});

test('WARP mati secara bawaan, hanya opt-in operator', () => {
  const start = require('fs').readFileSync('start.sh', 'utf8');
  assert.match(start, /WARP mati \(sengaja, IP server sama buat semua penonton\)/);
  assert.ok(!start.includes('WARP_PROXY=http://127.0.0.1:25345\n      export'),
    'WARP tidak diisi otomatis');
});

test('sumber: tidak ada pilihan langsung, semua proksi', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.ok(!app.includes("via: 'langsung'"), 'pilihan langsung hilang');
  assert.match(app, /via: 'proksi', proxyPending: true/);
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /directUrl: '',/);
  // Regresi XVideos: sumber server wajib origin 'server' + ext,
  // klien tidak register ulang URL proksi relatif (400 host kosong).
  assert.match(server, /origin: 'server',/);
  assert.match(app, /startsWith\('\/api\/stream\/'\)/);
  assert.match(app, /s\.origin === 'browser' && extOf\(s\) === 'mp4'/);
  assert.match(server, /posterFailUntil/);
  assert.match(server, /headers\.referer = `https:\/\/www\.\$\{site\}\.com\/`/);
});

test('semua proksi: poster, sync, dan pustaka pemutar lokal', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /\/api\/poster\?u=/);
  assert.ok(!app.includes("mode === 'langsung'"), 'mode langsung legacy hilang');
  assert.match(app, /URL ditolak: bukan proksi server/);
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /app\.get\('\/api\/poster'/);
  assert.match(server, /mode: 'proksi',/);
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(html.includes('/vendor/hls.min.js'));
  assert.ok(html.includes('/vendor/dash.all.min.js'));
  assert.ok(!html.includes('cdn.jsdelivr.net'));
  assert.ok(fs.statSync('public/vendor/hls.min.js').size > 100000);
  assert.ok(fs.statSync('public/vendor/dash.all.min.js').size > 100000);
});

test('player buatan sendiri: kontrol overlay, bukan bawaan browser', () => {
  const fs = require('fs');
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(!/<video id="player"[^>]*controls/.test(html),
    'kontrol bawaan browser masih ada');
  for (const id of ['player-seek', 'player-cc',
    'player-danmaku', 'player-full',
    'player-spinner', 'player-big-play']) {
    assert.ok(html.includes(`id="${id}"`), `${id} hilang`);
  }
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /function togglePlay/);
  assert.match(app, /danmakuOn/);
});

test('poster di-cache server dan error stream tercatat', () => {
  const fs = require('fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /posterCache/);
  assert.match(server, /stream-error/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /lastEngineError/);
});

test('semua tombol dikecilkan', () => {
  const css = require('fs').readFileSync('public/style.css', 'utf8');
  assert.match(css, /Semua tombol dikecilkan/);
  assert.match(css, /button\{padding:\.22rem \.6rem;font-size:\.78rem;min-height:32px\}/);
});

test('bagian atas beranda rapi dan ringkas', () => {
  const css = require('fs').readFileSync('public/style.css', 'utf8');
  assert.match(css, /Rapikan bagian atas beranda/);
  assert.match(css, /#provider-select\{background:#171d33/);
  assert.match(css, /#search-input\{height:36px/);
});

test('kontrol player ramping, tidak lebay', () => {
  const html = require('fs').readFileSync('public/index.html', 'utf8');
  for (const id of ['player-pip',
    'player-chat', 'player-chat-form']) {
    assert.ok(!html.includes(`id="${id}"`), `${id} masih ada`);
  }
});

test('seek bar tipis tanpa bingkai input', () => {
  const css = require('fs').readFileSync('public/style.css', 'utf8');
  assert.match(css, /#player-seek\{height:18px;padding:0;border:0;background:transparent/);
});

test('player ala YouTube full-bleed tanpa bezel', () => {
  const fs = require('fs');
  const css = fs.readFileSync('public/style.css', 'utf8');
  assert.match(css, /#player-box\{width:100vw;margin-left:calc\(50% - 50vw\)/);
  assert.match(css, /\.player-wrap\{border-radius:0/);
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(html.includes('id="player-cc"'));
  // Bar bawah ala YouTube: play, volume, judul atas, ikon SVG.
  for (const id of ['player-play', 'player-next', 'player-mute',
    'player-volume', 'player-title', 'player-seek-flash']) {
    assert.ok(html.includes(`id="${id}"`), `${id} hilang`);
  }
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /const ICON = \{/);
  assert.match(app, /--seek-pct/);
  assert.match(app, /--buffered-pct/);
  assert.match(css, /Player ala YouTube v2/);
  // Auto-hide 3 detik saat playing: play/playing menjadwalkan hide
  // lagi (timer bisa habis saat pause/buffering), pause/ended
  // membatalkan timer dan kontrol tetap tampil, sentuh kontrol
  // mengulang hitungan.
  assert.match(app, /function scheduleControlsHide\(\)/);
  assert.match(app, /if \(!player\.paused && !player\.ended\) setControlsHidden\(true\)/);
  assert.match(app, /for \(const event of \['play', 'playing'\]\)/);
  assert.match(app, /for \(const event of \['pause', 'ended'\]\) \{\s*player\.addEventListener\(event, \(\) => \{\s*clearTimeout\(controlsTimer\);\s*setControlsHidden\(false\);/);
  assert.match(app, /\$\('player-controls'\)\.addEventListener\('pointerdown', \(e\) => \{/);
  assert.match(css, /\.player-wrap\.controls-hidden #player-controls\{[^}]*opacity:0/);
  // Tombol tengah ikon saja: tanpa lingkaran gelap, area ketuk
  // tetap >=56px, ikon ber-bayangan tipis.
  assert.match(css, /\.player-center button\{background:transparent;width:56px/);
  assert.match(css, /#player-big-play\{[^}]*background:transparent/);
  assert.doesNotMatch(css, /\.player-center button\{background:rgba\(0,0,0/);
  // Klik lama/context menu diblokir di area player saja:
  // contextmenu dicegah, callout + seleksi teks mati di player,
  // chat di luar player-wrap tetap bisa diseleksi.
  assert.match(app, /\$\('player-wrap'\)\.addEventListener\('contextmenu', \(e\) => e\.preventDefault\(\)\)/);
  assert.match(css, /\.player-wrap,\.player-wrap \*\{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none\}/);
  assert.doesNotMatch(css, /body[^}]*user-select:none/);
  // Fullscreen otomatis landscape: lock sesudah masuk fullscreen,
  // unlock sesudah keluar, penolakan lock ditelan diam-diam.
  assert.match(app, /orientation\.lock\('landscape'\)/);
  assert.match(app, /result\.catch\(\(\) => \{\}\)/);
  assert.match(app, /screen\.orientation\.unlock\(\)/);
  assert.match(app, /addEventListener\('fullscreenchange'/);
  assert.match(app, /if \(document\.fullscreenElement\) lockLandscape\(\);\s*else unlockOrientation\(\);/);
});

test('mp4 browser yang pasti 428 disembunyikan', () => {
  const app = require('fs').readFileSync('public/app.js', 'utf8');
  assert.match(app, /s\.origin === 'browser' && extOf\(s\) === 'mp4'/);
  assert.match(app, /ditolak CDN lewat proksi \(428\)/);
});

test('audit maraton: poster cap, token header, domain player divalidasi', () => {
  const fs = require('fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.ok(!server.includes('upstream.arrayBuffer()'), 'poster masih tampung penuh');
  assert.match(server, /requireRoomToken, movieRoute/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.ok(!app.includes('&t=${encodeURIComponent(roomToken)}'),
    'token poster masih di query');
  const mb = fs.readFileSync('moviebox.js', 'utf8');
  assert.match(mb, /assertPublicHttps/);
  assert.match(server, /img-src 'self' data: blob:/);
});

test('mode 18+: tombol sidebar + saringan dewasa hanya lepas saat adult', () => {
  const fs = require('fs');
  assert.match(fs.readFileSync('public/index.html', 'utf8'), /id="toggle-adult"/);
  assert.match(fs.readFileSync('public/app.js', 'utf8'), /ADULT_SECTIONS/);
  assert.match(fs.readFileSync('moviebox.js', 'utf8'), /!adult && isAdultSubject\(item\)/);
  assert.match(fs.readFileSync('moviebox.js', 'utf8'), /'X-Family-Mode': adult \? '0' : '1'/);
});

test('provider xvideos: 18+, parser katalog/detail/sumber', () => {
  const providers = require('../providers');
  const xv = providers.get('xvideos');
  assert.equal(xv.adult, true);
  assert.equal(providers.list().find((p) => p.id === 'xvideos').adult, true);
  assert.equal(providers.list().find((p) => p.id === 'moviebox').adult, false);
  const html = '<div class="thumb-block"><a href="/video.abc123/9/0/judul_video">'
    + '<img data-src="https://thumb-cdn77.xvideos-cdn.com/x/8/xv_1_t.jpg"></a>'
    + '<p class="title"><a href="/video.abc123/9/0/judul_video" '
    + 'title="Judul &amp; Video">Judul</a></p>'
    + '<span class="duration">6 min</span></div>';
  const items = xv._parseList(html);
  assert.equal(items.length, 1);
  assert.equal(items[0].adult, true);
  assert.equal(items[0].detailPath, 'abc123~judul_video');
  const page = "html5player.setVideoTitle('Judul')"
    + "html5player.setVideoHLS('https://hls-cdn77.xvideos-cdn.com/a/hls.m3u8')"
    + "html5player.setVideoUrlHigh('https://mp4-cdn77.xvideos-cdn.com/a/mp4_sd.mp4?secure=x')"
    + "html5player.setVideoUrlLow('https://mp4-cdn77.xvideos-cdn.com/a/mp4_sd.mp4?secure=x')";
  const detail = xv._parseDetail(page, 'abc123~judul_video');
  assert.equal(detail.adult, true);
  assert.equal(detail.episodes.length, 1);
  const sources = xv._parseSources(page);
  assert.equal(sources.length, 2); // HLS + MP4, low duplikat dibuang
  assert.match(sources[0].url, /\.m3u8$/);
  const server = require('fs').readFileSync('server.js', 'utf8');
  assert.ok(server.includes('provider.adult'), 'gerbang 18+ hilang');
  assert.ok(server.includes('xvideos-cdn.com'), 'allowlist CDN hilang');
});

test('katalog xvideos thumbnail 16:9 ala YouTube, lain tetap poster', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  const css = fs.readFileSync('public/style.css', 'utf8');
  // Grid lebar hanya saat provider xvideos, kartu thumb hanya item xvideos.
  assert.match(app, /THUMB_PROVIDERS = new Set\(\['xvideos', 'xnxx', 'pornhub', 'redtube',/);
  assert.match(app, /classList\.toggle\('thumb-grid',\s*isThumbProvider\(browseMode\.providerId \|\| activeProviderId\)\)/);
  assert.match(app, /const isThumb = isThumbProvider\(item\.provider \|\| providerHint\)/);
  // Provider dewasa baru dari API otomatis thumbnail walau belum
  // dikenal THUMB_PROVIDERS klien lama.
  assert.match(app, /const isThumbProvider = \(id\) => THUMB_PROVIDERS\.has\(id\) \|\|\s*Boolean\(window\.__adultProviderIds && window\.__adultProviderIds\.has\(id\)\)/);
  for (const id of ['xvideos','xnxx','pornhub','redtube','youporn','tube8','porntrex','sexvid']) {
    assert.ok(app.includes(`'${id}'`), `thumb provider hilang: ${id}`);
  }
  assert.match(app, /thumb-duration/);
  assert.match(css, /#movie-grid\.thumb-grid\{grid-template-columns:repeat\(1,minmax\(0,1fr\)\)!important/);
  assert.match(css, /\.thumb-card img\{[^}]*aspect-ratio:16\/9;object-fit:cover/);
  // Poster tegak katalog lain tidak berubah.
  assert.match(css, /\.movie-card img \{ aspect-ratio: 2\/3; object-fit: cover;/);
});

test('xvideos klik thumbnail langsung putar, resolusi menu gear di dalam player', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/style.css', 'utf8');
  // Hanya kartu thumbnail XVideos yang direct; provider lain detail dulu.
  assert.match(app, /openDetail\(marked, isThumb\)/);
  assert.match(app, /async function openDetail\(item, directPlay = false\)/);
  assert.match(app, /const direct = directPlay && isThumbProvider\(providerId\)/);
  // Direct tetap di katalog + player tampil, tanpa halaman detail.
  assert.match(app, /if \(direct\) \{\s*\/\/ Tetap di katalog/);
  assert.match(app, /showView\('browse'\);\s*\$\('player-box'\)\.classList\.remove\('hidden'\)/);
  // Sumber terbaik otomatis: terurut HLS (m3u8) sebelum MP4, autoPlay.
  assert.match(app, /extOf\(s\) === 'm3u8' \? 1 : 2/);
  assert.match(app, /if \(direct\) \{\s*\/\/ Sumber sudah terurut HLS dulu[^\n]*\n\s*loadSources\(0, 0, '', true\);/);
  // Pilihan resolusi di dalam player ala YouTube: tombol gear di
  // pojok player + menu overlay di dalam player-wrap (ikut
  // fullscreen), bukan tombol di bawah player.
  assert.ok(!html.includes('player-sources'));
  assert.ok(html.indexOf('id="player-quality"') <
    html.indexOf('id="player-full"'));
  assert.ok(html.indexOf('id="player-quality-menu"') >
    html.indexOf('id="player-controls"'));
  assert.ok(html.indexOf('id="player-quality-menu"') <
    html.indexOf('id="now-playing"'));
  assert.match(app, /renderPlayerQuality\(sourceLabels/);
  assert.match(app, /attempt\(index, player\.currentTime \|\| 0, player\.paused\)/);
  assert.match(app, /markPlayerQuality\(index,/);
  assert.match(app, /\$\('player-quality'\)\.addEventListener\('click'/);
  // Tombol gear kecil + rata bawah baris kontrol, mepet seek bar
  // tapi tidak menabraknya (permintaan dari screenshot HP).
  assert.match(css, /#player-quality\{[^}]*min-height:26px[^}]*font-size:\.72rem[^}]*align-self:flex-end[^}]*margin-bottom:-\.18rem/);
  assert.match(css, /#player-quality-menu\{position:absolute/);
  assert.match(css, /#player-quality-list button\.active/);
  // Berhenti / film host baru membersihkan tombol lokal lama.
  assert.match(app, /clearPlayerSources\(\);\s*\$\('player-box'\)\.classList\.add\('hidden'\)/);
});

test('kategori xvideos banyak, semua 18+ dan path tag valid', async () => {
  const xv = require('../providers').get('xvideos');
  const sections = await xv.sections();
  assert.ok(sections.length >= 29, `kategori cuma ${sections.length}`);
  // Kategori awal/default = trending paling banyak ditonton dunia
  // (/best); kategori tersimpan pengguna tetap menang di klien
  // (findIndex saved, baru jatuh ke indeks 0 = trending ini).
  assert.equal(sections[0].key, 'trending');
  assert.match(sections[0].name, /Trending Dunia/);
  for (const s of sections) assert.match(s.name, /18\+/);
  const keys = sections.map((s) => s.key);
  for (const k of ['milf', 'teen', 'big-tits', 'anal', 'lesbian', 'latina',
    'japanese', 'korean', 'indian', 'threesome', 'pov', 'creampie',
    'blowjob', 'hardcore', 'ebony', 'mature', 'bbw', 'fetish',
    'massage', 'public']) assert.ok(keys.includes(k), `kategori ${k} hilang`);
  assert.equal(xv._sectionPath('milf', 1), '/tags/milf');
  assert.equal(xv._sectionPath('milf', 2), '/tags/milf/1');
  assert.equal(xv._sectionPath('trending', 1), '/best');
  assert.equal(xv._sectionPath('trending', 2, new Date(Date.UTC(2026, 11, 26))),
    '/best/2026-11/1');
  assert.equal(xv._sectionPath('terbaru', 1), '/');
  assert.equal(xv._sectionPath('ngawur', 1), '/best');
});

test('sumber/mode/kategori persisten sesudah refresh (cookie+localStorage)', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  // Preferensi ditulis cookie persisten + localStorage, dibaca balik.
  assert.match(app, /max-age=31536000; SameSite=Lax/);
  assert.match(app, /if \(cookiePref\(k\)\) \{\s*const c = cookieGet\(k\);/);
  assert.match(app, /if \(cookiePref\(k\)\) cookieSet\(k, v\)/);
  // Sumber tersimpan + dipulihkan.
  assert.match(app, /localStore\.get\('provider'\)/);
  assert.match(app, /localStore\.set\('provider', activeProviderId\)/);
  // Mode 18+ hanya tersimpan sesudah konfirmasi, dipulihkan saat refresh,
  // dan mematikan mode menyimpannya mati (provider dewasa tidak aktif).
  assert.match(app, /let adultMode = localStore\.get\('adult-mode'\) === '1'/);
  assert.match(app, /confirm\('Sumber ini khusus 18\+[\s\S]{0,300}localStore\.set\('adult-mode', '1'\)/);
  assert.match(app, /localStore\.set\('adult-mode', adultMode \? '1' : '0'\)/);
  // Mode normal: sumber 18+ tidak muncul di pilihan sumber; hanya
  // tampil saat Mode 18+ nyala (toggle membangun ulang pilihan).
  assert.match(app, /function renderProviderOptions\(\)/);
  assert.match(app, /if \(p\.adult && !adultMode\) continue;/);
  assert.match(app, /allProviders = data\.providers;/);
  assert.match(app, /adultMode = !adultMode;[\s\S]{0,3000}renderProviderOptions\(\);/);
  // Tombol 18+ hanya tulisan kecil samar di pojok kanan bawah sidebar,
  // bukan tombol Mode 18+ mencolok di daftar menu.
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/style.css', 'utf8');
  assert.match(html, /id="leave-room"[\s\S]*id="toggle-adult"[^>]*>18\+<\/button>/);
  assert.doesNotMatch(html, /Mode 18\+: (?:Mati|Nyala)/);
  assert.match(css, /#toggle-adult\{position:absolute;right:\.7rem;bottom:\.7rem;[^}]*font-size:\.68rem;[^}]*opacity:\.38\}/);
  assert.match(app, /btn\.textContent = '18\+';/);
  assert.match(app, /confirm\('Mode 18\+ berisi film dewasa\. Kamu sudah 18 tahun ke atas\?'\)/);
  // Kategori terakhir per sumber+mode disimpan + dipilih lagi, bukan
  // selalu kategori pertama; kategori tak dikenal jatuh ke pertama.
  assert.match(app, /function saveBrowseCategory\(\)/);
  assert.match(app, /savedBrowseCategory\(providerId, true\)/);
  assert.match(app, /savedBrowseCategory\(providerId, false\)/);
  assert.match(app, /data\.sections\[chosen\]\.key/);
  assert.match(app, /Math\.max\(0, data\.sections\.findIndex/);
});

test('provider xnxx+pornhub: 18+, trending awal, parser katalog/sumber', async () => {
  const providers = require('../providers');
  for (const id of ['xnxx', 'pornhub']) {
    const p = providers.get(id);
    assert.equal(p.adult, true);
    const sections = await p.sections();
    assert.equal(sections[0].key, 'trending');
    for (const s of sections) assert.match(s.name, /18\+/);
  }
  const xn = providers.get('xnxx');
  const items = xn._parseList('<div class="thumb-block">'
    + '<a href="/video-abc123/judul_video">'
    + '<img data-src="https://thumb-cdn77.xnxx-cdn.com/x/1/xn_1_t.jpg"></a>'
    + '<p class="title"><a title="Judul">Judul</a></p>'
    + '<span class="duration">6 min</span></div>');
  assert.equal(items[0].detailPath, 'abc123~judul_video');
  assert.equal(items[0].adult, true);
  const xs = xn._parseSources(
    "html5player.setVideoHLS('https://hls-cdn77.xnxx-cdn.com/a/hls.m3u8')"
    + "html5player.setVideoUrlHigh('https://mp4-cdn77.xnxx-cdn.com/a.mp4')");
  assert.equal(xs.length, 2);
  assert.equal(xn._sectionPath('trending', 1), '/best');
  const ph = providers.get('pornhub');
  const pitems = ph._parseList('<li class="pcVideoListItem" '
    + 'data-video-vkey="abc123"><a href="/view_video.php?viewkey=abc123" '
    + 'title="Judul PH" class="linkVideoThumb">'
    + '<img data-image="https://pix.phncdn.com/x.jpg"></a>'
    + '<var class="duration">6:00</var></li>');
  assert.equal(pitems[0].detailPath, 'abc123');
  assert.equal(pitems[0].adult, true);
  // Varian live: img multi-baris, poster di data-mediumthumb/src,
  // avatar channel di blok yang sama tidak boleh kepilih.
  const pitems2 = ph._parseList('<li class="pcVideoListItem" '
    + 'data-video-vkey="def456"><a href="/view_video.php?viewkey=def456" '
    + 'title="Judul PH2" class="linkVideoThumb">\n<img\n'
    + 'src="https://pix-fl.phncdn.com/videos/1/original.jpg?x=1&amp;y=2"\n'
    + 'data-mediumthumb="https://pix-fl.phncdn.com/videos/1/medium.jpg">'
    + '<img data-image="https://ei.phncdn.com/pics/avatar200x200.jpg">'
    + '</a><var class="duration">7:00</var></li>');
  assert.match(pitems2[0].poster, /phncdn\.com\/videos\/1\//);
  assert.doesNotMatch(pitems2[0].poster, /avatar/);
  const ps = ph._parseSources('"mediaDefinitions":[{"format":"hls",'
    + '"quality":"720","videoUrl":"https:\\/\\/ev-h.phncdn.com\\/a\\/master.m3u8"}]');
  assert.equal(ps.length, 1);
  assert.equal(ps[0].quality, 720);
  assert.match(ps[0].url, /^https:\/\/ev-h\.phncdn\.com\//);
  assert.equal(ph._sectionPath('trending', 1), '/video?o=mv&page=1');
  const server = require('fs').readFileSync('server.js', 'utf8');
  for (const h of ['xnxx-cdn.com', 'phncdn.com', 'pornhub.com']) {
    assert.ok(server.includes(h), `allowlist ${h} hilang`);
  }
});

test('provider dewasa baru: redtube/youporn/tube8/porntrex/sexvid 18+', async () => {
  const providers = require('../providers');
  for (const id of ['redtube', 'youporn', 'tube8', 'porntrex', 'sexvid']) {
    const p = providers.get(id);
    assert.equal(p.adult, true, id);
    const sections = await p.sections();
    assert.equal(sections[0].key, 'trending', id);
    for (const s of sections) assert.match(s.name, /18\+/, id);
  }
  const rt = providers.get('redtube');
  // Katalog RedTube lewat API resmi (scrape www kosong dari IP Koyeb).
  const items = rt._parseApi(JSON.stringify({ videos: [{ video: {
    video_id: '123456789', title: 'Judul RT', duration: '10:00',
    default_thumb: 'https://ei.rdtcdn.com/x/1.jpg' } }] }));
  assert.equal(items[0].detailPath, '123456789');
  assert.equal(items[0].adult, true);
  assert.match(items[0].poster, /rdtcdn/);
  assert.equal(rt._sectionSearch('trending'), 'sex');
  assert.equal(rt._sectionSearch('indonesia'), 'indonesia');
  assert.match(rt._apiPath('sex', 1), /api|searchVideos/);
  assert.match(rt._apiPath('sex', 1), /ordering=mostviewed/);
  const serverSrc = require('fs').readFileSync('server.js', 'utf8');
  assert.match(serverSrc, /Hasil kosong tidak disimpan/);
  assert.match(serverSrc, /count === 0.*no-store/);
  const ep = rt._mediaEndpoint('"mediaDefinitions":[{"format":"hls",'
    + '"videoUrl":"\\/media\\/hls?s=abc"}]');
  assert.equal(ep.endpoint, 'https://embed.redtube.com/media/hls?s=abc');
  const src = rt._parseMediaJson(JSON.stringify([{ quality: '720',
    videoUrl: 'https:\\/\\/ev.rdtcdn.com\\/a\\/master.m3u8' }]));
  assert.equal(src[0].quality, 720);
  const pt = providers.get('porntrex');
  const pitems = pt._parseList('<div class="thumb-item">'
    + '<a href="https://www.porntrex.com/video/123/judul-x">'
    + '<img data-src="//ptx.cdntrex.com/x/1.jpg" alt="Judul PT"></a></div>');
  assert.equal(pitems[0].detailPath, '123~judul-x');
  const psrc = pt._parseSources(
    'https://www.porntrex.com/get_file/7/abc/0/123/123_720p.mp4/');
  assert.equal(psrc[0].quality, 720);
  const sv = providers.get('sexvid');
  const sitems = sv._parseList('<a href="https://www.sexvid.xxx/judul-x.html" '
    + 'title="Judul SV" class="thumb th"><img src="https://cdn1.sexvid.xxx/x/1.jpg"></a>');
  assert.equal(sitems[0].detailPath, 'judul-x');
  const ssrc = sv._parseSources('https://www.sexvid.xxx/get_file/9/abc/0/1/1_720p.mp4/'
    + ' https://www.sexvid.xxx/get_file/9/abc/0/1/1_720p.mp4/?v-acctoken=xyz');
  assert.equal(ssrc.length, 1, 'hanya URL bertoken');
  const server = require('fs').readFileSync('server.js', 'utf8');
  for (const h of ['rdtcdn.com', 'ypncdn.com', 't8cdn.com', 'cdntrex.com',
    'sexvid.xxx']) {
    assert.ok(server.includes(h), `allowlist ${h} hilang`);
  }
  // Varian lazy youporn/tube8: src kosong, poster di srcset /
  // data-original / <source>, bukan data-src .jpg.
  for (const id of ['youporn', 'tube8']) {
    const p = providers.get(id);
    const host = id === 'youporn' ? 'fi1.ypncdn.com' : 'ei-ph.t8cdn.com';
    const seg = id === 'youporn' ? 'watch' : 'porn-video';
    const list = p._parseList('<div data-testid="video-box">'
      + `<a href="/${seg}/123456/" aria-label="Judul ${id}">`
      + `<img src="" data-src="" srcset="https://${host}/videos/1/small.jpg 160w, `
      + `https://${host}/videos/1/big.jpg 320w" alt="Judul ${id}"></a></div>`
      + '<div data-testid="video-box">'
      + `<a href="/${seg}/234567/" aria-label="Judul2 ${id}">`
      + `<img data-original="https://${host}/videos/2/original.jpg" `
      + `alt="Judul2 ${id}"></a></div>`);
    assert.equal(list.length, 2, id);
    assert.match(list[0].poster, /big\.jpg/, `${id} srcset terbesar`);
    assert.match(list[1].poster, /original\.jpg/, `${id} data-original`);
  }
  // Katalog mayoritas poster kosong tidak boleh di-cache/no-store.
  assert.match(server, /posterKosong/);
  assert.match(server, /mayoritas poster kosong/);
});

test('log thumbnail: ringkasan provider/host + batch klien', async (t) => {
  assert.equal(posterProviderOf('cdn77.xvideos-cdn.com'), 'xvideos');
  assert.equal(posterProviderOf('ei.rdtcdn.com'), 'redtube');
  assert.equal(posterProviderOf('pix.phncdn.com'), 'pornhub');
  assert.equal(posterProviderOf('cdn1.sexvid.xxx'), 'sexvid');
  assert.equal(posterProviderOf('img.hakunaymatata.com'), 'moviebox');
  assert.equal(posterProviderOf('lain.example'), 'lainnya');
  const serverSrc = require('fs').readFileSync('server.js', 'utf8');
  const appSrc = require('fs').readFileSync('public/app.js', 'utf8');
  // Server: ringkasan agregat, katalog, kegagalan lengkap; poster
  // tidak lagi banjir baris http per gambar.
  assert.match(serverSrc, /thumbnail-summary/);
  assert.match(serverSrc, /catalog-thumbnails/);
  assert.match(serverSrc, /poster-fail[\s\S]{0,200}provider: posterProviderOf/);
  assert.match(serverSrc, /req\.path === '\/api\/poster'/);
  // Klien: batch img onload/onerror, bukan laporan per gambar.
  assert.match(appSrc, /thumbnail-log/);
  assert.match(appSrc, /thumbReportPending >= 20/);
  assert.match(appSrc, /img\.onload = \(\) => markThumb\(img, 'ok'\)/);
  assert.match(appSrc, /img\.onerror = \(\) => markThumb\(img, 'fail'\)/);
  assert.match(appSrc, /pagehide', flushThumbReport/);
  // Endpoint batch benar-benar mencatat ringkasan klien.
  const { server, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.close(); });
  const port = server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => ws.close());
  await new Promise((r) => ws.once('open', r));
  const joinedP = waitFor(ws, 'joined');
  ws.send(JSON.stringify({ type: 'join', name: 'Tes', room: 'thumb1' }));
  const joined = await joinedP;
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/movie/thumbnail-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'x-room-token': joined.roomToken },
      body: JSON.stringify({ batches: [
        { provider: 'xvideos', host: 'cdn77.xvideos-cdn.com', ok: 18, fail: 2, missing: 1 },
        { provider: 'redtube', host: 'ei.rdtcdn.com', ok: 0, fail: 5, missing: 0 },
      ] }),
    });
    assert.equal(res.status, 200);
  } finally { console.log = origLog; }
  const line = lines.find((x) => x.includes('thumbnail-client'));
  assert.ok(line, 'log thumbnail-client tidak keluar');
  const record = JSON.parse(line.replace(/^\[log\] /, ''));
  assert.equal(record.ok, 18);
  assert.equal(record.fail, 7);
  assert.equal(record.missing, 1);
  assert.equal(record.batches[1].provider, 'redtube');
});

test('audit 2026-12-26: parser rusak tidak meracuni katalog, gerbang 18+ sync', () => {
  const fs = require('fs');
  const { decodeEntities } = require('../providers/adult-common');
  assert.equal(decodeEntities('a &#99999999; b'), 'a b');
  assert.equal(decodeEntities('a &#x110000; b'), 'a b');
  const xv = require('../providers/xvideos');
  const items = xv._parseList(
    '<div class="thumb-block"><a href="/video.abc123/100%zz">x</a>' +
    '<p class="title"><a title="Judul">Judul</a></p>' +
    '<img src="https://cdn77.xvideos-cdn.com/videos/thumbs/1.jpg"></div>');
  assert.equal(items.length, 1);
  assert.match(items[0].poster, /xvideos-cdn/);
  const xn = require('../providers/xnxx');
  assert.equal(xn._parseList(
    '<div class="thumb-block"><a href="/video-abc123/100%zz">x</a>' +
    '<p class="title"><a title="Judul">Judul</a></p></div>').length, 1);
  const pt = require('../providers/porntrex');
  assert.equal(pt._sectionPath('asian', 2), '/search/asian/2/');
  const rt = require('../providers/redtube');
  assert.deepEqual(rt._parseApi('null'), []);
  assert.deepEqual(rt._parseApi('{"videos":[null]}'), []);
  assert.deepEqual(rt._parseMediaJson('[null]'), []);
  const ph = require('../providers/pornhub');
  const srcs = ph._parseSources(
    '{"format":"hls","quality":"1080","videoUrl":"https:\\/\\/ev.phncdn.com\\/a.m3u8"}' +
    '{"format":"hls","videoUrl":"/media/hls/b.m3u8"}');
  assert.equal(srcs.length, 2);
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /proxyHostAllowed\(hostOf\(url\)\)/);
  assert.match(server, /section 18\+ hanya di Mode 18\+/);
  assert.match(server, /registeredStream\.meta && registeredStream\.meta\.adult/);
  assert.match(server, /roomLogId\(code\)/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /state\.meta\.adult && !adultMode/);
  assert.match(app, /clearPlayerSources\(\); \/\/ gear episode lama/);
  assert.match(app, /state\.url\]\.join/);
});

test('audit menyeluruh 2026-12-26: meta adult dari registry, cap konkurensi, WS per-IP', () => {
  const fs = require('fs');
  const { isPrivateHost } = require('../server');
  for (const h of ['::7f00:1','fe90::1','ff02::1','224.0.0.1','2001:0::1','100::1']) {
    assert.equal(isPrivateHost(h), true, h);
  }
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /createConcurrencyGate\(24, 8\)/);
  assert.match(server, /wsByIp\.get\(wsIp\)/);
  assert.match(server, /joinTimer/);
  assert.match(server, /createHmac\('sha256', roomLogSalt\)/);
  assert.match(server, /rewriteDashManifest/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /currentAdult && amHost\) sendSync\('stop'\)/);
  assert.match(app, /isAdult = Boolean\(detail\.adult \|\| isAdult\);\s*detail\.adult = isAdult;/);
  assert.doesNotMatch(app, /isAdult = Boolean\(item\.adult \|\| adultMode\)/);
  const mb = fs.readFileSync('moviebox.js', 'utf8');
  assert.match(mb, /Array\.isArray\(data\.streams\)/);
  assert.match(mb, /adult: isAdultSubject\(data\)/);
});

test('audit v0.20.85 klien: auto-next/attempt, isAdult gabung, host/heartbeat', () => {
  const fs = require('fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  // Toggle OFF + openDetail + ganti provider membatalkan auto-next;
  // attempt dewasa pending berhenti sesudah register/onReady.
  assert.match(app, /if \(adultPending\) cancelAutoNext\(true\);/);
  assert.match(app, /Membuka detail\/judul lain membatalkan hitung mundur auto-next[\s\S]{0,80}cancelAutoNext\(\);/);
  assert.match(app, /Auto-next episode provider lama[\s\S]{0,80}cancelAutoNext\(true\);/);
  assert.match(app, /Toggle 18\+ dimatikan selagi register-source terbang[\s\S]{0,120}if \(isAdult && !adultMode\) return;/);
  assert.match(app, /const loadSources = async[\s\S]{0,160}if \(isAdult && !adultMode\) return;/);
  // isAdult satu nilai gabungan; adult=1 hanya judul dewasa,
  // bukan sekadar Mode 18+ nyala.
  assert.match(app, /let isAdult = Boolean\(item\.adult/);
  assert.match(app, /isAdult = Boolean\(detail\.adult \|\| isAdult\);/);
  assert.doesNotMatch(app, /isAdult \|\| adultMode \? '&adult=1'/);
  assert.doesNotMatch(app, /detail\.adult \|\| adultMode \? '&adult=1'/);
  assert.match(app, /client\.sources\(detail\.id, detail\.detailPath, se, ep, isAdult\)/);
  const client = fs.readFileSync('public/moviebox-client.js', 'utf8');
  assert.match(client, /adult \? '&adult=1' : ''/);
  assert.match(client, /adult: true, provider: 'moviebox'/);
  // amHost dihitung ulang reconnect/promosi; heartbeat hanya URL
  // yang sudah disiarkan, bukan attempt film baru yang pending.
  assert.match(app, /amHost = Boolean\(hostId && hostId === myId\);/);
  assert.match(app, /hostSyncedUrl = '';/);
  assert.match(app, /amHost = true;\s*hostSyncedUrl = currentUrl;/);
  assert.match(app, /currentUrl === hostSyncedUrl &&\s*!applyingRemote\) sendSync\('anchor'\)/);
  // Stop tertelan rate-limit: retry klien + ember server sendiri.
  assert.match(app, /stopSyncToken/);
  assert.match(app, /pendingStopSync = true/);
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /msg\.action === 'stop'[\s\S]{0,200}lastStopAt/);
  assert.match(server, /msg\.action === 'url'[\s\S]{0,200}lastUrlAt/);
  // Race search vs sections + browseLoading tidak macet.
  assert.match(app, /Respons sections yang masih terbang[\s\S]{0,80}sectionsSeq\+\+;/);
  assert.match(app, /function invalidateBrowse\(\) \{\s*browseSeq\+\+;\s*browseLoading = false;/);
  // Cookie preferensi menang atas localStorage basi; resume dipangkas.
  assert.match(app, /cookie menang/);
  assert.match(app, /function pruneResumeKeys/);
  // CC penonton tidak ditimpa anchor; thumbnail missing tidak bias.
  assert.match(app, /localCaptionOverride/);
  assert.match(app, /applyRemoteCaption\(state\)/);
  assert.match(app, /thumbMissing/);
  assert.match(app, /lepas DOM hilang sedangkan gagal tetap/);
});

test('audit v0.20.85 parser: mediaDefinitions, href, poster, token', () => {
  const { posterFromBlock, unescapeUrl, decodeEntities } =
    require('../providers/adult-common');
  assert.equal(decodeEntities({ x: 1 }), '');
  assert.equal(unescapeUrl('https:\\/\\/cdn.example.com/a.mp4?x=1\\u0026y=2'),
    'https://cdn.example.com/a.mp4?x=1&y=2');
  // Poster <video> + srcset URL berkoma.
  assert.equal(posterFromBlock(
    '<video poster="https://cdn.example.com/videos/a,b.jpg"></video>'),
    'https://cdn.example.com/videos/a,b.jpg');
  assert.equal(posterFromBlock('<img srcset="https://cdn.example.com/videos/small,x.jpg 160w, ' +
    'https://cdn.example.com/videos/big,y.jpg 320w">'),
    'https://cdn.example.com/videos/big,y.jpg');
  // PornHub quality numerik + JSON berjarak.
  const ph = require('../providers/pornhub');
  const ps = ph._parseSources('{ "format" : "hls", "quality" : 1080, ' +
    '"videoUrl" : "https:\\/\\/ev.phncdn.com\\/a.m3u8?x=1\\u0026y=2" }');
  assert.equal(ps[0].quality, 1080);
  assert.equal(ps[0].url, 'https://ev.phncdn.com/a.m3u8?x=1&y=2');
  // MindGeek MP4-only langsung; .m3u8 di query endpoint bukan direct.
  const yp = require('../providers/youporn');
  assert.deepEqual(yp._mediaEndpoint('{ "format" : "mp4", "quality" : 720, ' +
    '"videoUrl" : "https://cdn.ypncdn.com/v.mp4?x=.m3u8" }'),
    { direct: 'https://cdn.ypncdn.com/v.mp4?x=.m3u8', quality: 720, ext: 'mp4' });
  assert.equal(yp._mediaEndpoint(
    '{"format":"mp4","videoUrl":"/media/mp4?f=.m3u8"}').endpoint,
    'https://www.youporn.com/media/mp4?f=.m3u8');
  const rt = require('../providers/redtube');
  assert.equal(rt._mediaEndpoint(
    '{"format":"mp4","quality":480,"videoUrl":"https://ev.rdtcdn.com/v.mp4"}').ext,
    'mp4');
  // Href absolut + kutip tunggal katalog.
  const xv = require('../providers/xvideos');
  const items = xv._parseList('<div class="thumb-block">' +
    "<a href='https://www.xvideos.com/video.abc123/judul'>" +
    '<img src="https://cdn77.xvideos-cdn.com/videos/1.jpg"></a>' +
    '<p class="title"><a title="J">J</a></p>' +
    '<span class="duration">1 min</span></div>');
  assert.equal(items[0].detailPath, 'abc123~judul');
  const ypItems = yp._parseList('<div data-testid="video-box">' +
    "<a href='https://www.youporn.com/watch/12345/x/' aria-label=\"J\">" +
    '<img src="https://fi1.ypncdn.com/videos/1.jpg"></a></div>');
  assert.equal(ypItems[0].detailPath, '12345');
  // boundBlock: judul/durasi footer sesudah blok tidak meracuni item.
  const poison = xv._parseList('<div class="thumb-block">' +
    '<a href="/video.abc123/judul-x">x</a>' + ' '.repeat(7000) +
    '<p class="title"><a title="Footer">Footer</a></p>' +
    '<span class="duration">99 min</span></div>');
  assert.equal(poison[0].title, 'judul-x');
  assert.equal(poison[0].year, '');
  // SexVid token bukan parameter pertama.
  const sv = require('../providers/sexvid');
  const ssrc = sv._parseSources(
    'https://www.sexvid.xxx/get_file/9/abc/0/1/1_720p.mp4/?foo=1&v-acctoken=xyz&bar=2');
  assert.equal(ssrc.length, 1);
  assert.match(ssrc[0].url, /v-acctoken=xyz&bar=2/);
  // Bentuk upstream objek tidak jadi [object Object].
  const mb = require('../moviebox');
  assert.equal(mb._test.toItem({ subjectId: '1', title: { x: 1 } }), null);
  const custom = require('fs').readFileSync('providers/custom.js', 'utf8');
  assert.match(custom, /boolOf\(item\.adult\)/);
  assert.match(custom, /boolOf\(data\.adult\)/);
});

test('audit v0.20.85 server: cap per-IP, gerbang adult, meta, log, stream', async (t) => {
  const fs = require('fs');
  const { createConcurrencyGate, isPrivateHost } = require('../server');
  const gate = createConcurrencyGate(3, 2);
  const r1 = gate.acquire('1.1.1.1');
  const r2 = gate.acquire('1.1.1.1');
  assert.equal(gate.acquire('1.1.1.1'), null, 'cap per-IP tidak jalan');
  assert.ok(gate.acquire('2.2.2.2'), 'IP lain ikut kena cap per-IP');
  assert.equal(gate.acquire('3.3.3.3'), null, 'cap global tidak jalan');
  r1(); r2();
  for (const h of ['2001::1', '2001:10::1', '2001:2f::1', '2001:20::1',
    '100:0:0:0::1']) assert.equal(isPrivateHost(h), true, h);
  assert.equal(isPrivateHost('100:0:0:1::1'), false);
  assert.equal(isPrivateHost('2606:4700:4700::1111'), false);
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /Cache-hit\/in-flight di atas tidak kena cap/);
  assert.match(server, /sectionsCache/);
  assert.match(server, /sumber 18\+ hanya di Mode 18\+/);
  assert.match(server, /derivedAdult/);
  assert.match(server, /\[tanpa-meta\]/);
  assert.match(server, /Cache-Control', 'private, no-store'/);
  const mb = fs.readFileSync('moviebox.js', 'utf8');
  assert.match(mb, /knownAdult && !adultAllowed/);
  assert.match(mb, /adult: knownAdult/);

  // Integrasi provider palsu campuran normal+dewasa.
  const providers = require('../providers');
  if (!providers.get('auditfake')) {
    providers.register({
      id: 'auditfake', name: 'AuditFake', lang: 'id', types: ['Movie'],
      sections: async () => [{ key: 'normal', name: 'Normal' },
        { key: 'adult:9', name: 'Dewasa' }, { key: 'x', name: 'X', adult: true }],
      home: async () => [
        { id: '1', title: 'Normal', poster: '', detailPath: '1', adult: false },
        { id: '2', title: 'Dewasa', poster: '', detailPath: '2', adult: true }],
      search: async () => [],
      detail: async () => ({ id: '2', title: 'Dewasa', adult: true, episodes: [] }),
      loadLinks: async () => ({ adult: true, captions: [], sources: [{
        label: 'Fake', quality: 720, codec: '',
        url: 'https://93.184.216.34/video.mp4', headers: {} }] }),
    });
  }
  process.env.PROXY_ALLOWED_HOSTS = '93.184.216.34';
  t.after(() => { delete process.env.PROXY_ALLOWED_HOSTS; });
  const { server: srv, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); srv.close(); });
  const port = srv.address().port;
  const a = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => { a.close(); b.close(); });
  await Promise.all([new Promise((r) => a.once('open', r)),
    new Promise((r) => b.once('open', r))]);
  const aJoinedP = waitFor(a, 'joined');
  a.send(JSON.stringify({ type: 'join', name: 'Host', room: 'audit85' }));
  const aJoined = await aJoinedP;
  const bJoinedP = waitFor(b, 'joined');
  b.send(JSON.stringify({ type: 'join', name: 'Penonton', room: 'audit85' }));
  await bJoinedP;
  const headers = { 'x-room-token': aJoined.roomToken };
  const sections = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/sections`,
    { headers }).then((r) => r.json());
  assert.deepEqual(sections.sections.map((x) => x.key), ['normal']);
  const home = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/home?section=normal`,
    { headers }).then((r) => r.json());
  assert.deepEqual(home.items.map((x) => x.title), ['Normal']);
  const sourcesNormal = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/sources?id=2&detailPath=2`,
    { headers });
  assert.equal(sourcesNormal.status, 502, 'sources dewasa lolos tanpa adult=1');
  const sourcesAdult = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/sources?id=2&detailPath=2&adult=1`,
    { headers }).then((r) => r.json());
  assert.match(sourcesAdult.sources[0].url, /^\/api\/stream\//);
  // Sync url tanpa meta: meta registry dewasa tetap sampai penonton
  // dan judul tidak bocor ke log.
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  let sync;
  try {
    const syncP = waitFor(b, 'sync');
    a.send(JSON.stringify({ type: 'sync', action: 'url', position: 123,
      playing: false,
      url: sourcesAdult.sources[0].url, title: 'Judul Dewasa Rahasia' }));
    sync = await syncP;
  } finally { console.log = origLog; }
  assert.equal(sync.state.meta.adult, true);
  assert.equal(sync.state.position, 123);
  assert.equal(sync.state.playing, false);
  assert.ok(!lines.join('\n').includes('Judul Dewasa Rahasia'),
    'judul 18+ bocor ke log');
  // Play lalu stop seketika: stop tidak tertelan rate-limit.
  const stopP = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stop tertelan')), 3000);
    b.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'sync' && msg.action === 'stop') {
        clearTimeout(timer); resolve(msg);
      }
    });
  });
  a.send(JSON.stringify({ type: 'sync', action: 'play', position: 10 }));
  a.send(JSON.stringify({ type: 'sync', action: 'stop', position: 10 }));
  const stop = await stopP;
  assert.equal(stop.state.url, '');
});

test('audit v0.20.89 section adult flag, poster attr, media bersarang, sync klien', async (t) => {
  const { posterFromBlock, parseMediaDefinitions, mediaEndpointOf } =
    require('../providers/adult-common');
  // data-src placeholder tidak menelan src asli.
  assert.equal(posterFromBlock(
    '<img data-src="https://cdn.example.com/placeholder.jpg" ' +
    'src="https://cdn.example.com/videos/real.jpg">'),
    'https://cdn.example.com/videos/real.jpg');
  // mediaDefinitions objek bersarang tetap terbaca; direct terbaik menang.
  const nested = '{"format":"hls","videoUrl":"https://cdn.example.com/a.m3u8",' +
    '"quality":240,"extra":{"x":1}}' +
    '{"format":"mp4","videoUrl":"https://cdn.example.com/b.mp4","quality":1080}';
  assert.equal(parseMediaDefinitions(nested).length, 2);
  assert.equal(mediaEndpointOf(nested).ext, 'mp4');
  assert.equal(mediaEndpointOf(nested).quality, 1080);
  const app = require('node:fs').readFileSync('public/app.js', 'utf8');
  assert.match(app, /if \(currentUrl && !attemptCleanup\) hostSyncedUrl = currentUrl/);
  assert.match(app, /loadResult === false/);
  assert.match(app, /return 'same'/);
  assert.doesNotMatch(app,
    /currentUrl && player\.readyState >= 1 && incomingKey/);
  // Section ber-flag adult key bebas tidak bisa dibuka mode normal.
  const { server: srv, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); srv.close(); });
  const port = srv.address().port;
  const a = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => a.close());
  await new Promise((r) => a.once('open', r));
  const joinedP = waitFor(a, 'joined');
  a.send(JSON.stringify({ type: 'join', name: 'Host', room: 'audit86' }));
  const joined = await joinedP;
  const headers = { 'x-room-token': joined.roomToken };
  const denied = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/home?section=x`,
    { headers });
  assert.equal(denied.status, 502, 'section adult flag lolos mode normal');
  const allowedRes = await fetch(
    `http://127.0.0.1:${port}/api/provider/auditfake/home?section=x&adult=1`,
    { headers });
  const allowed = await allowedRes.json();
  assert.equal(allowedRes.status, 200, JSON.stringify(allowed));
  assert.equal(allowed.items.length, 2);
});

test('audit loop1 state adult tersaring, dash, stop, poster', async () => {
  const fs = require('fs');
  const server = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const app = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(server, /hideAdult/);
  assert.match(server, /csweb-adult-mode=1/);
  assert.match(server, /broadcastState/);
  assert.match(server, /segmentTotal > 2500/);
  assert.match(app, /sourcesSeq\+\+; detailSeq\+\+;\n  applySeq\+\+/);
  assert.match(app, /pathname\.startsWith\('\/\/'\)/);
});
test('audit loop2 dash linear, cache key, adult subject', async () => {
  const fs=require('fs'); const path=require('path');
  const server=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
  assert.match(server,/rewriteDashManifest/);
  assert.match(server,/JSON\.stringify\(\[provider\.id,'home'/);
});

test('audit v0.20.90 dash linear, uri cap, token charset, reconnect host', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.equal((server.match(/src\.toLowerCase\(\)/g) || []).length, 1);
  assert.match(server, /registeredTotal > 2500/);
  const mb = fs.readFileSync('moviebox.js', 'utf8');
  assert.match(mb, /isAdultSubject\(h5\)/);
  assert.match(mb, /A-Za-z0-9\._~\+/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /joinedOnce && hostId === myId/);
  assert.match(app, /hostStale/);
});

test('audit v0.20.91 dash jalan, sections in-flight, caption, sync retry', async () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.ok(server.indexOf("const src = String(text") <
    server.indexOf('const lower = src.toLowerCase()'));
  assert.match(server, /promise\.finally/);
  assert.match(server, /uriTotal \+ segmentTotal > 2500/);
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.ok(app.indexOf('url === appliedCaptionUrl') <
    app.indexOf('captionInFlight.add(url)'));
  assert.match(app, /action === 'url' \|\| action === 'caption'/);
});

test('audit v0.20.92 sections finally sesudah set, retry sync token', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.ok(server.indexOf('sectionsInFlight.set(provider.id, promise)') <
    server.indexOf('promise.finally'));
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /gen === current/);
});

test('audit loop7 server: poster dot, sniff manifest, dash prefix, registry owner', async (t) => {
  const fs = require('node:fs');
  const { rewriteDashManifest, sniffManifestKind, createStreamRegistry,
    registrableDomain } = require('../server');
  // 1: trailing dot tidak mengubah provider 18+ jadi lainnya.
  assert.equal(posterProviderOf('cdn.xvideos-cdn.com.'), 'xvideos');
  assert.equal(posterProviderOf('xvideos.com..'), 'xvideos');
  assert.equal(posterProviderOf('hakunaymatata.com.'), 'moviebox');
  // 2: sniff isi menang atas hint ekstensi/content-type.
  assert.equal(sniffManifestKind('#EXTM3U\n#EXTINF:1,\nx.ts'), 'hls');
  assert.equal(sniffManifestKind('\uFEFF  #EXTM3U'), 'hls');
  assert.equal(sniffManifestKind(
    '<?xml version="1.0"?><!-- c --><MPD></MPD>'), 'dash');
  assert.equal(sniffManifestKind('<MPD></MPD>'), 'dash');
  assert.equal(sniffManifestKind('\x00\x00\x00\x18ftypmp42'), '');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /sniffManifestKind\(prefixText\)/);
  assert.match(server, /manifestKind === 'hls'/);
  assert.match(server, /manifestKind === 'dash'/);
  // 3: DASH prefix namespace + ContentSteering/PatchLocation dibuang.
  const dash = rewriteDashManifest(
    '<MPD><dash:BaseURL>https://evil.example/x/</dash:BaseURL>' +
    '<dash:Location>https://evil.example/</dash:Location>' +
    '<ContentSteering>https://evil.example/s</ContentSteering>' +
    '<mpd:PatchLocation>https://evil.example/p</mpd:PatchLocation>' +
    '<mpd:UTCTiming schemeIdUri="x" value="https://evil.example/t"/>' +
    '<Period><SegmentTemplate media="https://evil.example/$Number$.m4s"/>' +
    '</Period></MPD>', '/api/stream/ID/');
  assert.ok(!dash.includes('evil.example'), dash);
  assert.ok(dash.includes('<BaseURL>/api/stream/ID/</BaseURL>'), dash);
  // 3: HLS URI tanpa kutip/kutip tunggal/spasi ikut rewrite+kuota.
  assert.match(server, /URI\\s\*=\\s\*\(\?:"\[\^"\]\*"\|'\[\^'\]\*'\|\[\^\\s,\]\+\)/);
  // 4: registry cap per pemilik, pembanjir tidak membuang korban.
  const registry = createStreamRegistry(10, 4);
  for (let i = 0; i < 3; i++) {
    registry.set(`v${i}`, { key: `vk${i}`, owner: 'victim',
      expires: Date.now() + 60000 });
  }
  for (let i = 0; i < 20; i++) {
    registry.set(`a${i}`, { key: `ak${i}`, owner: 'attacker',
      expires: Date.now() + 60000 });
    registry.evict('attacker');
  }
  assert.equal(registry.ownerCount('victim'), 3);
  assert.ok(registry.ownerCount('attacker') <= 4);
  assert.ok(registry.size <= 10);
  // 8 (server): suffix multi-tenant registrable.
  assert.equal(registrableDomain('a.tenant.koyeb.app'), 'tenant.koyeb.app');
  assert.equal(registrableDomain('bucket.s3.amazonaws.com'),
    'bucket.s3.amazonaws.com');
  assert.equal(registrableDomain('acct.blob.core.windows.net'),
    'acct.blob.core.windows.net');
  // 1 integrasi: poster 18+ trailing dot ditolak tanpa Mode 18+.
  const { server: srv, wss } = createAppServer({ repos: [] });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); srv.close(); });
  const port = srv.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => ws.close());
  await new Promise((r) => ws.once('open', r));
  const joinedP = waitFor(ws, 'joined');
  ws.send(JSON.stringify({ type: 'join', name: 'Host', room: 'loop7a' }));
  const joined = await joinedP;
  const poster = await fetch(`http://127.0.0.1:${port}/api/poster?` +
    `u=${encodeURIComponent('https://cdn.xvideos-cdn.com./p.jpg')}`,
  { headers: { 'x-room-token': joined.roomToken } });
  assert.equal(poster.status, 403, 'poster 18+ trailing dot lolos');
});

test('audit loop7 provider: adult subject, redirect allowlist, private, custom, slug', () => {
  const fs = require('node:fs');
  const mb = require('../moviebox');
  // 5: definisi dewasa sama katalog/detail/sources.
  for (const title of ['Erotic Tales', 'XXX Movie', 'Hentai X',
    'Adult Film Y', 'Porn Z', 'Film 18+']) {
    assert.equal(mb._test.isAdultSubject({ title }), true, title);
    assert.equal(mb._test.allowedContent({ title }), false, title);
  }
  assert.equal(mb._test.isAdultSubject({ title: 'Normal', genre: 'Adult' }),
    true);
  assert.equal(mb._test.isAdultSubject({ title: 'Normal', genre: 'Drama' }),
    false);
  // 6: redirect fetchGuarded hanya allowlist moviebox/player.
  for (const host of ['api.inmoviebox.com', 'movie-box.co', 'boxmovie.app.',
    'api7.aoneroom.com']) {
    assert.equal(mb._test.isAllowedMovieboxHost(host), true, host);
  }
  for (const host of ['evil.example', 'aoneroom.com.evil.example',
    '169.254.169.254']) {
    assert.equal(mb._test.isAllowedMovieboxHost(host), false, host);
  }
  const mbSrc = fs.readFileSync('moviebox.js', 'utf8');
  assert.match(mbSrc, /isAllowedMovieboxHost\(new URL\(current\)\.hostname\)/);
  // 9: error jaringan kena cap host yang sama.
  assert.match(mbSrc,
    /jaringan upstream gagal';\s*\n\s*if \(\+\+retryableAttempts >= 4\) break;/);
  // 10: slug tak terverifikasi/mismatch fail-closed.
  assert.deepEqual(mb._test.slugTrust(null, { subjectId: '1' }, '1',
    'slug-lain'), { slug: 'slug-lain', verified: false, mismatch: false });
  assert.equal(mb._test.slugTrust({ id: '2', dubs: [] },
    { subjectId: '1' }, '1', 'slug-b').mismatch, true);
  assert.equal(mb._test.slugTrust({ id: '', title: 'X' }, {}, '1',
    'slug-a').verified, false);
  assert.equal(mb._test.slugTrust({ id: '1', dubs: [] }, {}, '1',
    'slug-a').verified, true);
  assert.match(mbSrc, /const trustedSlug = trust\.verified \? trust\.slug : ''/);
  assert.ok(!mbSrc.includes("dub.detailPath || String(detailPath"),
    'slug mentah masih dipakai');
  // 7: adult-common private lengkap.
  const { isPrivateAddr } = require('../providers/adult-common');
  for (const addr of ['100.64.1.1', '192.0.0.1', '224.0.0.1',
    '198.18.1.1', '203.0.113.1', '::ffff:127.0.0.1',
    '64:ff9b::a9fe:a9fe', '2002:7f00:1::', 'localhost', 'x.local']) {
    assert.equal(isPrivateAddr(addr), true, addr);
  }
  assert.equal(isPrivateAddr('93.184.216.34'), false);
  // 8: custom multi-tenant + IP registrable (subprocess: env provider).
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, ['-e',
    "const c=require('./providers/custom');const r=c._test.registrableDomain;" +
    "console.log([r('a.tenant.koyeb.app'),r('other.koyeb.app')," +
    "r('bucket.s3.amazonaws.com'),r('x.storage.googleapis.com')," +
    "r('acct.blob.core.windows.net'),r('45.67.89.10'),r('99.89.10')]" +
    ".join('|'))"],
  { env: { ...process.env,
    CUSTOM_PROVIDER_URL: 'https://tenant.koyeb.app' }, encoding: 'utf8' });
  assert.equal(out.trim(),
    'tenant.koyeb.app|other.koyeb.app|bucket.s3.amazonaws.com|' +
    'x.storage.googleapis.com|acct.blob.core.windows.net|' +
    '45.67.89.10|99.89.10');
});

test('audit loop7 klien: retry gen, state key, host recheck, pending, promosi', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('public/app.js', 'utf8');
  // 11: gen per aksi url/caption, heartbeat tidak membatalkan.
  assert.match(app, /let urlSyncGen = 0;/);
  assert.match(app, /let captionSyncGen = 0;/);
  assert.ok(!app.includes('syncGen++'), 'gen global lama masih ada');
  assert.match(app,
    /const current = action === 'url' \? urlSyncGen : captionSyncGen;/);
  // 12: currentStateKey host lewat stateKeyOf yang sama.
  assert.match(app, /currentStateKey = stateKeyOf\(\{/);
  assert.ok(!app.includes('source.label, source.quality, source.via].join'),
    'kunci state host lama masih ada');
  // 13: cek ulang host sebelum onReady/amHost.
  const onReady = app.slice(app.indexOf('const onReady = () => {'));
  assert.ok(onReady.indexOf('hostId !== myId') <
    onReady.indexOf('amHost = true;'), 'onReady tanpa cek ulang host');
  // 14: openDetail/loadSources/ganti provider hentikan attempt pending.
  assert.ok((app.match(/cancelPendingAttempt\(\);/g) || []).length >= 3);
  assert.match(app, /function cancelPendingAttempt\(\) \{/);
  // 15: host promosi tanpa currentUrl tetap host (bisa stop room),
  // heartbeat tetap terikat hostSyncedUrl.
  assert.match(app, /if \(hostId === myId\) \{\s*\n\s*amHost = true;/);
  assert.match(app,
    /amHost && currentUrl && currentUrl === hostSyncedUrl &&\s*\n\s*!applyingRemote\) sendSync\('anchor'\)/);
  // 10 klien: slug moviebox-client tak terverifikasi tidak dipakai.
  const client = fs.readFileSync('public/moviebox-client.js', 'utf8');
  assert.match(client, /slugVerified/);
  assert.ok(!client.includes('dub.detailPath || detailPath'),
    'slug mentah klien masih dipakai');
});

test('audit v0.20.99 dash escape, suffix tenant, slug, player', () => {
  const fs = require('node:fs');
  const { rewriteDashManifest, registrableDomain } = require('../server');
  // Injeksi atribut XML lewat &quot; tidak boleh mem-bypass proksi.
  const dash = rewriteDashManifest(
    '<MPD><SegmentTemplate media="https://cdn.example/x&quot; ' +
    'initialization=&quot;https:evil.example"/></MPD>',
    '/api/stream/ID/');
  assert.ok(!dash.includes('initialization="https:'), dash);
  assert.match(dash, /media="\/api\/stream\/ID\/x&quot;/);
  const dash2 = rewriteDashManifest(
    '<?xml-stylesheet href="https://evil.example/x.xsl"?>' +
    '<MPD><SegmentTemplate media="sub&sol;seg.m4s" ' +
    'initialization="%2e%2e/%2e%2e/etc"/></MPD>', '/api/stream/ID/');
  assert.ok(!dash2.includes('evil.example'), dash2);
  assert.match(dash2, /initialization="\/api\/stream\/ID\/etc"/);
  // Tenant suffix regional/negara tidak se-domain.
  assert.notEqual(
    registrableDomain('tenant.eastus.1.azurestaticapps.net'),
    registrableDomain('other.eastus.1.azurestaticapps.net'));
  assert.equal(registrableDomain('a.example.co.ke'), 'example.co.ke');
  assert.equal(registrableDomain('b.other.co.ke'), 'other.co.ke');
  assert.equal(registrableDomain('99.89.10'), '99.89.10');
  assert.notEqual(registrableDomain('a.cloudfunctions.net'),
    registrableDomain('b.cloudfunctions.net'));
  assert.notEqual(registrableDomain('x.blogspot.co.id'),
    registrableDomain('y.blogspot.co.id'));
  // Info judul lain tidak memverifikasi slug; flag null bukan eksplisit.
  const mb = require('../moviebox');
  assert.equal(mb._test.slugTrust({ id: '555', dubs: [] },
    { subjectId: '999', dubs: [{ subjectId: '555' }] },
    '123', 'slug-lain').verified, false);
  assert.equal(mb._test.detailKnownOf(null,
    { subjectId: '123', title: 'X', adult: null }, '123', null), false);
  // Player: volume awal, CC sinkron, tap batal, menu gear tertutup.
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /savedVolumeRaw !== null/);
  assert.match(app, /\$\('player-cc'\)\.classList\.toggle\('off', !ccOn\)/);
  assert.match(app, /function cancelTapTimer\(\)/);
  assert.match(app, /playerPointerDownAt > 500/);
  assert.match(app, /menu\.dataset\.openedAt/);
  assert.match(app, /controlsPointerHeld/);
});

test('poster moviebox varian kecil, cap 5MB, too-large tanpa negative-cache', () => {
  const { posterVariantUrl } = require('../server');
  const v = posterVariantUrl('https://pbcdnw.aoneroom.com/image/2026/cover.jpg');
  assert.match(v, /x-oss-process=image%2Fresize%2Cw_500%2Fquality%2Cq_80/);
  // Parameter lain dipertahankan, x-oss-process lama diganti.
  const v2 = posterVariantUrl(
    'https://img.hakunaymatata.com/a.jpg?token=x&x-oss-process=image/resize,w_1200');
  assert.match(v2, /token=x/);
  assert.match(v2, /w_500/);
  assert.doesNotMatch(v2, /w_1200/);
  // Sudah kecil / host bukan MovieBox / URL rusak: tanpa varian.
  assert.equal(posterVariantUrl(
    'https://pbcdnw.aoneroom.com/a.jpg?x-oss-process=image/resize,w_300'), null);
  assert.equal(posterVariantUrl('https://thumb-cdn77.xvideos-cdn.com/a.jpg'), null);
  assert.equal(posterVariantUrl('bukan url'), null);
  const server = require('fs').readFileSync('server.js', 'utf8');
  assert.match(server, /POSTER_MAX_BYTES = 5 \* 1024 \* 1024/);
  assert.match(server, /posterVariantUrl\(url\)/);
  assert.match(server, /reason === 'too-large'\) \{\s*\n\s*posterFailUntil\.delete\(url\)/);
});

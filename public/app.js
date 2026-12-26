'use strict';

const $ = (id) => document.getElementById(id);
// localStorage bisa melempar di mode privasi/storage diblokir: jangan
// sampai satu akses mematikan seluruh app.
// Preferensi (sumber/mode/kategori) ditulis ke localStorage + cookie
// persisten: refresh, bahkan storage diblokir, pilihan tetap sama.
// Riwayat/resume/nama tidak ikut cookie (privasi + ukuran).
const cookiePref = (k) => k === 'provider' || k === 'adult-mode' ||
  k === 'danmaku' || k.startsWith('browse:');
const cookieName = (k) => `csweb-${encodeURIComponent(k)}`;
function cookieGet(k) {
  try {
    const hit = document.cookie.split('; ')
      .find((c) => c.startsWith(`${cookieName(k)}=`));
    return hit ? decodeURIComponent(hit.slice(cookieName(k).length + 1)) : null;
  } catch { return null; }
}
function cookieSet(k, v) {
  try {
    document.cookie = `${cookieName(k)}=${encodeURIComponent(v)}; path=/; ` +
      `max-age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
  } catch { /* abaikan */ }
}
const localStore = {
  get(k) {
    // Preferensi: cookie menang. localStorage bisa basi (tulis gagal/
    // konteks lain) sedangkan cookie persisten yang terakhir ditulis;
    // dulu nilai localStorage lama selalu menimpa cookie segar.
    if (cookiePref(k)) {
      const c = cookieGet(k);
      if (c !== null) {
        try { localStorage.setItem(k, c); } catch { /* abaikan */ }
        return c;
      }
    }
    try { return localStorage.getItem(k); } catch { return null; }
  },
  set(k, v) {
    try { localStorage.setItem(k, v); } catch {
      // Kuota penuh (resume lama menumpuk): pangkas lalu coba sekali.
      pruneResumeKeys(k);
      try { localStorage.setItem(k, v); } catch { /* abaikan */ }
    }
    if (cookiePref(k)) cookieSet(k, v);
  },
  remove(k) {
    try { localStorage.removeItem(k); } catch { /* abaikan */ }
    if (cookiePref(k)) {
      try {
        document.cookie = `${cookieName(k)}=; path=/; max-age=0; SameSite=Lax`;
      } catch { /* abaikan */ }
    }
  },
};
// Kunci resume:* tidak boleh menumpuk tanpa batas sampai kuota
// localStorage penuh dan preferensi gagal ditulis.
function pruneResumeKeys(keepKey = '') {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('resume:') && k !== keepKey) keys.push(k);
    }
    while (keys.length >= 120) localStorage.removeItem(keys.shift());
  } catch { /* abaikan */ }
}
// Provider aktif ala CloudStream; MovieBoxClient alias lama.
let activeProviderId = /^[a-z0-9_-]+$/i.test(localStore.get('provider') || '')
  ? localStore.get('provider') : 'moviebox';
const activeProvider = () => (window.Providers
  && window.Providers.get(activeProviderId)) || null;
function isPrivateUrl(value) {
  try {
    const parsed = new URL(value, location.origin);
    if (!/^https?:$/.test(parsed.protocol)) return true;
    if (parsed.origin === location.origin) return false;
    const host = parsed.hostname.toLowerCase()
      .replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    return host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host === '::1' || host === '::' ||
      host.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^2001:(0{1,4})?:/.test(host) || host === '2001::' ||
      /^2001:[12][0-9a-f]:/.test(host) ||
      host.startsWith('100::') || host.startsWith('100:0:0:0:') ||
      host.startsWith('::ffff:') ||
      /^(0\.|127\.|10\.|192\.168\.|169\.254\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  } catch { return true; }
}
const providerApi = (providerId = activeProviderId) =>
  `/api/provider/${encodeURIComponent(providerId)}`;
// Semua endpoint movie membawa token room di header (bukan query),
// supaya server boleh mewajibkannya tanpa token bocor ke URL/log.
function apiFetch(url, options = {}) {
  return fetch(url, { ...options, headers: {
    ...(options.headers || {}),
    ...(roomToken ? { 'x-room-token': roomToken } : {}),
  } });
}
// Poster lewat proksi server, diambil dengan header token lalu jadi
// blob URL: token tidak pernah masuk URL/DOM/riwayat. Cache blob per
// URL poster (LRU 160) + lazy-load supaya grid tetap ringan.
const posterCache = new Map();
const POSTER_CACHE_MAX = 160;
const POSTER_PENDING_MAX = 12;
let posterActive = 0;
const posterQueue = [];
function posterFetchQueued(url) {
  return new Promise((resolve, reject) => {
    const run = () => {
      posterActive++;
      const fetchPoster = () => apiFetch(`/api/poster?u=${encodeURIComponent(url)}`)
        .then((r) => { if (!r.ok) throw new Error(`poster ${r.status}`); return r.blob(); });
      fetchPoster().catch(() => fetchPoster())
        .then(resolve, reject)
        .finally(() => {
          posterActive--;
          const next = posterQueue.shift();
          if (next) next();
        });
    };
    if (posterActive < POSTER_PENDING_MAX) run();
    else if (posterQueue.length < 140) posterQueue.push(run);
    else reject(new Error('antrean poster penuh'));
  });
}
function prunePosterCache() {
  if (posterCache.size <= POSTER_CACHE_MAX) return;
  // Scan gambar tampil sekali saja per prune, bukan per eviksi.
  const shown = new Set();
  for (const img of document.images) if (img.src) shown.add(img.src);
  // Utamakan membuang yang tidak tampil; cap tetap keras walau semua
  // tampil/pending (yang tertua dibuang, blob-nya dicabut).
  for (const pass of [0]) {
    for (const [oldUrl, old] of [...posterCache]) {
      if (posterCache.size <= POSTER_CACHE_MAX) return;
      if (!old.blobUrl || shown.has(old.blobUrl)) continue; // jangan eviksi pending/tampil
      posterCache.delete(oldUrl);
      old.cancelled = true;
      if (old.blobUrl) URL.revokeObjectURL(old.blobUrl);
    }
  }
}
function posterBlob(url) {
  const hit = posterCache.get(url);
  if (hit) {
    posterCache.delete(url);
    posterCache.set(url, hit);
    return hit.promise;
  }
  const entry = { blobUrl: '', promise: null, cancelled: false };
  entry.promise = posterFetchQueued(url)
    .then((blob) => {
      entry.blobUrl = URL.createObjectURL(blob);
      if (entry.cancelled || posterCache.get(url) !== entry) {
        URL.revokeObjectURL(entry.blobUrl);
        entry.blobUrl = '';
        return '';
      }
      return entry.blobUrl;
    })
    .catch(() => { if (posterCache.get(url) === entry) posterCache.delete(url); return ''; });
  posterCache.set(url, entry);
  prunePosterCache();
  return entry.promise;
}
const posterObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        posterObserver.unobserve(entry.target);
        loadPoster(entry.target);
      }
    }, { rootMargin: '600px 0px' })
  : null;
function clearObserved(container) {
  if (posterObserver) {
    container.querySelectorAll('img').forEach((img) =>
      posterObserver.unobserve(img));
  }
  container.innerHTML = '';
}
// Laporan thumbnail termuat/gagal ke server secara batch: agregat
// per provider+host, kirim tiap 20 hasil / 5 detik / halaman ditutup.
// Tanpa URL/judul, tidak spam per gambar.
const thumbReport = new Map();
let thumbReportPending = 0;
let thumbReportTimer = null;
function flushThumbReport() {
  if (thumbReportTimer) { clearTimeout(thumbReportTimer); thumbReportTimer = null; }
  if (!thumbReportPending || !roomToken) return;
  const batches = [...thumbReport.values()];
  thumbReport.clear();
  thumbReportPending = 0;
  apiFetch('/api/movie/thumbnail-log', {
    method: 'POST', keepalive: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ batches }),
  }).catch(() => {});
}
function noteThumb(provider, host, result) {
  const key = `${provider || 'lainnya'}|${host || '-'}`;
  let row = thumbReport.get(key);
  if (!row) {
    row = { provider: provider || 'lainnya', host: host || '-',
      ok: 0, fail: 0, missing: 0 };
    thumbReport.set(key, row);
  }
  row[result]++;
  thumbReportPending++;
  if (thumbReportPending >= 20) flushThumbReport();
  else if (!thumbReportTimer) {
    thumbReportTimer = setTimeout(flushThumbReport, 5000);
  }
}
window.addEventListener('pagehide', flushThumbReport);
function markThumb(img, result) {
  if (img.dataset.thumbReported) return;
  img.dataset.thumbReported = '1';
  noteThumb(img.dataset.thumbProvider, img.dataset.thumbHost, result);
}
function loadPoster(img) {
  const url = img.dataset.posterUrl || '';
  if (!url) {
    if (img.dataset.thumbMissing) markThumb(img, 'missing');
    return;
  }
  posterBlob(url).then((blobUrl) => {
    if (!blobUrl) {
      const tries = Number(img.dataset.posterRetry || 0);
      if (img.isConnected && tries < 5) {
        img.dataset.posterRetry = String(tries + 1);
        setTimeout(() => { if (img.isConnected && !img.src) loadPoster(img); }, 3000);
        return;
      }
      markThumb(img, 'fail'); return;
    }
    // Grid sudah berganti: fetch poster ini tetap sukses, hitung ok
    // (dulu sukses yang lepas DOM hilang sedangkan gagal tetap
    // terhitung, jadi rasio thumbnail bias ke gagal).
    if (!img.isConnected) { markThumb(img, 'ok'); return; }
    img.onload = () => markThumb(img, 'ok');
    img.onerror = () => markThumb(img, 'fail');
    img.src = blobUrl;
    if (img.complete && img.naturalWidth) markThumb(img, 'ok');
  });
}
function setPoster(img, url, eager = false, provider = '') {
  img.dataset.thumbProvider = provider || activeProviderId;
  if (!url) {
    // Missing dihitung saat kartu benar-benar terlihat, sama
    // seperti ok/fail: dulu semua missing terhitung di muka
    // sedangkan ok hanya yang sempat dimuat (bias denominator).
    img.dataset.thumbHost = '-';
    img.dataset.thumbMissing = '1';
    if (eager || !posterObserver) markThumb(img, 'missing');
    else posterObserver.observe(img);
    return;
  }
  try { img.dataset.thumbHost = new URL(url, location.origin).hostname; }
  catch { img.dataset.thumbHost = '-'; }
  if (isPrivateUrl(url)) { markThumb(img, 'fail'); return; }
  try {
    const parsed = new URL(url, location.origin);
    if (parsed.origin === location.origin && !parsed.pathname.startsWith('//')) {
      img.onload = () => markThumb(img, 'ok');
      img.onerror = () => markThumb(img, 'fail');
      img.src = parsed.pathname + parsed.search;
      return;
    }
  } catch { markThumb(img, 'fail'); return; }
  img.dataset.posterUrl = url;
  if (eager || !posterObserver) loadPoster(img);
  else posterObserver.observe(img);
}
const safeStorage = {
  get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* abaikan */ } },
  remove(k) { try { sessionStorage.removeItem(k); } catch { /* abaikan */ } },
};
const loginScreen = $('login-screen');
const appScreen = $('app-screen');
const player = $('player');

let ws = null;
let myName = '';
let unreadChat = 0;
let roomCode = '';
let hls = null;
let dash = null;
let applyingRemote = false;
let currentUrl = '';
let currentTitle = '';
let amHost = false;
// URL yang sudah disiarkan sebagai state room (sync url terkirim).
// Heartbeat/play/pause/seek/caption hanya untuk URL ini: attempt
// film baru yang masih memuat tidak boleh membocorkan posisinya
// ke state film lama di server.
let hostSyncedUrl = '';
let myId = '';
let hostId = '';
let lastAnchorAt = 0;
let hostSince = 0;
let lastAnchorPos = -1;
let lastAnchorServerTime = 0;
// Offset jam klien->server dari ping/pong (sampel RTT terkecil).
let clockOffsetMs = 0;
let bestRttMs = Infinity;
function serverNow() { return Date.now() + clockOffsetMs; }
function anchorAgeSec(state) {
  if (!state || !state.serverTime) return 0;
  return Math.max(0, (serverNow() - Number(state.serverTime)) / 1000 || 0);
}
const isStaleAnchor = (state) =>
  Boolean(state && state.playing && anchorAgeSec(state) > 15);
function targetPosition(state, capDuration = 0) {
  if (!state || typeof state !== 'object') return 0;
  const base = Math.max(0, Number(state.position) || 0);
  if (!state.playing || !state.serverTime) return base;
  // Anchor host tiap 5 detik: ekstrapolasi lebih dari 15 detik berarti
  // anchor basi (host suspend/putus), jangan kejar sampai akhir film.
  // Durasi player hanya dipakai pemanggil yang yakin filmnya sama,
  // bukan durasi film lama yang masih termuat.
  const elapsed = Math.min(15, anchorAgeSec(state));
  const duration = Number(state.duration) || capDuration || 0;
  const target = base + elapsed;
  return duration > 0 ? Math.min(target, duration) : target;
}
// Koreksi drift: >2 detik seek, 0,3-2 detik playbackRate halus,
// di bawah 0,3 detik kecepatan normal.
function correctDrift(state, allowSeek = true) {
  if (!amHost && state && state.playing && state.serverTime) {
    // Host buffering: posisi anchor beku tapi serverTime maju ->
    // jeda penonton, jangan seek mundur berulang tiap anchor.
    if (Math.abs((Number(state.position)||0) - lastAnchorPos) < 0.01 &&
        state.serverTime - lastAnchorServerTime > 4000) {
      player.playbackRate = 1; if (!player.paused) player.pause(); return;
    }
    if (Math.abs((Number(state.position)||0) - lastAnchorPos) >= 0.01) {
      lastAnchorPos = Number(state.position)||0;
      lastAnchorServerTime = state.serverTime;
    }
  }
  if (!state || player.readyState < 1) return;
  if (!amHost && isStaleAnchor(state) && !hostStale()) {
    // Anchor basi: berhenti rapi, jangan seek mundur berulang.
    player.playbackRate = 1;
    if (!player.paused) player.pause();
    return;
  }
  const cap = Number.isFinite(player.duration) ? player.duration : 0;
  const drift = targetPosition(state, cap) - (player.currentTime || 0);
  if (allowSeek && Math.abs(drift) > 2) {
    player.currentTime = targetPosition(state, cap);
    player.playbackRate = 1;
  } else if (state.playing && Math.abs(drift) > 0.3) {
    player.playbackRate = drift > 0 ? 1.05 : 0.95;
  } else {
    player.playbackRate = 1;
  }
}
function sendPing() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ping', t0: Date.now() }));
  }
}
let applySeq = 0;
let browseSeq = 0;
let detailSeq = 0;
let sourcesSeq = 0;
let attemptCleanup = null;
// Attempt pending = film lokal belum tersinkron ke room. Membuka
// detail/ganti provider/ganti sumber di tengahnya wajib menghentikan
// playback lokal itu, bukan membiarkannya jalan tanpa wasit.
function cancelPendingAttempt() {
  if (!attemptCleanup) return false;
  attemptCleanup();
  player.pause();
  player.playbackRate = 1;
  stopEngines();
  player.removeAttribute('src');
  player.load();
  hostSyncedUrl = '';
  document.body.classList.remove('playing');
  return true;
}
let applyingToken = 0;
function holdRemote(ms) {
  applyingRemote = true;
  const token = ++applyingToken;
  setTimeout(() => { if (token === applyingToken) applyingRemote = false; }, ms);
}

const params = new URLSearchParams(location.search);
if (params.get('room')) $('room-input').value = params.get('room').toUpperCase();
else { try { $('room-input').value = localStore.get('csweb-room') || ''; } catch { /* abaikan */ } }
try { $('name-input').value = localStore.get('csweb-name') || ''; } catch { /* abaikan */ }

function randomRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

$('create-room').addEventListener('click', () => {
  $('room-input').value = randomRoomCode();
  joinRoom();
});
$('join-room').addEventListener('click', joinRoom);
$('room-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
$('name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });

let joining = false;
let reconnects = 0;
let joinedOnce = false;
let roomToken = '';
let resumeKey = '';
let currentAdult = false;
let resumeArmedKey = '';
let episodeContext = null;
let autoNextTimer = null;
function cancelAutoNext(clearContext = false) {
  clearInterval(autoNextTimer);
  autoNextTimer = null;
  if (clearContext) episodeContext = null;
}
const ADULT_HISTORY_RE =
  /hentai|porn|erotic|ecchi|uncensored|vivamax|ullu|\bjav\b/i;
function cleanHistoryList(list) {
  return (Array.isArray(list) ? list : []).filter((x) => x &&
    x.detailPath && x.title && !x.adult &&
    !ADULT_HISTORY_RE.test(`${x.title} ${x.genre || ''}`));
}
function saveHistory(item) {
  if (item && item.adult) return; // riwayat 18+ tidak disimpan
  try {
    const list = cleanHistoryList(JSON.parse(localStore.get('history') || '[]'))
      .filter((x) => !(x.detailPath === item.detailPath &&
        (x.provider || 'moviebox') === (item.provider || 'moviebox')));
    list.unshift(item);
    localStore.set('history', JSON.stringify(list.slice(0, 12)));
  } catch { /* abaikan */ }
  renderHistory();
}
function renderHistory() {
  const grid = $('history-grid');
  if (!grid) return;
  let list = [];
  try { list = JSON.parse(localStore.get('history') || '[]'); } catch { list = []; }
  const rawCount = Array.isArray(list) ? list.length : 0;
  list = cleanHistoryList(list);
  if (list.length !== rawCount) {
    localStore.set('history', JSON.stringify(list));
  }
  $('history-empty').classList.toggle('hidden', Boolean(list.length));
  clearObserved(grid);
  for (const item of list) grid.appendChild(movieCard(item));
}
player.addEventListener('ended', () => {
  if (!amHost || !episodeContext) return;
  if (episodeContext.detail && episodeContext.detail.adult && !adultMode) {
    cancelAutoNext(true); return;
  }
  const { detail, se, ep, loadSources } = episodeContext;
  const episodes = detail.episodes || [];
  const index = episodes.findIndex((x) => x.se === se && x.ep === ep);
  const next = index >= 0 ? episodes[index + 1] : null;
  if (!next) return;
  let left = 10;
  $('now-playing').textContent = `Episode berikutnya (${next.name}) dalam ${left} detik…`;
  clearInterval(autoNextTimer);
  autoNextTimer = setInterval(() => {
    left--;
    if (left > 0) {
      $('now-playing').textContent = `Episode berikutnya (${next.name}) dalam ${left} detik…`;
      return;
    }
    cancelAutoNext();
    if (detail.adult && !adultMode) { episodeContext = null; return; }
    loadSources(next.se, next.ep, next.name, true);
  }, 1000);
});
let resumeSavedAt = 0;
player.addEventListener('timeupdate', () => {
  // Hanya tulis resume untuk sumber yang metadata-nya sudah siap;
  // video lama yang masih jalan tidak menimpa kunci film baru.
  if (!resumeKey || resumeKey !== resumeArmedKey || currentAdult ||
      player.readyState < 1 || Date.now() - resumeSavedAt < 5000) return;
  resumeSavedAt = Date.now();
  const pos = player.currentTime || 0;
  const dur = player.duration || 0;
  if (pos > 10 && (!dur || pos < dur - 30)) {
    if (localStore.get(resumeKey) === null) pruneResumeKeys(resumeKey);
    localStore.set(resumeKey, String(Math.floor(pos)));
  } else if (dur && pos >= dur - 30) {
    localStore.remove(resumeKey);
  }
});
const roomHeaders = () => ({ 'Content-Type': 'application/json',
  'x-room-token': roomToken });
function joinRoom() {
  if (joining) return;
  joining = true;
  setTimeout(() => { joining = false; }, 3000);
  myName = $('name-input').value.trim().slice(0, 32);
  roomCode = $('room-input').value.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!myName || roomCode.length < 4) {
    $('login-error').textContent = 'Isi nama dan kode room (min. 4 karakter) dulu ya.';
    return;
  }
  $('login-error').textContent = '';
  safeStorage.remove('csweb-no-auto'); localStore.remove('csweb-no-auto');
  localStore.set('csweb-name', myName); localStore.set('csweb-room', roomCode);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (ws) { try { ws.close(); } catch { /* abaikan */ } }
  const socket = new WebSocket(`${proto}//${location.host}/ws`);
  ws = socket;
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ type: 'join', name: myName, room: roomCode, adultMode: typeof adultMode !== 'undefined' && adultMode }));
  });
  socket.addEventListener('message', (event) => {
    if (socket !== ws) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (msg.type === 'error') {
      msg.error = typeof msg.error === 'string' ? msg.error : 'kesalahan server';
      $('login-error').textContent = msg.error;
      if (!appScreen.classList.contains('hidden')) {
        renderChat({ system: true, text: `Gagal menyambung lagi: ${msg.error} Muat ulang halaman ya.` });
      }
      reconnects = 99;
      socket.close();
    } else if (msg.type === 'pong') {
      if (!Number.isFinite(msg.t0) || !Number.isFinite(msg.serverTime)) return;
      const t1 = Date.now();
      const rtt = t1 - msg.t0;
      if (rtt >= 0 && rtt < bestRttMs) {
        bestRttMs = rtt;
        clockOffsetMs = msg.serverTime - (msg.t0 + t1) / 2;
      }
    } else if (msg.type === 'joined') {
      roomToken = msg.roomToken || '';
      const client = window.Providers && window.Providers.get('moviebox');
      if (client && client.setRoomToken) client.setRoomToken(roomToken);
      reconnects = 0;
      myId = msg.id || '';
      hostId = msg.hostId || ''; hostSince = Date.now();
      // Reconnect: peran host dihitung ulang dari server, bukan sisa
      // sebelum putus (host bisa sudah berganti/promosi berubah).
      amHost = Boolean(hostId && hostId === myId);
      hostSyncedUrl = amHost && currentUrl && msg.state &&
        msg.state.url === currentUrl ? currentUrl : '';
      const stopPending = pendingStopSync && msg.state &&
        msg.state.url && hostId === myId;
      pendingStopSync = false;
      if (stopPending) sendSync('stop');
      bestRttMs = Infinity;
      sendPing();
      loginScreen.classList.add('hidden');
      appScreen.classList.remove('hidden');
      $('room-code').textContent = typeof msg.room === 'string' ? msg.room : roomCode;
      history.replaceState(null, '', `?room=${encodeURIComponent(msg.room || roomCode)}`);
      renderMembers(msg.members);
      $('chat-log').innerHTML = '';
      (Array.isArray(msg.chat) ? msg.chat : []).forEach((m) => renderChat(m, true));
      // Stop tertunda sudah dikirim: jangan muat lagi film lama.
      if (!stopPending) {
        const st = msg.state && typeof msg.state === 'object' ? msg.state : null;
        if (st && !st.url && currentUrl && joinedOnce && hostId === myId) {
          // Room baru sesudah deploy/blip: film host lokal jangan
          // dihentikan state kosong; siarkan ulang sebagai host.
          amHost = true;
          if (hostSyncedUrl === currentUrl || currentTitle) {
            sendSync('url', { url: currentUrl, title: currentTitle,
              playing: !player.paused, position: player.currentTime || 0,
              meta: lastSyncMeta || undefined });
          }
        } else applyState(st);
      }
      if (!joinedOnce) loadProviders().then(loadSections);
      joinedOnce = true;
      $('chat-toggle').classList.remove('hidden');
    } else if (msg.type === 'members') {
      renderMembers(msg.members);
      if (msg.hostId) {
        hostId = msg.hostId; hostSince = Date.now();
        // Host lama keluar: yang dipromosikan adalah host room
        // walau tidak sedang memutar film lokal (currentUrl kosong):
        // ia tetap bisa stop membersihkan state room. Heartbeat
        // tetap hanya untuk film tersinkron (hostSyncedUrl).
        if (hostId === myId) {
          amHost = true;
          // Attempt film baru yang belum disiarkan (attemptCleanup
          // masih ada) tidak boleh dianggap sudah tersinkron hanya
          // karena ada anggota masuk/keluar.
          if (currentUrl && !attemptCleanup) hostSyncedUrl = currentUrl;
        } else { amHost = false; hostSyncedUrl = ''; }
      }
    } else if (msg.type === 'chat') {
      renderChat(msg.message);
    } else if (msg.type === 'sync') {
      if (typeof msg.hostId === 'string' && msg.hostId) {
        hostId = msg.hostId; hostSince = Date.now();
        amHost = hostId === myId;
      }
      applyState(msg.state && typeof msg.state === 'object' ? msg.state : null,
        typeof msg.action === 'string' ? msg.action : '');
    }
  });
  socket.addEventListener('close', () => {
    if (socket !== ws) return;
    if (!appScreen.classList.contains('hidden') && reconnects >= 5 && reconnects < 99) {
      renderChat({ system: true, text: 'Gagal menyambung lagi. Muat ulang halaman ya.' });
      reconnects = 99;
    } else if (!appScreen.classList.contains('hidden') && reconnects < 5) {
      reconnects += 1;
      renderChat({ system: true, text: 'Koneksi putus, menyambung lagi otomatis...' });
      joining = false;
      setTimeout(joinRoom, 2000 * reconnects);
    }
  });
}

$('leave-room').addEventListener('click', () => {
  localStore.set('csweb-no-auto', '1'); safeStorage.set('csweb-no-auto', '1');
  location.href = location.pathname;
});
$('copy-invite').addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomCode)}`;
  try {
    await navigator.clipboard.writeText(link);
    $('copy-invite').textContent = 'Undangan tersalin ✓';
    setTimeout(() => { $('copy-invite').textContent = 'Salin undangan'; }, 2000);
  } catch {
    prompt('Salin link undangan ini:', link);
  }
});

function renderMembers(members) {
  const list = (Array.isArray(members) ? members : [])
    .filter((m) => typeof m === 'string');
  $('members').textContent = `👥 ${list.join(', ')}`;
}

function renderChat(message, history = false) {
  if (!message || typeof message !== 'object' ||
      typeof message.text !== 'string') return;
  if (!message.system && typeof message.name !== 'string') return;
  message = { ...message, text: message.text.slice(0, 500),
    name: typeof message.name === 'string' ? message.name.slice(0, 32) : message.name };
  const div = document.createElement('div');
  div.className = 'chat-msg' + (message.system ? ' system' : '');
  if (message.system) {
    div.textContent = message.text;
  } else {
    const name = document.createElement('b');
    name.textContent = message.name + ': ';
    div.append(name, document.createTextNode(message.text));
  }
  if (!history && !message.system && danmakuOn && document.body.classList.contains('playing') &&
      $('danmaku').childElementCount < 12 &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const fly = document.createElement('div');
    fly.className = 'danmaku-msg';
    fly.textContent = `${message.name}: ${message.text}`;
    fly.style.top = `${8 + Math.random() * 70}%`;
    $('danmaku').appendChild(fly);
    setTimeout(() => fly.remove(), 9000);
  }
  const log = $('chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  log.appendChild(div);
  while (log.childElementCount > 200) log.firstElementChild.remove();
  if (history || nearBottom) log.scrollTop = log.scrollHeight;
  if (!history && !message.system && message.name !== myName &&
      !document.body.classList.contains('chat-open') &&
      !document.body.classList.contains('playing')) {
    unreadChat += 1;
    $('chat-toggle').textContent = `💬 Chat (${unreadChat})`;
  }
}

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'chat', text }));
  $('chat-input').value = '';
});

let stopSyncToken = 0;
// Generasi retry terpisah per aksi: heartbeat anchor/play/pause/seek
// tidak boleh membatalkan retry url/caption, caption tidak boleh
// membatalkan retry url, stop membatalkan keduanya.
let urlSyncGen = 0;
let captionSyncGen = 0;
let lastSyncMeta = null;
let viewerOptOutKey = '';
let pendingStopSync = false;
function sendSync(action, extra = {}) {
  let gen = 0;
  if (action === 'url') { gen = ++urlSyncGen; captionSyncGen++; }
  else if (action === 'caption') gen = ++captionSyncGen;
  else if (action === 'stop') { urlSyncGen++; captionSyncGen++; }
  if (action === 'url' && extra.meta) lastSyncMeta = extra.meta;
  if (action === 'url') { stopSyncToken++; pendingStopSync = false; }
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    // Stop saat putus tidak hilang: dikirim sesudah reconnect bila
    // state lama masih jalan dan kita masih host-nya.
    if (action === 'stop') pendingStopSync = true;
    return;
  }
  const payload = JSON.stringify({
    type: 'sync', action, position: player.currentTime || 0,
    playing: !player.paused, ...extra,
  });
  ws.send(payload);
  if (action === 'url' || action === 'caption') {
    // Rate-limit server bisa menelan sync cepat tanpa kabar:
    // kirim ulang sekali sesudah jendela limit lewat.
    setTimeout(() => {
      // Hanya aksi sejenis/stop yang membatalkan retry basi ini;
      // heartbeat anchor di antaranya tidak ikut membatalkan.
      const current = action === 'url' ? urlSyncGen : captionSyncGen;
      if (gen === current && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }, 700);
  }
  if (action === 'stop') {
    // Stop bisa tertelan rate-limit server (play/pause sesaat
    // sebelumnya): kirim ulang sekali, batal bila film baru mulai.
    const token = ++stopSyncToken;
    setTimeout(() => {
      if (token === stopSyncToken && ws &&
          ws.readyState === WebSocket.OPEN && !currentUrl) {
        ws.send(JSON.stringify({ type: 'sync', action: 'stop',
          position: 0, playing: false }));
      }
    }, 350);
  }
}


let playerErrorHandler = null;
let videoLoadSeq = 0;
let videoMetadataSeq = 0;
player.addEventListener('loadedmetadata', () => {
  videoMetadataSeq = videoLoadSeq;
});
let lastEngineError = '';
function stopEngines() {
  if (hls) { hls.destroy(); hls = null; }
  if (dash) { dash.reset(); dash = null; }
}
function loadVideo(url, extHint = '', autoplay = true) {
  // Semua putar lewat proksi server: URL luar ditolak di sini juga.
  let proxyPath = '';
  try {
    const parsed = new URL(url, location.origin);
    if (parsed.origin === location.origin &&
        /^\/api\/stream\/[A-Za-z0-9_-]+/.test(parsed.pathname)) {
      proxyPath = parsed.pathname;
    }
  } catch { /* ditolak di bawah */ }
  if (!proxyPath) {
    $('now-playing').textContent = 'URL ditolak: bukan proksi server.';
    return false;
  }
  url = proxyPath;
  $('player-box').classList.remove('hidden');
  if (url === currentUrl && player.readyState >= 1) return 'same';
  currentUrl = url;
  videoLoadSeq++;
  stopEngines();
  const ext = String(extHint || '').toLowerCase().replace(/^\./, '');
  if ((/\.m3u8($|\?)/i.test(url) || ext === 'm3u8' || ext === 'hls') &&
      window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.on(Hls.Events.ERROR, (event, data) => {
      lastEngineError = `hls:${data && data.type}:${data && data.details}`;
      if (data && data.fatal && playerErrorHandler) playerErrorHandler();
    });
    hls.loadSource(url);
    hls.attachMedia(player);
  } else if ((/\.mpd($|\?)/i.test(url) || ext === 'mpd' || ext === 'dash') && window.dashjs) {
    // DASH (sumber hevc MovieBox): dash.js + MSE browser.
    dash = dashjs.MediaPlayer().create();
    dash.updateSettings({ streaming: {
      buffer: { bufferTimeAtTopQuality: 30, bufferTimeAtTopQualityLongForm: 60 },
      retryAttempts: { MPD: 3, MediaSegment: 3, InitializationSegment: 3 },
    } });
    dash.on(dashjs.MediaPlayer.events.ERROR, (e) => {
      lastEngineError = `dash:${e && e.error}:${(e && e.event && e.event.message) || ''}`.slice(0, 200);
      if (playerErrorHandler) playerErrorHandler();
    });
    dash.initialize(player, url, autoplay);
    if (!autoplay) player.pause();
  } else {
    player.src = url;
  }
  return true;
}

let captionBlobUrl = '';
let captionSeq = 0;
let appliedCaptionUrl = '__none__';
const captionFailures = new Map(); // url -> {count, until}
function clearCaptionTracks() {
  for (const track of [...player.querySelectorAll('track')]) track.remove();
  if (captionBlobUrl) { URL.revokeObjectURL(captionBlobUrl); captionBlobUrl = ''; }
}
async function readTextCapped(response, cap) {
  const declared = Number(response.headers.get('content-length')) || 0;
  if (declared > cap) {
    if (response.body) response.body.cancel().catch(() => {});
    throw new Error('subtitle terlalu besar');
  }
  if (!response.body || !response.body.getReader) {
    const text = await response.text();
    if (text.length > cap) throw new Error('subtitle terlalu besar');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      reader.cancel().catch(() => {});
      throw new Error('subtitle terlalu besar');
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) { buf.set(chunk, off); off += chunk.length; }
  return new TextDecoder().decode(buf);
}
const captionInFlight = new Set();
async function applyCaption(caption) {
  const url = (caption && caption.url) || '';
  if (url === appliedCaptionUrl) return;
  if (url && captionInFlight.has(url)) return;
  if (url) captionInFlight.add(url);
  // Naikkan seq + hapus track lama DULU, juga saat backoff, supaya
  // subtitle film lama tidak tampil dan request lama tidak menang.
  const seq = ++captionSeq;
  clearCaptionTracks();
  appliedCaptionUrl = '__none__';
  const failed = captionFailures.get(url);
  if (url && failed && Date.now() < failed.until) { captionInFlight.delete(url); return; } // backoff
  if (!caption || !caption.url) { appliedCaptionUrl = ''; return; }
  try {
    // Lewat proksi server: CDN subtitle belum tentu mengizinkan CORS.
    const registered = await fetch('/api/movie/register-source', {
      method: 'POST', headers: roomHeaders(),
      body: JSON.stringify({ url: caption.url }),
    }).then((r) => r.json());
    if (seq !== captionSeq) { captionInFlight.delete(url); return; }
    if (!registered.url) throw new Error(registered.error || 'subtitle gagal');
    const response = await fetch(registered.url, { signal: AbortSignal.timeout(15000) });
    if (seq !== captionSeq) { captionInFlight.delete(url); return; }
    if (!response.ok) throw new Error(`subtitle ${response.status}`);
    let text = await readTextCapped(response, 2 * 1024 * 1024);
    if (seq !== captionSeq) { captionInFlight.delete(url); return; }
    if (!/^WEBVTT/.test(text.trim())) {
      // SRT -> WebVTT
      text = 'WEBVTT\n\n' + text.replace(/\r+/g, '')
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    }
    captionBlobUrl = URL.createObjectURL(
      new Blob([text], { type: 'text/vtt' }));
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = caption.lang || 'Subtitle';
    track.srclang = /indo/i.test(caption.lang || '') ? 'id' : 'en';
    track.src = captionBlobUrl;
    track.default = true;
    player.appendChild(track);
    if (player.textTracks[0]) player.textTracks[0].mode = 'showing';
    // Hanya tandai terpasang sesudah benar-benar berhasil, supaya
    // anchor berikutnya boleh mencoba lagi bila tadi gagal.
    captionFailures.delete(url);
    captionInFlight.delete(url);
    if (seq === captionSeq) appliedCaptionUrl = url;
  } catch {
    captionInFlight.delete(url);
    if (seq === captionSeq) {
      appliedCaptionUrl = '__none__';
      const count = ((captionFailures.get(url) || {}).count || 0) + 1;
      captionFailures.set(url, { count,
        until: Date.now() + Math.min(300000, 30000 * 2 ** (count - 1)) });
      while (captionFailures.size > 50) {
        captionFailures.delete(captionFailures.keys().next().value);
      }
    }
  }
}
function selectedCaption() {
  const sel = $('subtitle-select');
  const opt = sel && sel.selectedOptions[0];
  return opt && opt.value ? { lang: opt.textContent, url: opt.value } : null;
}

// Pilihan kualitas di dalam player ala YouTube: tombol gear di pojok
// player membuka menu overlay di dalam player-wrap (ikut fullscreen).
function closeQualityMenu() {
  const menu = $('player-quality-menu');
  const gear = $('player-quality');
  if (menu) {
    const hadFocus = menu.contains(document.activeElement);
    menu.classList.add('hidden');
    if (hadFocus && gear) gear.focus({ preventScroll: true });
  }
  if (gear) gear.setAttribute('aria-expanded', 'false');
}
function clearPlayerSources() {
  closeQualityMenu();
  const list = $('player-quality-list');
  if (list) list.innerHTML = '';
  const gear = $('player-quality');
  if (gear) { gear.classList.add('hidden'); gear.textContent = '⚙'; }
}
function renderPlayerQuality(labels, onPick) {
  const list = $('player-quality-list');
  const gear = $('player-quality');
  if (!list || !gear) return;
  list.innerHTML = '';
  labels.forEach((label, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', 'false');
    btn.textContent = label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeQualityMenu();
      onPick(index);
    });
    list.appendChild(btn);
  });
  gear.classList.toggle('hidden', !labels.length);
}
function markPlayerQuality(index, quality) {
  const list = $('player-quality-list');
  if (list) [...list.children].forEach((btn, i) => {
    btn.classList.toggle('active', i === index);
    btn.setAttribute('aria-checked', String(i === index));
  });
  const gear = $('player-quality');
  if (gear) gear.textContent = quality ? `⚙ ${quality}p` : '⚙';
}
let lastRemoteState = null;
let lastRemoteCaptionKey = '__init__';
let localCaptionOverride = false;
let currentStateKey = '';
let failedStateKey = '';
function stateKeyOf(state) {
  if (!state) return '';
  const m = state.meta;
  if (m && (m.id || m.detailPath)) {
    return [m.id, m.detailPath, m.se, m.ep, m.label, m.quality, m.mode, state.url].join('|');
  }
  return state.url || state.title || '';
}
function applyRemoteCaption(state) {
  const meta = state.meta || {};
  const key = `${meta.captionUrl || ''}|${meta.captionLang || ''}`;
  if (key !== lastRemoteCaptionKey) {
    // Caption host benar-benar berubah: pilihan lokal penonton
    // (CC mati/ganti sendiri) kalah, ini memang perintah baru.
    lastRemoteCaptionKey = key;
    localCaptionOverride = false;
  } else if (localCaptionOverride) {
    // Anchor berulang bukan perintah caption baru: CC pilihan
    // penonton sendiri tidak ditimpa tiap 5 detik.
    return;
  }
  const sel = $('subtitle-select');
  if (sel) {
    sel.innerHTML = '<option value="">Mati</option>';
    if (meta.captionUrl) {
      const opt = document.createElement('option');
      opt.value = meta.captionUrl;
      opt.textContent = meta.captionLang || 'Subtitle';
      opt.dataset.lang = meta.captionLang || '';
      sel.appendChild(opt);
      sel.value = meta.captionUrl;
      sel.dataset.prev = meta.captionUrl;
    }
  }
  applyCaption(meta.captionUrl
    ? { lang: meta.captionLang || '', url: meta.captionUrl } : null);
}
async function applyState(state, action = '') {
  if (!state) return;
  if (state.url) lastAnchorAt = Date.now();
  if (!state.url) {
    cancelAutoNext(true); sourcesSeq++; detailSeq++;
    const ss=$('subtitle-select'); if(ss){ss.innerHTML='';}
    applySeq++;
    if (attemptCleanup) attemptCleanup();
    stopEngines();
    applyCaption(null);
    player.pause();
    player.removeAttribute('src');
    player.load();
    currentUrl = '';
    currentTitle = '';
    currentAdult = false;
    amHost = Boolean(hostId && hostId === myId); hostSyncedUrl = '';
    lastRemoteCaptionKey = '__init__'; localCaptionOverride = false;
    currentStateKey = '';
    failedStateKey = '';
    resumeKey = '';
    resumeArmedKey = '';
    lastRemoteState = null;
    document.body.classList.remove('playing');
    clearPlayerSources();
    $('player-box').classList.add('hidden');
    return;
  }
  if ((state.meta && state.meta.adult && !adultMode) ||
      (!state.url && state.title === '[18+]')) {
    cancelAutoNext(true); sourcesSeq++; detailSeq++;
    // Host memutar 18+, penonton mode normal tidak ikut memuatnya,
    // dan attempt lokal lama tidak boleh merebut room sesudahnya.
    applySeq++;
    if (attemptCleanup) attemptCleanup();
    stopEngines(); applyCaption(null); player.pause();
    player.removeAttribute('src'); player.load();
    currentUrl = ''; currentTitle = ''; currentAdult = false;
    // Host promosi tanpa film lokal tetap host: tombol Berhenti
    // bisa membersihkan state 18+ room ini.
    amHost = Boolean(hostId && hostId === myId); hostSyncedUrl = '';
    lastRemoteCaptionKey = '__init__'; localCaptionOverride = false;
    currentStateKey = ''; clearPlayerSources();
    document.body.classList.remove('playing');
    lastRemoteState = state;
    $('now-playing').textContent =
      'Host sedang memutar konten 18+. Nyalakan Mode 18+ di sidebar kalau mau ikut nonton.';
    return;
  }
  const incomingKey = stateKeyOf(state);
  if (viewerOptOutKey && incomingKey === viewerOptOutKey && hostId !== myId && action !== 'url') return;
  if (action === 'url') viewerOptOutKey = '';
  // Anchor berulang untuk film yang gagal resolve tidak dicoba terus;
  // sync url baru (host retry) tetap dimuat walau judulnya sama.
  if (!currentUrl && failedStateKey && incomingKey === failedStateKey &&
      action === 'anchor') {
    lastRemoteState = state;
    return;
  }
  const seq = ++applySeq;
  lastRemoteState = state;
  // Detak posisi film yang sama: luruskan saja, jangan ambil sumber ulang.
  if (currentUrl && incomingKey && incomingKey === currentStateKey) {
    // Film sama tapi peran bisa berubah (promosi/reconnect).
    amHost = Boolean(hostId && hostId === myId);
    hostSyncedUrl = amHost ? currentUrl : '';
    if (state.meta) applyRemoteCaption(state);
    holdRemote(600);
    correctDrift(state);
    if (isStaleAnchor(state)) {
      if (!player.paused) player.pause();
    } else if (state.playing && player.paused) {
      player.play().then(() => $('sync-play').classList.add('hidden'))
        .catch(() => $('sync-play').classList.remove('hidden'));
    } else if (!state.playing && !player.paused) player.pause();
    return;
  }
  // Biasanya penonton (hostId orang lain); bila kita yang
  // dipromosikan jadi host film ini, heartbeat harus jalan.
  amHost = Boolean(hostId && hostId === myId);
  hostSyncedUrl = amHost ? state.url : '';
  if (!amHost) { cancelAutoNext(true); sourcesSeq++; detailSeq++; }
  lastRemoteCaptionKey = '__init__'; localCaptionOverride = false;
  clearPlayerSources(); // penonton ikut sumber host, bukan tombol lokal lama
  currentAdult = Boolean(state.meta && state.meta.adult);
  resumeKey = ''; resumeArmedKey = ''; // film host bukan resume penonton
  if (attemptCleanup) attemptCleanup();
  holdRemote(15000);
  playerErrorHandler = () => {
    if (seq !== applySeq) return;
    failedStateKey = incomingKey; currentUrl = '';
    stopEngines();
    document.body.classList.remove('playing');
    $('now-playing').textContent =
      'Sumber host gagal diputar di browser ini. Tunggu host ganti sumber.';
  };
  player.onerror = () => { if (player.error) playerErrorHandler(); };
  if (isPrivateUrl(state.url)) {
    failedStateKey = incomingKey;
    $('now-playing').textContent = 'URL host ditolak: alamat lokal/privat.';
    return;
  }
  failedStateKey = '';
  currentStateKey = incomingKey;
  const changed = loadVideo(state.url,
    (state.meta && (state.meta.ext || state.meta.kind)) || '',
    Boolean(state.playing));
  if (state.meta) applyRemoteCaption(state);
  currentTitle = state.title || '';
  $('now-playing').textContent = state.by
    ? `Diputar ${state.by}: ${state.title}`
    : `Diputar buat room: ${state.title}`;
  const seekTo = () => {
    if (seq !== applySeq) return;
    if (Math.abs((player.currentTime || 0) - targetPosition(state)) > 0.3) {
      player.currentTime = targetPosition(state);
    }
    player.playbackRate = 1;
    document.body.classList.add('playing');
    if (state.playing && !isStaleAnchor(state)) {
      player.play().then(() => $('sync-play').classList.add('hidden'))
        .catch(() => $('sync-play').classList.remove('hidden'));
    } else player.pause();
    holdRemote(600);
  };
  // Sumber baru: readyState bisa sisa video lama, wajib tunggu
  // loadedmetadata milik sumber ini sebelum seek/play.
  if (changed === 'same' && player.readyState >= 1) seekTo();
  else player.addEventListener('loadedmetadata', seekTo, { once: true });
}

// Wasit: hanya host yang menggerakkan room. Penonton pause/seek
// lokal tidak disiarkan (server juga menolak anchor non-host).
let seekSyncTimer = null;
let lastSeekSyncAt = 0;
function sendSeekSync(originUrl = currentUrl, originKey = currentStateKey) {
  const wait = 500 - (Date.now() - lastSeekSyncAt);
  if (wait > 0) {
    clearTimeout(seekSyncTimer);
    seekSyncTimer = setTimeout(
      () => sendSeekSync(originUrl, originKey), wait);
    return;
  }
  lastSeekSyncAt = Date.now();
  // Trailing seek hanya untuk film asal seek itu, bukan film baru.
  if (currentUrl && amHost && currentUrl === hostSyncedUrl &&
      currentUrl === originUrl &&
      currentStateKey === originKey) sendSync('seek');
}
player.addEventListener('play', () => {
  if (!applyingRemote && amHost) cancelAutoNext();
  if (!applyingRemote && currentUrl && amHost &&
      currentUrl === hostSyncedUrl) sendSync('play');
});
player.addEventListener('pause', () => {
  if (!applyingRemote && currentUrl && amHost &&
      currentUrl === hostSyncedUrl) sendSync('pause');
});
player.addEventListener('seeked', () => {
  if (!applyingRemote && amHost) cancelAutoNext();
  if (!applyingRemote && currentUrl && amHost) sendSeekSync();
});


// ---------------------------------------------------------- menu & film

let browseMode = { kind: 'section', key: '', name: 'Trending', page: 1,
  providerId: activeProviderId };
let sectionsSeq = 0;
let browseSeen = new Set();
// Kategori terakhir per sumber+mode, supaya refresh balik ke kategori
// yang sama (bukan selalu kategori pertama).
function saveBrowseCategory() {
  if (!browseMode.key) return;
  localStore.set(
    `browse:${browseMode.providerId || activeProviderId}:${browseMode.adult ? 1 : 0}`,
    JSON.stringify({ kind: browseMode.kind, key: browseMode.key }));
}
function savedBrowseCategory(providerId, adult) {
  try {
    const saved = JSON.parse(
      localStore.get(`browse:${providerId}:${adult ? 1 : 0}`) || 'null');
    if (saved && ['section', 'search'].includes(saved.kind) &&
        typeof saved.key === 'string' && saved.key && saved.key.length <= 80) {
      return saved;
    }
  } catch { /* abaikan */ }
  return null;
}

function showView(name) {
  $('browse-view').classList.toggle('hidden', name !== 'browse');
  $('history-view').classList.toggle('hidden', name !== 'history');
  $('detail-view').classList.toggle('hidden', name !== 'detail');
}
$('detail-back').addEventListener('click', () => showView('browse'));
$('history-back').addEventListener('click', () => showView('browse'));

// Sumber 18+ hanya tampil di pilihan saat Mode 18+ nyala; mode
// normal pilihan sumber bersih dari provider dewasa.
let allProviders = [];
function renderProviderOptions() {
  const sel = $('provider-select');
  if (!sel) return;
  sel.innerHTML = '';
  for (const p of allProviders) {
    if (p.adult && !adultMode) continue;
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  }
  sel.value = activeProviderId;
}

function renderAdultToggle() {
  const btn = $('toggle-adult');
  if (!btn) return;
  btn.textContent = '18+';
  btn.classList.toggle('is-on', adultMode);
  btn.setAttribute('aria-pressed', adultMode ? 'true' : 'false');
}

async function loadProviders() {
  try {
    const data = await apiFetch('/api/providers').then((r) => r.json());
    if (!data || !Array.isArray(data.providers) || !data.providers.length) {
      throw new Error('daftar sumber kosong');
    }
    const sel = $('provider-select');
    allProviders = data.providers;
    const adultIds = new Set(data.providers.filter((p) => p.adult)
      .map((p) => p.id));
    window.__adultProviderIds = adultIds;
    if (!data.providers.some((p) => p.id === activeProviderId) ||
        (!adultMode && adultIds.has(activeProviderId))) {
      activeProviderId = (data.providers.find((p) => !p.adult) || data.providers[0]).id;
      localStore.set('provider', activeProviderId);
    }
    renderProviderOptions();
    if (sel.dataset.bound) return;
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const chosen = sel.value;
      if (adultIds.has(chosen) && !adultMode) {
        if (!confirm('Sumber ini khusus 18+. Kamu sudah 18 tahun ke atas?')) {
          sel.value = activeProviderId;
          return;
        }
        adultMode = true;
        localStore.set('adult-mode', '1');
        renderAdultToggle();
      }
      activeProviderId = chosen;
      renderProviderOptions();
      localStore.set('provider', activeProviderId);
      // Auto-next episode provider lama tidak boleh jalan sesudah
      // ganti sumber.
      cancelAutoNext(true);
      episodeContext = null;
      applySeq++;
      cancelPendingAttempt();
      // Batalkan respons provider lama yang masih terbang.
      sectionsSeq++; invalidateBrowse(); detailSeq++; sourcesSeq++;
      showView('browse');
      if (adultMode) renderAdultSections(); else loadSections();
    });
  } catch { joinedOnce = false; /* coba lagi saat reconnect */ }
}

// Mode 18+ hanya tersimpan sesudah konfirmasi umur; refresh
// memulihkannya (gerbang server adult=1 tetap berlaku).
let adultMode = localStore.get('adult-mode') === '1';
if (adultMode) localStore.set('adult-mode', '1'); // tulis ulang cookie gate stream
renderAdultToggle();
// Provider dewasa layout thumbnail lebar 1 kolom + klik langsung
// putar (sama seperti XVideos).
const THUMB_PROVIDERS = new Set(['xvideos', 'xnxx', 'pornhub', 'redtube',
  'youporn', 'tube8', 'porntrex', 'sexvid']);
// Semua provider dewasa dari server wajib layout thumbnail, termasuk
// provider yang ditambah sesudah aset klien ini dimuat (daftar provider
// datang dari API, jadi klien lama bisa melihat provider baru yang
// belum ada di THUMB_PROVIDERS dan dulu jatuh ke poster tegak).
// Semua sumber memakai layout poster tegak ala MovieBox (2:3),
// termasuk provider 18+; tidak ada lagi thumbnail lebar ala YouTube.
const isThumbProvider = () => false;
const ADULT_SECTIONS = [
  ['adult:9', '🔞 Midnight'], ['hentai', '🔞 Hentai'], ['adult', '🔞 Adult'], ['erotic', '🔞 Erotic'],
  ['jav', '🔞 JAV'], ['ecchi', '🔞 Ecchi'], ['porn', '🔞 Porn'],
  ['uncensored', '🔞 Uncensored'], ['sex', '🔞 Sex'],
  ['anime hentai', '🔞 Anime Hentai'],
];
function renderAdultSections() {
  if (window.__adultProviderIds &&
      window.__adultProviderIds.has(activeProviderId)) {
    loadAdultProviderSections();
    return;
  }
  sectionsSeq++; // respons loadSections lama tidak menimpa chip 18+
  const box = $('sections');
  box.innerHTML = '';
  const savedAdult = savedBrowseCategory(activeProviderId, true);
  const chosenAdult = Math.max(0, ADULT_SECTIONS.findIndex(
    ([query]) => savedAdult && query === savedAdult.key));
  ADULT_SECTIONS.forEach(([query, name], index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = name;
    if (index === chosenAdult) btn.classList.add('active');
    btn.addEventListener('click', () => {
      box.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      browseMode = query === 'adult:9'
        ? { kind: 'section', key: query, name, page: 1,
            providerId: activeProviderId, adult: true }
        : { kind: 'search', key: query, name, page: 1,
            providerId: activeProviderId, adult: true };
      saveBrowseCategory();
      loadBrowse(false);
    });
    box.appendChild(btn);
  });
  browseMode = ADULT_SECTIONS[chosenAdult][0] === 'adult:9'
    ? { kind: 'section', key: ADULT_SECTIONS[chosenAdult][0],
        name: ADULT_SECTIONS[chosenAdult][1], page: 1,
        providerId: activeProviderId, adult: true }
    : { kind: 'search', key: ADULT_SECTIONS[chosenAdult][0],
        name: ADULT_SECTIONS[chosenAdult][1], page: 1,
        providerId: activeProviderId, adult: true };
  saveBrowseCategory();
  loadBrowse(false);
}

async function loadAdultProviderSections() {
  const providerId = activeProviderId;
  const seq = ++sectionsSeq;
  try {
    const data = await apiFetch(`${providerApi(providerId)}/sections?adult=1`)
      .then((r) => r.json());
    if (seq !== sectionsSeq || providerId !== activeProviderId || !adultMode) return;
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.sections) || !data.sections.length) {
      $('sections').innerHTML = '';
      $('browse-error').textContent = 'Menu film gagal dimuat.';
      return;
    }
    const box = $('sections');
    box.innerHTML = '';
    const saved = savedBrowseCategory(providerId, true);
    const chosen = Math.max(0, data.sections.findIndex(
      (section) => saved && section.key === saved.key));
    data.sections.forEach((section, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = section.name;
      if (index === chosen) btn.classList.add('active');
      btn.addEventListener('click', () => {
        box.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        browseMode = { kind: 'section', key: section.key, name: section.name,
          page: 1, providerId, adult: true };
        saveBrowseCategory();
        loadBrowse(false);
      });
      box.appendChild(btn);
    });
    if (!Array.isArray(data.sections) || !data.sections.length) {
      throw new Error('menu kosong');
    }
    browseMode = { kind: 'section', key: data.sections[chosen].key,
      name: data.sections[chosen].name, page: 1, providerId, adult: true };
    saveBrowseCategory();
    loadBrowse(false);
  } catch (err) {
    if (seq === sectionsSeq) {
      $('browse-error').textContent = `Menu 18+ gagal dimuat: ${err.message}`;
    }
  }
}

async function loadSections() {
  if (adultMode) { renderAdultSections(); return; }
  renderHistory();
  const providerId = activeProviderId;
  const seq = ++sectionsSeq;
  try {
    const data = await apiFetch(`${providerApi(providerId)}/sections`)
      .then((r) => r.json());
    if (seq !== sectionsSeq || providerId !== activeProviderId || adultMode) return;
    const box = $('sections');
    box.innerHTML = '';
    const saved = savedBrowseCategory(providerId, false);
    const chosen = Math.max(0, data.sections.findIndex(
      (section) => saved && section.key === saved.key));
    data.sections.forEach((section, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = section.name;
      if (index === chosen) btn.classList.add('active');
      btn.addEventListener('click', () => {
        box.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        browseMode = { kind: 'section', key: section.key, name: section.name,
          page: 1, providerId };
        saveBrowseCategory();
        loadBrowse(false);
      });
      box.appendChild(btn);
    });
    browseMode = { kind: 'section', key: data.sections[chosen].key,
      name: data.sections[chosen].name, page: 1, providerId };
    saveBrowseCategory();
    loadBrowse(false);
  } catch {
    if (seq === sectionsSeq) {
      $('browse-error').textContent = 'Menu film gagal dimuat.';
    }
  }
}

$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('search-input').value.trim();
  if (!q) return;
  // Respons sections yang masih terbang tidak boleh menimpa hasil
  // cari ini (browseMode + grid) sesudahnya.
  sectionsSeq++;
  browseMode = { kind: 'search', key: q, name: `Hasil cari: ${q}`, page: 1,
    providerId: activeProviderId, adult: adultMode };
  showView('browse');
  loadBrowse(false);
});
$('load-more').addEventListener('click', () => loadBrowse(true, true));

// Auto muat lagi saat scroll mendekati bawah (tombol tetap ada buat
// cadangan/manual). Observer menembak sebelum tombol benar-benar terlihat.
let browseLoading = false;
let browseHasMore = false;
// Membatalkan loadBrowse yang terbang wajib sekalian melepas kunci
// loading-nya: dulu browseSeq++ dari toggle/ganti provider membuat
// finally load lama tidak mereset browseLoading, dan bila sections
// berikutnya gagal sebelum loadBrowse baru, Muat lagi macet selamanya.
function invalidateBrowse() {
  browseSeq++;
  browseLoading = false;
  browseHasMore = false;
  const more = $('load-more');
  if (more) {
    more.disabled = false; more.textContent = 'Muat lagi';
    more.classList.add('hidden');
  }
}
function maybeAutoLoadMore() {
  if (!browseHasMore || browseLoading) return;
  if ($('browse-view').classList.contains('hidden')) return;
  if (document.body.classList.contains('playing')) return;
  const rect = $('load-more').getBoundingClientRect();
  if (rect.top < window.innerHeight + 600) loadBrowse(true);
}
if ('IntersectionObserver' in window) {
  new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) maybeAutoLoadMore();
  }, { rootMargin: '600px 0px' }).observe($('load-more'));
}

async function loadBrowse(append, manual = false) {
  // Auto berhenti sesudah gagal, tetapi klik manual boleh mencoba lagi.
  if (append && (browseLoading || (!browseHasMore && !manual))) return;
  if (!append) browseSeen = new Set();
  const seq = ++browseSeq;
  browseLoading = true;
  if (append) {
    $('load-more').disabled = true;
    $('load-more').textContent = 'Memuat…';
  }
  $('browse-title').textContent = browseMode.name;
  $('browse-error').textContent = '';
  // XVideos thumbnail lebar ala YouTube, provider lain poster tegak.
  $('movie-grid').classList.toggle('thumb-grid',
    isThumbProvider(browseMode.providerId || activeProviderId));
  if (!append) { clearObserved($('movie-grid')); $('movie-grid').innerHTML = '<p class="muted loading"><span class="spinner"></span>Memuat film...</p>'; }
  const page = append ? browseMode.page + 1 : browseMode.page;
  const api = providerApi(browseMode.providerId || activeProviderId);
  const url = browseMode.kind === 'search'
    ? `${api}/search?q=${encodeURIComponent(browseMode.key)}&page=${page}${browseMode.adult ? '&adult=1' : ''}`
    : `${api}/home?section=${encodeURIComponent(browseMode.key)}&page=${page}${browseMode.adult ? '&adult=1' : ''}`;
  try {
    // Katalog 18+ diambil dari browser: IP server ditolak region
    // MovieBox buat konten dewasa, IP pengguna diterima.
    const browseProviderId = browseMode.providerId || activeProviderId;
    const data = browseMode.adult && browseProviderId === 'moviebox' &&
        window.MovieBoxClient
      ? { items: browseMode.kind === 'section'
          ? await window.MovieBoxClient.adultCatalog(page)
          : await window.MovieBoxClient.adultSearch(browseMode.key, page) }
      : await (async () => {
          // Gateway sesekali balas 502 non-JSON saat instance bangun:
          // coba sekali lagi sebelum menyerah.
          for (let attempt = 0; attempt < 2; attempt++) {
            const r = await apiFetch(url);
            const text = await r.text();
            try { return JSON.parse(text); }
            catch {
              if (attempt === 1 || r.status !== 502) {
                throw new Error(`server balas ${r.status}, coba lagi ya`);
              }
              await new Promise((res) => setTimeout(res, 1500));
            }
          }
          throw new Error('server balas 502, coba lagi ya');
        })();
    if (seq !== browseSeq) return;
    if (data.error) throw new Error(data.error);
    $('movie-grid').classList.toggle('thumb-grid',
      isThumbProvider(browseMode.providerId || activeProviderId));
    if (!append) clearObserved($('movie-grid'));
    if (!(Array.isArray(data.items) && data.items.length) && !append) {
      $('movie-grid').innerHTML = browseMode.adult &&
          !['moviebox', ...THUMB_PROVIDERS].includes(browseMode.providerId || activeProviderId)
        ? '<p class="muted">Mode 18+ provider ini tidak menyediakan ' +
          'katalog dewasa. Ganti sumber ke MovieBox di sidebar.</p>'
        : '<p class="muted">Nggak ada film di sini.</p>';
    }
    browseMode.page = page;
    let added = 0;
    for (const item of (Array.isArray(data.items) ? data.items : [])) {
      const key = `${browseMode.providerId || activeProviderId}:` +
        `${item.id || item.detailPath || item.title || ''}`;
      if (browseSeen.has(key)) continue;
      browseSeen.add(key);
      $('movie-grid').appendChild(movieCard(item, browseMode.adult,
        browseMode.providerId || activeProviderId));
      added++;
    }
    browseHasMore = Array.isArray(data.items) && data.items.length >= 10 &&
      added > 0;
    $('load-more').classList.toggle('hidden', !browseHasMore);
  } catch (err) {
    if (seq !== browseSeq) return;
    if (append) browseHasMore = false; // auto berhenti, tombol buat coba lagi
    if (!append) clearObserved($('movie-grid'));
    $('browse-error').textContent = browseMode.adult &&
        !['moviebox', ...THUMB_PROVIDERS].includes(browseMode.providerId || activeProviderId)
      ? `Mode 18+ provider ${browseMode.providerId || activeProviderId} ` +
        `tidak menyediakan katalog dewasa (${err.message}). ` +
        'Ganti sumber ke MovieBox di sidebar buat Mode 18+.'
      : `Film gagal dimuat: ${err.message}`;
    $('load-more').classList.toggle('hidden', !append);
  } finally {
    if (seq === browseSeq) {
      browseLoading = false;
      $('load-more').disabled = false;
      $('load-more').textContent = 'Muat lagi';
      // Masih dekat bawah sesudah muat? Lanjut halaman berikut sendiri.
      if (append && browseHasMore) setTimeout(maybeAutoLoadMore, 50);
    }
  }
}

function movieCard(item, adult = false, providerHint = '') {
  const card = document.createElement('button');
  card.type = 'button';
  // XVideos: thumbnail 16:9 di atas, judul di bawah (ala YouTube).
  const isThumb = isThumbProvider(item.provider || providerHint);
  card.className = isThumb ? 'movie-card thumb-card' : 'movie-card';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  setPoster(img, item.poster, false, item.provider || providerHint);
  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('h3');
  title.textContent = item.title;
  const sub = document.createElement('p');
  sub.textContent = isThumb
    ? '🔞 18+'
    : [(item.adult || adult) ? '🔞 18+' : '', item.year,
      item.type === 'series' ? 'Series' : 'Film',
      item.rating ? `★ ${item.rating}` : ''].filter(Boolean).join(' · ');
  meta.append(title, sub);
  if (isThumb) {
    const wrap = document.createElement('div');
    wrap.className = 'thumb-wrap';
    wrap.appendChild(img);
    // Durasi XVideos tersimpan di year: tampil badge di thumbnail.
    if (item.year) {
      const badge = document.createElement('span');
      badge.className = 'thumb-duration';
      badge.textContent = item.year;
      wrap.appendChild(badge);
    }
    card.append(wrap, meta);
  } else {
    card.append(img, meta);
  }
  const marked = { ...item, adult: Boolean(item.adult || adult),
    provider: item.provider || providerHint || activeProviderId };
  card.addEventListener('click', () => openDetail(marked, isThumb));
  return card;
}

async function openDetail(item, directPlay = false) {
  const providerId = item.provider || activeProviderId;
  // XVideos: klik thumbnail langsung putar, tanpa halaman detail/
  // pilih sumber dulu. Provider lain alurnya tidak berubah.
  const direct = directPlay && isThumbProvider(providerId);
  // Membuka detail/judul lain membatalkan hitung mundur auto-next
  // episode yang sedang jalan.
  cancelAutoNext();
  episodeContext = null;
  applySeq++;
  cancelPendingAttempt();
  let isAdult = Boolean(item.adult ||
    (window.__adultProviderIds && window.__adultProviderIds.has(providerId)));
  if (isAdult && !adultMode) {
    $('now-playing').textContent = 'Konten 18+ hanya di Mode 18+.';
    return;
  }
  if (direct && !amHost && hostId && hostId !== myId && !hostStale()) {
    $('now-playing').textContent =
      'Kamu penonton dan host masih di room: yang ganti film host ya.';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  const seq = ++detailSeq;
  sourcesSeq++; // sumber/subtitle detail lama tidak menimpa yang baru
  clearPlayerSources(); // gear episode lama tidak bisa diputar lagi
  const oldClient = window.Providers && window.Providers.get(providerId);
  if (oldClient && oldClient.cancelSources) oldClient.cancelSources();
  const subtitleSel = $('subtitle-select');
  subtitleSel.innerHTML = '<option value="">Mati</option>';
  subtitleSel.value = '';
  delete subtitleSel.dataset.prev;
  const body = $('detail-body');
  let detail;
  if (direct) {
    // Tetap di katalog, player di atas langsung memuat sumber terbaik.
    showView('browse');
    $('player-box').classList.remove('hidden');
    $('now-playing').textContent = `Memuat ${item.title}...`;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    detail = { id: item.id, title: item.title, poster: item.poster,
      year: '', type: 'movie', rating: '', description: '',
      genre: '🔞 18+', country: '', adult: true, provider: providerId,
      detailPath: item.detailPath, episodes: [] };
  } else {
    showView('detail');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    clearObserved(body); // observer img detail lama dibersihkan dulu
    body.innerHTML = '<p class="muted loading"><span class="spinner"></span>Memuat detail...</p>';
    try {
      detail = await apiFetch(
        `${providerApi(providerId)}/detail?detailPath=${encodeURIComponent(item.detailPath)}${isAdult ? '&adult=1' : ''}`)
        .then((r) => r.json());
      if (seq !== detailSeq) return;
      if (detail.error) throw new Error(detail.error);
    } catch (err) {
      if (seq !== detailSeq) return;
      clearObserved(body);
      body.textContent = `Detail gagal dimuat: ${err.message}`;
      return;
    }
  }
  // Gabung dua arah: detail bisa menandai adult walau kartu tidak,
  // dan sesudah ini semua jalur (sumber/resume/history/sync/log)
  // memakai satu nilai yang sama.
  isAdult = Boolean(detail.adult || isAdult);
  detail.adult = isAdult;
  if (detail.adult && !adultMode) {
    $('now-playing').textContent = 'Konten 18+ hanya di Mode 18+.';
    showView('browse'); return;
  }
  if (!direct) clearObserved(body);
  if (!direct) {
  const head = document.createElement('div');
  head.className = 'detail-head';
  const img = document.createElement('img');
  img.alt = '';
  setPoster(img, detail.poster, true, detail.provider || providerId);
  const info = document.createElement('div');
  const title = document.createElement('h2');
  title.textContent = detail.title;
  const sub = document.createElement('p');
  sub.className = 'muted';
  sub.textContent = [detail.year, detail.country, detail.genre,
    detail.rating ? `★ ${detail.rating}` : ''].filter(Boolean).join(' · ');
  const desc = document.createElement('p');
  desc.textContent = detail.description;
  info.append(title, sub, desc);
  head.append(img, info);
  body.appendChild(head);
  }

  // Direct XVideos: tidak ada tombol sumber di bawah player; pilihan
  // resolusi tinggal di menu gear di dalam player. sourceBox direct
  // hanya wadah lepas (tidak masuk DOM) buat pesan loading/error.
  const sourceBox = document.createElement('div');
  if (!direct) {
    sourceBox.innerHTML = '<p class="muted">Pilih episode di bawah, sumber putarnya muncul di sini.</p>';
    body.appendChild(sourceBox);
  }
  const loadSources = async (se, ep, label, autoPlay = false) => {
    cancelAutoNext();
    applySeq++;
    cancelPendingAttempt();
    if (isAdult && !adultMode) return;
    clearPlayerSources();
    episodeContext = { detail, se, ep, loadSources };
    const seq = ++sourcesSeq;
    const sel0 = $('subtitle-select');
    sel0.innerHTML = '<option value="">Mati</option>';
    sel0.value = '';
    delete sel0.dataset.prev;
    sourceBox.innerHTML = '<p class="muted loading"><span class="spinner"></span>Mencari sumber putar...</p>';
    if (!direct) sourceBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
    try {
      const client = window.Providers && window.Providers.get(providerId);
      const data = client
        ? { sources: await client.sources(detail.id, detail.detailPath, se, ep, isAdult),
            captions: client.lastCaptions || [] }
        : await apiFetch(`${providerApi(providerId)}/sources?id=${encodeURIComponent(detail.id)}` +
            `&detailPath=${encodeURIComponent(detail.detailPath)}&se=${encodeURIComponent(se)}&ep=${encodeURIComponent(ep)}${isAdult ? '&adult=1' : ''}`)
            .then((r) => r.json());
      if (seq !== sourcesSeq) return;
      sourceBox.innerHTML = '';
      if (!Array.isArray(data.sources) || !data.sources.length) {
        sourceBox.innerHTML = '<p class="error">Sumber putar nggak ketemu buat episode ini.</p>';
        if (direct) $('now-playing').textContent =
          'Sumber putar nggak ketemu buat judul ini.';
        const diagClient = window.Providers &&
          window.Providers.get(providerId);
        if (diagClient && diagClient.lastDiag) {
          const diag = document.createElement('p');
          diag.className = 'muted';
          diag.textContent = diagClient.lastDiag;
          sourceBox.appendChild(diag);
        }
        return;
      }
      // Semua sumber lewat proksi server (keputusan Sayang): tidak ada
      // pilihan langsung, CDN melihat IP server yang sama buat semua
      // penonton. Sumber browser didaftarkan ke proksi saat diklik.
      // Sumber server (origin 'server' atau URL proksi relatif
      // /api/stream/...) sudah terdaftar: jangan register ulang.
      // Hanya sumber browser ber-URL absolut yang proxyPending.
      data.sources = data.sources.map((s) => (
        s.origin === 'server' || String(s.url || '').startsWith('/api/stream/')
          ? { ...s, origin: 'server', via: 'proksi' }
          : { ...s, via: 'proksi', proxyPending: true }));
      const extOf = (s) => String(s.ext || s.kind ||
        String(s.url || '').toLowerCase().split('?')[0].split('.').pop())
        .toLowerCase().replace(/^\./, '');
      const pathRank = (s) => (extOf(s) === 'mpd' ? 0
        : extOf(s) === 'm3u8' ? 1 : 2);
      const qualityRank = (s) => (s.quality === 720 ? 0
        : s.quality === 480 ? 1 : s.quality === 1080 ? 2 : 3);
      data.sources.sort((a, b) => pathRank(a) - pathRank(b) ||
        qualityRank(a) - qualityRank(b));
      // mp4 resource dari browser terikat IP peminta dan ditolak CDN
      // (428) lewat proksi server: sembunyikan selalu, bukan cuma bila
      // ada DASH, supaya tidak ada klik yang pasti gagal.
      const beforeMp4 = data.sources.length;
      data.sources = data.sources.filter((s) =>
        !(s.origin === 'browser' && extOf(s) === 'mp4'));
      if (!data.sources.length && beforeMp4) {
        sourceBox.innerHTML = '<p class="error">Episode ini cuma punya ' +
          'sumber mp4 yang ditolak CDN lewat proksi (428). ' +
          'Coba episode/judul lain ya.</p>';
        return;
      }
      const captions = (data.captions || []).slice()
        .sort((a, b) => (/indo/i.test(b.lang) ? 1 : 0) - (/indo/i.test(a.lang) ? 1 : 0));
      const sel = $('subtitle-select');
      sel.innerHTML = '<option value="">Mati</option>';
      for (const c of captions) {
        const opt = document.createElement('option');
        opt.value = c.url;
        opt.textContent = c.lang;
        sel.appendChild(opt);
      }
      if (captions.length) sel.selectedIndex = 1;
      const heading = document.createElement('h3');
      heading.textContent = `▶ Sumber putar ${label}`;
      const list = document.createElement('div');
      list.className = 'sources';
      const sourceButtons = [];
      const sourceLabels = [];
      let sourceStarted = false;
      const attempt = async (index, startAt = 0, wasPaused = false) => {
        cancelAutoNext();
        if (isAdult && !adultMode) return;
        if (!amHost && hostId && hostId !== myId && !hostStale()) {
          $('now-playing').textContent =
            'Kamu penonton dan host masih di room: yang ganti film host ya, ' +
            'termasuk sesudah host berhenti. Minta host memilih sumber ini.';
          return;
        }
        const seq = ++applySeq;
        sourceButtons.forEach((btn, i) =>
          btn.classList.toggle('active', i === index));
        // Gear film ini baru dirender saat attempt benar-benar
        // mulai; membuka detail judul lain tidak menimpa gear
        // film yang sedang diputar host.
        renderPlayerQuality(sourceLabels, (i) => sourceStarted
          ? attempt(i, player.currentTime || 0, player.paused)
          : attempt(i));
        cancelPendingAttempt();
        let source = data.sources[index];
        if (source && source.proxyPending &&
            /^https?:\/\//i.test(source.url || '')) {
          // Daftarkan URL browser ke proksi server (signCookie ikut).
          try {
            const data2 = await fetch('/api/movie/register-source', {
              method: 'POST', headers: roomHeaders(),
              body: JSON.stringify({ url: source.url, adult: isAdult,
                provider: providerId,
                signCookie: (source.headers || {}).signCookie || '' }),
            }).then((r) => r.json());
            if (!data2.url) throw new Error(data2.error || 'gagal daftar proksi');
            source = { ...source, url: data2.url, proxyPending: false,
              ext: String(source.url || '').toLowerCase().split('?')[0].split('.').pop() };
            // Toggle 18+ dimatikan selagi register-source terbang:
            // attempt dewasa ini tidak boleh lanjut memutar/sync.
            if (isAdult && !adultMode) return;
            if (hostId && hostId !== myId && !hostStale()) {
              $('now-playing').textContent =
                'Host room sudah berganti: film ini tidak disiarkan.';
              return;
            }
          } catch (err) {
            if (seq === applySeq) {
              $('now-playing').textContent = `Proksi gagal: ${err.message}`;
            }
            return;
          }
          if (seq !== applySeq) return;
        }
        if (!source) {
          $('now-playing').textContent = 'Semua sumber gagal diputar di browser ini.';
          return;
        }
        currentAdult = isAdult;
        resumeKey = `resume:${providerId}:${detail.detailPath}:${se}:${ep}`;
        resumeArmedKey = ''; // aktif lagi hanya sesudah metadata siap
        // Ganti resolusi di player: lanjut dari posisi yang sama.
        const resumeAt = startAt > 0 ? startAt
          : isAdult ? 0 : Number(localStore.get(resumeKey)) || 0;
        if (!source.url || typeof source.url !== 'string') {
          $('now-playing').textContent = 'Sumber ini tidak punya URL putar.';
          return;
        }
        const url = source.url.startsWith('/') ? location.origin + source.url : source.url;
        // State room masih film lama sampai onReady sync url:
        // heartbeat/play/pause/seek film baru ditahan (hostSyncedUrl).
        hostSyncedUrl = '';
        holdRemote(1500);
        sourceStarted = true;
        currentUrl = null;
        const loadResult = loadVideo(url, source.ext || '');
        if (loadResult === false) {
          $('now-playing').textContent =
            'URL sumber ditolak: bukan proksi server.';
          return;
        }
        applyCaption(selectedCaption());
        if (wasPaused) player.pause();
        else player.play().catch(() => {});
        currentTitle = `${detail.title} ${label} [${source.label}]`;
        // Kunci state host wajib sama persis dengan stateKeyOf
        // penonton (termasuk mode + URL proksi), supaya reconnect/
        // anchor film yang sama dikenali sebagai film yang sama.
        currentStateKey = stateKeyOf({
          url: currentUrl,
          meta: { id: detail.id, detailPath: detail.detailPath, se, ep,
            label: source.label, quality: source.quality,
            mode: source.via },
        });
        $('now-playing').textContent = `Diputar buat room: ${currentTitle}`;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        const reportPlay = (ok, probe = '', error = '') => {
          fetch('/api/movie/play-log', {
            method: 'POST', headers: roomHeaders(),
            body: JSON.stringify({
              ok, label: source.label, codec: source.codec || '',
              quality: source.quality || 0,
              ext: source.ext || String(source.url || '').toLowerCase().split('?')[0].split('.').pop(),
              via: source.via || '', origin: source.origin || '',
              title: `${detail.title} ${label}`, adult: isAdult, probe, error,
              support: ['video/mp4; codecs="avc1.42E01E"',
                'video/mp4; codecs="hvc1.1.6.L93.B0"',
                'video/mp4; codecs="hev1.1.6.L93.B0"']
                .map((m) => player.canPlayType(m) || '-').join('/'),
            }),
          }).catch(() => {});
        };
        const onError = () => {
          if (seq !== applySeq) return;
          cleanup();
          // Manual saja: jangan ganti sumber/resolusi otomatis, itu
          // menembak CDN berulang dan memperpanjang batas 429.
          $('now-playing').textContent =
            'Sumber ini gagal diputar. Pilih sumber lain sendiri ya.';
          reportPlay(false, '', `gagal diputar media=${player.error ? player.error.code : '-'} ${lastEngineError}`);
          document.body.classList.remove('playing');
          player.playbackRate = 1;
          stopEngines();
          if (amHost) sendSync('stop'); else viewerOptOutKey = currentStateKey;
          amHost = false; hostSyncedUrl = '';
          currentTitle = ''; currentUrl = ''; resumeArmedKey = '';
        };
        const onReady = () => {
          if (seq !== applySeq) return;
          if (isAdult && !adultMode) { cleanup(); return; }
          // Cek ulang host tepat sebelum mengambil alih room: host
          // bisa muncul/berganti selagi attempt memuat metadata.
          if (hostId && hostId !== myId && !hostStale()) {
            cleanup();
            player.pause();
            amHost = false; hostSyncedUrl = '';
            $('now-playing').textContent =
              'Kamu penonton dan host masih di room: film lokal ' +
              'ini tidak disiarkan ke room.';
            return;
          }
          cleanup();
          amHost = true;
          hostSyncedUrl = currentUrl;
          markPlayerQuality(index,
            data.sources[index] && data.sources[index].quality);
          resumeArmedKey = isAdult ? '' : resumeKey;
          // History hanya sesudah metadata terbukti bisa diputar,
          // dan tidak untuk judul 18+ (ditandai dari kartu/detail,
          // bukan toggle saat ini).
          if (!isAdult) saveHistory({ id: detail.id, title: detail.title,
            poster: detail.poster, year: detail.year, type: detail.type,
            rating: detail.rating, detailPath: detail.detailPath,
            provider: providerId });
          const seekLimit = startAt > 0 ? 2 : 30;
          if (resumeAt > 1 && player.duration &&
              resumeAt < player.duration - seekLimit) {
            player.currentTime = resumeAt;
            if (!direct) $('now-playing').textContent =
              `Dilanjut dari ${Math.floor(resumeAt / 60)}:${String(resumeAt % 60).padStart(2, '0')} — ${currentTitle}`;
          }
          reportPlay(true);
          document.body.classList.add('playing');
          const syncUrl = () => sendSync('url', {
            url,
            title: `${detail.title} ${label} [${source.label}]`,
            meta: { id: detail.id, detailPath: detail.detailPath, se, ep,
              label: source.label, quality: source.quality,
              kind: source.kind || '', mode: source.via,
              ext: source.ext || String(source.url || '').toLowerCase()
                .split('?')[0].split('.').pop(),
              captionUrl: (selectedCaption() || {}).url || '',
              captionLang: (selectedCaption() || {}).lang || '',
              adult: isAdult, provider: providerId },
          });
          syncUrl();
        };
        let readyTimer = null;
        let readyPoll = null;
        const cleanup = () => {
          clearTimeout(readyTimer);
          clearInterval(readyPoll);
          readyTimer = null;
          readyPoll = null;
          if (playerErrorHandler === onError) playerErrorHandler = null;
          player.removeEventListener('error', onError);
          player.removeEventListener('loadedmetadata', onReady);
          if (attemptCleanup === cleanup) attemptCleanup = null;
        };
        attemptCleanup = cleanup;
        playerErrorHandler = onError;
        player.addEventListener('error', onError);
        const myLoadSeq = videoLoadSeq;
        if (player.readyState >= 1 &&
            (player.currentSrc === url || videoMetadataSeq === myLoadSeq)) {
          readyTimer = setTimeout(onReady, 300);
        }
        player.addEventListener('loadedmetadata', onReady);
        // MSE (hls/dash): currentSrc blob dan loadedmetadata bisa
        // terlewat sebelum listener terpasang; poll generation-nya.
        let pollLeft = 60;
        readyPoll = setInterval(() => {
          if (seq !== applySeq || --pollLeft < 0) {
            clearInterval(readyPoll); readyPoll = null; return;
          }
          if (player.readyState >= 1 && videoMetadataSeq === myLoadSeq) {
            clearInterval(readyPoll); readyPoll = null;
            onReady();
          }
        }, 250);
      };
      data.sources.forEach((source, index) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const ext = String(source.url || '').toLowerCase().split('?')[0].split('.').pop();
        btn.textContent = `${source.label} ${source.quality ? source.quality + 'p' : ''}` +
          `${source.codec ? ' (' + source.codec + ')' : ''}` +
          `${['mp4', 'm3u8', 'mkv', 'mpd'].includes(ext) ? ' .' + ext : ''}`;
        sourceLabels.push(btn.textContent);
        btn.addEventListener('click', () => direct
          ? attempt(index, player.currentTime || 0, player.paused)
          : attempt(index));
        sourceButtons.push(btn);
        list.appendChild(btn);
      });
      if (!direct) sourceBox.append(heading, list);
      if (autoPlay && data.sources.length) attempt(0);
    } catch (err) {
      if (seq !== sourcesSeq) return;
      sourceBox.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'error';
      p.textContent = `Sumber gagal dimuat: ${err.message}`;
      sourceBox.appendChild(p);
      if (direct) $('now-playing').textContent = p.textContent;
    }
  };

  if (direct) {
    // Sumber sudah terurut HLS dulu: langsung putar yang terbaik.
    loadSources(0, 0, '', true);
  } else if (detail.type === 'series') {
    const heading = document.createElement('h3');
    heading.textContent = 'Episode';
    const list = document.createElement('div');
    list.className = 'episodes';
    (detail.episodes || []).forEach((episode) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = episode.name;
      btn.addEventListener('click', () => loadSources(episode.se, episode.ep, episode.name));
      list.appendChild(btn);
    });
    body.append(heading, list);
  } else {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary';
    btn.textContent = '▶ Putar film ini';
    btn.addEventListener('click', () => loadSources(0, 0, ''));
    body.appendChild(btn);
  }
}

$('subtitle-select').addEventListener('change', () => {
  applyCaption(selectedCaption());
  if (!amHost) localCaptionOverride = true;
  if (amHost && currentUrl && currentUrl === hostSyncedUrl) {
    const caption = selectedCaption() || {};
    sendSync('caption', { captionUrl: caption.url || '', captionLang: caption.lang || '' });
  }
});
$('stop-playing').addEventListener('click', () => {
  cancelAutoNext(true);
  sourcesSeq++; detailSeq++;
  applySeq++;
  if (attemptCleanup) attemptCleanup();
  if (amHost) sendSync('stop'); else viewerOptOutKey = currentStateKey;
  player.pause();
  player.playbackRate = 1;
  currentUrl = '';
  currentTitle = '';
  currentStateKey = '';
  failedStateKey = '';
  amHost = false; hostSyncedUrl = '';
  currentAdult = false;
  resumeArmedKey = '';
  stopEngines();
  applyCaption(null);
  player.removeAttribute('src');
  player.load();
  $('sync-play').classList.add('hidden');
  document.body.classList.remove('playing');
  clearPlayerSources();
  $('player-box').classList.add('hidden');
  showView('browse');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('chat-toggle').addEventListener('click', () => {
  document.body.classList.toggle('chat-open');
  if (document.body.classList.contains('chat-open')) {
    unreadChat = 0;
    $('chat-toggle').textContent = '💬 Chat';
  }
});

$('chat-close').addEventListener('click', () => {
  document.body.classList.remove('chat-open');
});

const closeSidebar = () => {
  $('sidebar').classList.add('hidden');
  $('sidebar-overlay').classList.add('hidden');
};
$('sidebar-open').addEventListener('click', () => {
  $('sidebar').classList.remove('hidden');
  $('sidebar-overlay').classList.remove('hidden');
});
$('sidebar-close').addEventListener('click', closeSidebar);
$('open-history').addEventListener('click', () => {
  closeSidebar();
  renderHistory();
  showView('history');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('sidebar-overlay').addEventListener('click', closeSidebar);
$('toggle-adult').addEventListener('click', () => {
  if (!adultMode && !confirm('Mode 18+ berisi film dewasa. Kamu sudah 18 tahun ke atas?')) return;
  adultMode = !adultMode;
  localStore.set('adult-mode', adultMode ? '1' : '0');
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'adult-mode', adultMode }));
  if (!adultMode) {
    sectionsSeq++; invalidateBrowse(); detailSeq++; sourcesSeq++;
    // Hitung mundur auto-next + attempt dewasa yang masih pending
    // (register/metadata) dibatalkan sekarang, bukan dibiarkan
    // jalan sesudah mode mati. Film normal yang sedang jalan
    // tidak ikut dihentikan.
    const adultPending = currentAdult ||
      (episodeContext && episodeContext.detail &&
        episodeContext.detail.adult);
    if (adultPending) cancelAutoNext(true);
    if (adultPending) {
      applySeq++;
      if (attemptCleanup) attemptCleanup();
    }
    clearObserved($('movie-grid'));
    $('movie-grid').innerHTML = '';
    const chips = $('sections'); if (chips) chips.innerHTML = '';
    const detailBody = $('detail-body');
    if (detailBody) { clearObserved(detailBody); detailBody.innerHTML = ''; }
    if (adultPending) applyCaption(null);
    browseMode = { kind: 'section', key: '', name: 'Trending', page: 1,
      providerId: 'moviebox', adult: false };
    if (adultPending) clearPlayerSources();
    if (currentAdult && amHost) sendSync('stop');
    if (currentAdult) {
      applySeq++;
      if (attemptCleanup) attemptCleanup();
      stopEngines(); player.pause(); player.removeAttribute('src');
      player.load(); currentUrl = ''; currentTitle = '';
      currentAdult = false; amHost = false; hostSyncedUrl = '';
      document.body.classList.remove('playing');
      $('player-box').classList.add('hidden');
    }
  }
  renderAdultToggle();
  if (!adultMode && window.__adultProviderIds &&
      window.__adultProviderIds.has(activeProviderId)) {
    activeProviderId = 'moviebox';
    localStore.set('provider', activeProviderId);
  }
  renderProviderOptions();
  closeSidebar();
  showView('browse');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (adultMode) renderAdultSections();
  else loadSections();
});

$('sync-play').addEventListener('click', () => {
  if (lastRemoteState &&
      Math.abs((player.currentTime || 0) - targetPosition(lastRemoteState)) > 0.3) {
    player.currentTime = targetPosition(lastRemoteState);
  }
  player.play().then(() => $('sync-play').classList.add('hidden')).catch(() => {});
});
// Heartbeat anchor host tiap 5 detik (posisi + status putar);
// penonton mengoreksi drift dari anchor itu.
setInterval(() => {
  if (amHost && currentUrl && currentUrl === hostSyncedUrl &&
      !applyingRemote) sendSync('anchor');
}, 5000);
// Ping offset jam berkala; sampel terbaik dilupakan pelan-pelan
// supaya offset mengikuti perubahan jaringan.
setInterval(() => { bestRttMs = Math.max(bestRttMs, 250); sendPing(); }, 10000);
// Penonton: kembalikan kecepatan normal begitu drift kecil lagi,
// tanpa menunggu heartbeat berikutnya.
setInterval(() => {
  if (!amHost && currentUrl && lastRemoteState && !player.paused) {
    correctDrift(lastRemoteState, false);
  }
}, 1000);

// Refresh/deploy ulang: masuk lagi otomatis bila nama dan kode room tersimpan.
const noAuto = safeStorage.get('csweb-no-auto') || localStore.get('csweb-no-auto');
const inviteRoom = params.get('room');
const savedRoom = localStore.get('csweb-room') || '';
if (!noAuto && $('name-input').value.trim() &&
    $('room-input').value.trim().length >= 4 &&
    (!inviteRoom || inviteRoom.toUpperCase() === savedRoom.toUpperCase())) {
  joinRoom();
}

// Fullscreen wajib landscape di HP: kunci orientasi sesudah masuk
// fullscreen (syarat API-nya), lepas lagi sesudah keluar. Browser
// yang menolak/tidak mendukung lock (mis. iOS/desktop) diam saja,
// tidak boleh jadi error yang mengganggu pemutaran.
function lockLandscape() {
  try {
    const orientation = screen.orientation;
    if (orientation && typeof orientation.lock === 'function') {
      const result = orientation.lock('landscape');
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  } catch { /* orientasi tidak bisa dikunci di browser ini */ }
}
function unlockOrientation() {
  try {
    if (screen.orientation && typeof screen.orientation.unlock === 'function') {
      screen.orientation.unlock();
    }
  } catch { /* abaikan */ }
}
async function enterPlayerFullscreen() {
  const wrap = $('player-wrap');
  if (wrap.requestFullscreen) {
    try { await wrap.requestFullscreen(); } catch { return; }
    lockLandscape();
  } else if (player.webkitEnterFullscreen) {
    player.webkitEnterFullscreen();
  }
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) lockLandscape();
  else unlockOrientation();
});
$('fullscreen').addEventListener('click', enterPlayerFullscreen);

// ===== Player buatan sendiri (kontrol overlay, bukan bawaan browser) =====
// Mesin decode tetap browser + hls.js/dash.js lokal; yang buatan sendiri
// adalah kontrolnya, supaya sama di semua browser dan chat bisa lewat.
let danmakuOn = localStore.get('danmaku') !== 'off';
// Ikon SVG bersih ala YouTube (bukan emoji, sama di semua browser).
const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h2v12H6zM20 6v12L9.5 12z"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 6h2v12h-2zM4 6v12l10.5-6z"/></svg>',
  vol: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
  mute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z"/></svg>',
  full: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 3h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-5 4V4a1 1 0 0 1 1-1z"/></svg>',
};
$('player-back').innerHTML = ICON.prev;
$('player-fwd').innerHTML = ICON.next;
$('player-next').innerHTML = ICON.next;
$('player-full').innerHTML = ICON.full;
$('player-danmaku').innerHTML = ICON.chat;
// Judul di gradien atas mengikuti teks now-playing di bawah player.
const syncPlayerTitle = () => {
  const raw = $('now-playing').textContent;
  // Pesan status/hitung mundur bukan judul: pertahankan judul lama.
  if (/^(Kamu penonton|Episode berikutnya|Sumber ini|Proksi gagal|URL sumber|Host room|Semua sumber|Memuat sumber)/.test(raw)) return;
  const t = raw
    .replace(/^(Diputar buat room:?|Diputar [^:]{1,40}:|Memuat|Dilanjut dari [\d:]+ —)\s*/, '')
    .replace(/\.\.\.$/, '');
  if (t) $('player-title').textContent = t;
};
new MutationObserver(syncPlayerTitle).observe($('now-playing'),
  { childList: true, characterData: true, subtree: true });
syncPlayerTitle();
// Volume persisten; penonton boleh atur suara sendiri (tidak ikut sync).
const savedVolumeRaw = localStore.get('volume');
const savedVolume = Number(savedVolumeRaw);
if (savedVolumeRaw !== null && savedVolumeRaw !== '' &&
    Number.isFinite(savedVolume) && savedVolume >= 0 && savedVolume <= 1) {
  player.volume = savedVolume;
}
player.muted = localStore.get('muted') === 'on';
let controlsTimer = null;
const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const hostStale = () => Boolean(hostId && hostId !== myId && (lastAnchorAt || hostSince) && Date.now() - Math.max(lastAnchorAt, hostSince) > 120000);
const canControl = () => amHost || !hostId || hostId === myId || hostStale();
function setControlsHidden(hidden) {
  if (hidden) closeQualityMenu();
  $('player-wrap').classList.toggle('controls-hidden', hidden);
  const controls = $('player-controls');
  if (hidden && controls.contains(document.activeElement)) {
    // Fokus jangan jatuh ke body: pindah ke wadah player.
    const wrap = $('player-wrap');
    wrap.tabIndex = -1;
    wrap.focus({ preventScroll: true });
  }
  controls.setAttribute('aria-hidden', String(hidden));
  if ('inert' in controls) controls.inert = hidden;
  controls.querySelectorAll('button, input').forEach((el) => {
    el.tabIndex = hidden ? -1 : 0;
  });
}
let controlsPointerHeld = false;
function scheduleControlsHide() {
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => {
    if (controlsPointerHeld) { scheduleControlsHide(); return; }
    const menu = $('player-quality-menu');
    if (menu && !menu.classList.contains('hidden') &&
        Date.now() - Number(menu.dataset.openedAt || 0) < 8000) {
      scheduleControlsHide(); // menu baru dibuka: beri waktu memilih
      return;
    }
    // Pause/ended: kontrol tetap tampil. Timer tidak perlu diulang:
    // event play/playing menjadwalkan hide lagi saat jalan.
    if (!player.paused && !player.ended) setControlsHidden(true);
  }, 3000);
}
function showControls() {
  setControlsHidden(false);
  scheduleControlsHide();
}
let lastPlayerIconState = '';
function refreshPlayerUi() {
  const playing = !player.paused && !player.ended;
  const muted = player.muted || player.volume === 0;
  const iconState = `${playing}|${muted}`;
  if (iconState !== lastPlayerIconState) {
    lastPlayerIconState = iconState;
    $('player-big-play').innerHTML = playing ? ICON.pause : ICON.play;
    $('player-play').innerHTML = playing ? ICON.pause : ICON.play;
    $('player-mute').innerHTML = muted ? ICON.mute : ICON.vol;
  }
  $('player-mute').setAttribute('aria-pressed', String(muted));
  const ccOn = Boolean($('subtitle-select').value);
  $('player-cc').classList.toggle('off', !ccOn);
  $('player-cc').setAttribute('aria-pressed', String(ccOn));
  $('player-danmaku').setAttribute('aria-pressed', String(danmakuOn));
  $('player-seek').setAttribute('aria-valuetext',
    `${fmtTime(player.currentTime)} dari ${fmtTime(player.duration)}`);
  if (document.activeElement !== $('player-volume')) {
    $('player-volume').value = String(Math.round(player.volume * 100));
  }
  $('player-volume').style.setProperty('--vol-pct',
    `${Math.round(player.volume * 100)}%`);
  $('player-time').textContent =
    `${fmtTime(player.currentTime)} / ${fmtTime(player.duration)}`;
  if (player.duration &&
      (document.activeElement !== $('player-seek') || !canControl())) {
    $('player-seek').value = String(Math.round(
      (player.currentTime / player.duration) * 1000));
  }
  // Seek merah ala YouTube + bagian ter-buffer abu terang.
  const seekEl = $('player-seek');
  const pct = player.duration
    ? Math.min(100, (player.currentTime / player.duration) * 100) : 0;
  let bufferedPct = pct;
  try {
    for (let i = 0; i < player.buffered.length; i++) {
      if (player.buffered.start(i) <= player.currentTime + 0.5) {
        bufferedPct = Math.max(bufferedPct,
          (player.buffered.end(i) / player.duration) * 100);
      }
    }
  } catch { /* buffered belum siap */ }
  seekEl.style.setProperty('--seek-pct', `${pct}%`);
  seekEl.style.setProperty('--buffered-pct',
    `${Math.min(100, bufferedPct)}%`);
  $('player-danmaku').classList.toggle('off', !danmakuOn);
  $('danmaku').style.display = danmakuOn ? '' : 'none';
}
function cancelTapTimer() {
  clearTimeout(tapTimer); tapTimer = null; lastTapAt = 0;
}
function togglePlay() {
  cancelTapTimer();
  showControls();
  if (!canControl()) {
    $('now-playing').textContent =
      'Kamu penonton: putar/jeda ikut host ya.';
    return;
  }
  cancelAutoNext();
  if (player.paused) player.play().catch(() => {});
  else player.pause();
}
function seekBy(delta) {
  cancelTapTimer();
  showControls();
  if (!canControl()) return;
  cancelAutoNext();
  player.currentTime = Math.min(player.duration || 1e9,
    Math.max(0, (player.currentTime || 0) + delta));
}
$('player-big-play').addEventListener('click', togglePlay);
$('player-play').addEventListener('click', togglePlay);
$('player-mute').addEventListener('click', () => {
  player.muted = !player.muted;
  if (!player.muted && player.volume === 0) {
    player.volume = 0.5;
    localStore.set('volume', String(player.volume));
  }
  localStore.set('muted', player.muted ? 'on' : 'off');
  refreshPlayerUi();
});
$('player-volume').addEventListener('input', () => {
  showControls();
  player.volume = Number($('player-volume').value) / 100;
  player.muted = player.volume === 0;
  localStore.set('volume', String(player.volume));
  localStore.set('muted', player.muted ? 'on' : 'off');
  refreshPlayerUi();
});
let episodeStepAt = 0;
function episodeStep(delta) {
  cancelTapTimer();
  showControls();
  if (!canControl()) return;
  if (Date.now() - episodeStepAt < 800) return;
  episodeStepAt = Date.now();
  if (episodeContext) {
    const { detail, se, ep, loadSources } = episodeContext;
    const episodes = detail.episodes || [];
    const index = episodes.findIndex((x) => x.se === se && x.ep === ep);
    const target = episodes[index + delta];
    if (target) {
      cancelAutoNext();
      loadSources(target.se, target.ep, target.name, true);
      return;
    }
  }
  seekBy(delta * 10);
}
$('player-back').addEventListener('click', () => episodeStep(-1));
$('player-fwd').addEventListener('click', () => episodeStep(1));
$('player-next').addEventListener('click', () => episodeStep(1));
$('player-cc').addEventListener('click', () => {
  const sel = $('subtitle-select');
  if (sel.value) {
    sel.dataset.prev = sel.value;
    sel.value = '';
  } else {
    sel.value = sel.dataset.prev ||
      ([...sel.options].find((o) => o.value) || {}).value || '';
  }
  sel.dispatchEvent(new Event('change'));
  $('player-cc').classList.toggle('off', !sel.value);
});
// Tap ala YouTube: kontrol tersembunyi -> tap pertama hanya
// memunculkan kontrol; tap tunggal berikutnya play/pause (ditunda
// sebentar), double-tap kiri/kanan seek -/+10 detik.
let tapTimer = null;
let lastTapAt = 0;
let playerPointerDownAt = 0;
player.addEventListener('pointerdown', () => {
  playerPointerDownAt = Date.now();
});
player.addEventListener('click', (e) => {
  closeQualityMenu();
  // Klik sesudah tekan lama bukan tap: jangan toggle play.
  if (Date.now() - playerPointerDownAt > 500) return;
  const wrap = $('player-wrap');
  if (wrap.classList.contains('controls-hidden')) {
    showControls();
    lastTapAt = 0;
    return;
  }
  const now = Date.now();
  if (now - lastTapAt < 300) {
    clearTimeout(tapTimer);
    tapTimer = null;
    lastTapAt = 0;
    const rect = player.getBoundingClientRect();
    const back = e.clientX < rect.left + rect.width / 2;
    seekBy(back ? -10 : 10);
    if (!canControl()) return;
    // Kilas -10/+10 detik di sisi yang diketuk, ala YouTube.
    const flash = $('player-seek-flash');
    flash.textContent = back ? '−10 detik' : '+10 detik';
    flash.className = back ? 'flash-left' : 'flash-right';
    clearTimeout(flash._timer);
    flash._timer = setTimeout(() => flash.classList.add('hidden'), 550);
    return;
  }
  lastTapAt = now;
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { tapTimer = null; togglePlay(); }, 300);
});
// Klik lama / klik kanan di area player: menu browser dicegah
// (sumber video lewat proksi, menu bawaan cuma mengganggu).
$('player-wrap').addEventListener('contextmenu', (e) => e.preventDefault());
$('player-wrap').addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') showControls();
});
$('player-seek').addEventListener('input', () => {
  showControls();
  if (!canControl() || !player.duration) {
    refreshPlayerUi(); // penonton: bar kembali ke posisi video
    return;
  }
  player.currentTime = (Number($('player-seek').value) / 1000) *
    player.duration;
});
$('player-seek').addEventListener('change', () => {
  refreshPlayerUi();
  $('player-seek').blur();
});
$('player-danmaku').addEventListener('click', () => {
  danmakuOn = !danmakuOn;
  localStore.set('danmaku', danmakuOn ? 'on' : 'off');
  refreshPlayerUi();
});
$('player-quality').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('player-quality-menu');
  const opening = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !opening);
  if (opening) menu.dataset.openedAt = String(Date.now());
  $('player-quality').setAttribute('aria-expanded', String(opening));
  showControls();
});
$('player-quality-menu').addEventListener('click', (e) => e.stopPropagation());
$('player-full').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else enterPlayerFullscreen();
});
for (const event of ['play', 'pause', 'ended', 'loadedmetadata',
  'durationchange', 'volumechange']) {
  player.addEventListener(event, refreshPlayerUi);
}
// Auto-hide: timer bisa habis saat masih pause/buffering sebelum
// video jalan, jadi play/playing wajib menjadwalkan hide lagi
// (kalau tidak, kontrol nyangkut tampil selama film diputar).
// Pause/ended sebaliknya: batalkan timer, kontrol tetap tampil.
for (const event of ['play', 'playing']) {
  player.addEventListener(event, () => {
    if (!$('player-wrap').classList.contains('controls-hidden')) {
      scheduleControlsHide();
    }
  });
}
for (const event of ['pause', 'ended']) {
  player.addEventListener(event, () => {
    clearTimeout(controlsTimer);
    setControlsHidden(false);
  });
}
// Sentuh/klik tombol kontrol mana pun = aktivitas: tampilkan dan
// mulai hitung 3 detik lagi. Video sendiri tidak di sini, tap-nya
// ditangani handler click player (tap pertama hanya memunculkan).
$('player-controls').addEventListener('pointerdown', (e) => {
  controlsPointerHeld = true;
  cancelTapTimer();
  const menu = $('player-quality-menu');
  if (menu && !menu.classList.contains('hidden') &&
      !menu.contains(e.target) && e.target !== $('player-quality')) {
    closeQualityMenu();
  }
  showControls();
});
for (const event of ['pointerup', 'pointercancel']) {
  document.addEventListener(event, () => {
    if (controlsPointerHeld) {
      controlsPointerHeld = false;
      scheduleControlsHide();
    }
  });
}
$('player-controls').addEventListener('focusin', showControls);
player.addEventListener('timeupdate', refreshPlayerUi);
for (const event of ['waiting', 'stalled', 'seeking']) {
  player.addEventListener(event, () =>
    $('player-spinner').classList.remove('hidden'));
}
for (const event of ['playing', 'canplay', 'seeked', 'pause', 'error']) {
  player.addEventListener(event, () =>
    $('player-spinner').classList.add('hidden'));
}
document.addEventListener('keydown', (e) => {
  cancelTapTimer();
  if ($('player-box').classList.contains('hidden')) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  // Spasi di tombol fokus = klik tombol itu saja, jangan dobel toggle.
  if ((e.code === 'Space' || e.key === ' ') &&
      document.activeElement.tagName === 'BUTTON') return;
  if (e.code === 'Space' || e.key === 'k') {
    e.preventDefault(); togglePlay();
  } else if (e.key === 'ArrowLeft') seekBy(-10);
  else if (e.key === 'ArrowRight') seekBy(10);
  else if (e.key === 'f') $('player-full').click();
  else if (e.key === 'Escape') closeQualityMenu();
});
refreshPlayerUi();

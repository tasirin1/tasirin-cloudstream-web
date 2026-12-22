'use strict';

const $ = (id) => document.getElementById(id);
const loginScreen = $('login-screen');
const appScreen = $('app-screen');
const player = $('player');

let ws = null;
let myName = '';
let roomCode = '';
let hls = null;
let applyingRemote = false;
let currentUrl = '';

const params = new URLSearchParams(location.search);
if (params.get('room')) $('room-input').value = params.get('room').toUpperCase();
$('name-input').value = localStorage.getItem('csweb-name') || '';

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

function joinRoom() {
  myName = $('name-input').value.trim().slice(0, 32);
  roomCode = $('room-input').value.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!myName || roomCode.length < 4) {
    $('login-error').textContent = 'Isi nama dan kode room (min. 4 karakter) dulu ya.';
    return;
  }
  $('login-error').textContent = '';
  localStorage.setItem('csweb-name', myName);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'join', name: myName, room: roomCode }));
  });
  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'error') {
      $('login-error').textContent = msg.error;
      ws.close();
    } else if (msg.type === 'joined') {
      loginScreen.classList.add('hidden');
      appScreen.classList.remove('hidden');
      $('room-code').textContent = msg.room;
      history.replaceState(null, '', `?room=${encodeURIComponent(msg.room)}`);
      renderMembers(msg.members);
      $('chat-log').innerHTML = '';
      msg.chat.forEach(renderChat);
      applyState(msg.state);
      loadCatalog();
      loadSections();
    } else if (msg.type === 'members') {
      renderMembers(msg.members);
    } else if (msg.type === 'chat') {
      renderChat(msg.message);
    } else if (msg.type === 'sync') {
      applyState(msg.state);
    }
  });
  ws.addEventListener('close', () => {
    if (!appScreen.classList.contains('hidden')) {
      renderChat({ system: true, text: 'Koneksi putus. Muat ulang halaman buat gabung lagi.' });
    }
  });
}

$('leave-room').addEventListener('click', () => location.reload());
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
  $('members').textContent = `👥 ${members.join(', ')}`;
}

function renderChat(message) {
  const div = document.createElement('div');
  div.className = 'chat-msg' + (message.system ? ' system' : '');
  if (message.system) {
    div.textContent = message.text;
  } else {
    const name = document.createElement('b');
    name.textContent = message.name + ': ';
    div.append(name, document.createTextNode(message.text));
  }
  const log = $('chat-log');
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'chat', text }));
  $('chat-input').value = '';
});

function sendSync(action, extra = {}) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'sync', action, position: player.currentTime || 0, ...extra }));
}

$('url-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('url-input').value.trim();
  if (!/^https?:\/\//i.test(url)) return;
  loadVideo(url);
  player.play().catch(() => {});
  sendSync('url', { url, title: url });
  $('now-playing').textContent = `Diputar buat room: ${url}`;
});

function loadVideo(url) {
  $('player-box').classList.remove('hidden');
  if (url === currentUrl) return;
  currentUrl = url;
  if (hls) { hls.destroy(); hls = null; }
  if (/\.m3u8($|\?)/i.test(url) && window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(player);
  } else {
    player.src = url;
  }
}

async function applyState(state) {
  if (!state || !state.url) return;
  applyingRemote = true;
  // URL bertanda tangan terikat IP peminta: anggota lain mengambil
  // sumbernya sendiri dengan label/kualitas yang sama.
  if (state.meta && state.meta.detailPath && window.MovieBoxClient) {
    try {
      const started = Date.now();
      const own = await window.MovieBoxClient.sources(
        state.meta.id, state.meta.detailPath, state.meta.se, state.meta.ep);
      const match = own.find((x) => x.label === state.meta.label &&
        x.quality === state.meta.quality) || own[0];
      if (match) {
        state = { ...state, url: match.url,
          position: state.position + (state.playing ? (Date.now() - started) / 1000 : 0) };
      }
    } catch { /* pakai URL kiriman apa adanya */ }
  }
  loadVideo(state.url);
  $('url-input').value = state.url;
  $('now-playing').textContent = state.by
    ? `Diputar ${state.by}: ${state.title || state.url}`
    : `Diputar buat room: ${state.title || state.url}`;
  const seekTo = () => {
    if (Math.abs((player.currentTime || 0) - state.position) > 2) {
      player.currentTime = state.position;
    }
    if (state.playing) player.play().catch(() => {});
    else player.pause();
    setTimeout(() => { applyingRemote = false; }, 300);
  };
  if (player.readyState >= 1) seekTo();
  else player.addEventListener('loadedmetadata', seekTo, { once: true });
}

player.addEventListener('play', () => { if (!applyingRemote && currentUrl) sendSync('play'); });
player.addEventListener('pause', () => { if (!applyingRemote && currentUrl) sendSync('pause'); });
player.addEventListener('seeked', () => { if (!applyingRemote && currentUrl) sendSync('seek'); });

async function loadCatalog() {
  const box = $('catalog');
  box.textContent = 'Memuat katalog repository...';
  try {
    const res = await fetch('/api/catalog');
    const data = await res.json();
    box.innerHTML = '';
    if (!data.plugins.length) {
      box.textContent = 'Belum ada plugin dari repository yang diatur.';
    }
    for (const plugin of data.plugins) {
      const card = document.createElement('article');
      card.className = 'plugin';
      if (plugin.iconUrl) {
        const img = document.createElement('img');
        img.src = plugin.iconUrl;
        img.alt = '';
        img.loading = 'lazy';
        card.appendChild(img);
      }
      const title = document.createElement('h3');
      title.textContent = plugin.name + (plugin.version ? ` v${plugin.version}` : '');
      card.appendChild(title);
      if (plugin.description) {
        const desc = document.createElement('p');
        desc.textContent = plugin.description;
        card.appendChild(desc);
      }
      const repo = document.createElement('p');
      repo.textContent = plugin.repo;
      card.appendChild(repo);
      const tags = document.createElement('div');
      tags.className = 'tags';
      for (const tagText of [plugin.language, ...plugin.tvTypes].filter(Boolean)) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = tagText;
        tags.appendChild(tag);
      }
      card.appendChild(tags);
      box.appendChild(card);
    }
    if (data.errors.length) {
      $('catalog-error').textContent =
        'Repository gagal dimuat: ' + data.errors.map((e) => e.url).join(', ');
    }
  } catch {
    box.textContent = '';
    $('catalog-error').textContent = 'Katalog gagal dimuat.';
  }
}

// ---------------------------------------------------------- menu & film

let browseMode = { kind: 'section', key: '', name: 'Trending', page: 1 };

function showView(name) {
  $('browse-view').classList.toggle('hidden', name !== 'browse');
  $('detail-view').classList.toggle('hidden', name !== 'detail');
  $('catalog-view').classList.toggle('hidden', name !== 'catalog');
  $('menu-home').classList.toggle('primary', name !== 'catalog');
  $('menu-catalog').classList.toggle('primary', name === 'catalog');
}
$('menu-home').addEventListener('click', () => showView('browse'));
$('menu-catalog').addEventListener('click', () => showView('catalog'));
$('menu-link').addEventListener('click', () => {
  $('player-box').classList.toggle('hidden');
  if (!$('player-box').classList.contains('hidden')) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});
$('detail-back').addEventListener('click', () => showView('browse'));

async function loadSections() {
  try {
    const data = await fetch('/api/movie/sections').then((r) => r.json());
    const box = $('sections');
    box.innerHTML = '';
    data.sections.forEach((section, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = section.name;
      if (index === 0) btn.classList.add('active');
      btn.addEventListener('click', () => {
        box.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        browseMode = { kind: 'section', key: section.key, name: section.name, page: 1 };
        loadBrowse(false);
      });
      box.appendChild(btn);
    });
    browseMode = { kind: 'section', key: data.sections[0].key, name: data.sections[0].name, page: 1 };
    loadBrowse(false);
  } catch {
    $('browse-error').textContent = 'Menu film gagal dimuat.';
  }
}

$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('search-input').value.trim();
  if (!q) return;
  browseMode = { kind: 'search', key: q, name: `Hasil cari: ${q}`, page: 1 };
  showView('browse');
  loadBrowse(false);
});
$('load-more').addEventListener('click', () => {
  browseMode.page += 1;
  loadBrowse(true);
});

async function loadBrowse(append) {
  $('browse-title').textContent = browseMode.name;
  $('browse-error').textContent = '';
  if (!append) $('movie-grid').innerHTML = '<p class="muted">Memuat film...</p>';
  const url = browseMode.kind === 'search'
    ? `/api/movie/search?q=${encodeURIComponent(browseMode.key)}&page=${browseMode.page}`
    : `/api/movie/home?section=${encodeURIComponent(browseMode.key)}&page=${browseMode.page}`;
  try {
    const data = await fetch(url).then((r) => r.json());
    if (data.error) throw new Error(data.error);
    if (!append) $('movie-grid').innerHTML = '';
    if (!data.items.length && !append) {
      $('movie-grid').innerHTML = '<p class="muted">Nggak ada film di sini.</p>';
    }
    data.items.forEach((item) => $('movie-grid').appendChild(movieCard(item)));
    $('load-more').classList.toggle('hidden', data.items.length < 10);
  } catch (err) {
    if (!append) $('movie-grid').innerHTML = '';
    $('browse-error').textContent = `Film gagal dimuat: ${err.message}`;
  }
}

function movieCard(item) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'movie-card';
  const img = document.createElement('img');
  img.src = item.poster;
  img.alt = '';
  img.loading = 'lazy';
  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('h3');
  title.textContent = item.title;
  const sub = document.createElement('p');
  sub.textContent = [item.year, item.type === 'series' ? 'Series' : 'Film',
    item.rating ? `★ ${item.rating}` : ''].filter(Boolean).join(' · ');
  meta.append(title, sub);
  card.append(img, meta);
  card.addEventListener('click', () => openDetail(item));
  return card;
}

async function openDetail(item) {
  showView('detail');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const body = $('detail-body');
  body.innerHTML = '<p class="muted">Memuat detail...</p>';
  let detail;
  try {
    detail = await fetch(`/api/movie/detail?detailPath=${encodeURIComponent(item.detailPath)}`)
      .then((r) => r.json());
    if (detail.error) throw new Error(detail.error);
  } catch (err) {
    body.textContent = `Detail gagal dimuat: ${err.message}`;
    return;
  }
  body.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'detail-head';
  const img = document.createElement('img');
  img.src = detail.poster;
  img.alt = '';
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

  const sourceBox = document.createElement('div');
  const loadSources = async (se, ep, label) => {
    sourceBox.innerHTML = '<p class="muted">Mencari sumber putar...</p>';
    try {
      const data = { sources: await window.MovieBoxClient.sources(
        detail.id, detail.detailPath, se, ep) };
      sourceBox.innerHTML = '';
      if (!data.sources.length) {
        sourceBox.innerHTML = '<p class="error">Sumber putar nggak ketemu buat episode ini.</p>';
        return;
      }
      const heading = document.createElement('h3');
      heading.textContent = `Sumber putar ${label} (dub Indonesia paling atas)`;
      const list = document.createElement('div');
      list.className = 'sources';
      const attempt = (index) => {
        const source = data.sources[index];
        if (!source) {
          $('now-playing').textContent = 'Semua sumber gagal diputar di browser ini.';
          return;
        }
        const url = source.url.startsWith('/') ? location.origin + source.url : source.url;
        currentUrl = null;
        loadVideo(url);
        player.play().catch(() => {});
        $('now-playing').textContent =
          `Diputar buat room: ${detail.title} ${label} [${source.label}]`;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        const onError = () => { cleanup(); attempt(index + 1); };
        const onReady = () => {
          cleanup();
          sendSync('url', {
            url,
            title: `${detail.title} ${label} [${source.label}]`,
            meta: { id: detail.id, detailPath: detail.detailPath, se, ep,
              label: source.label, quality: source.quality },
          });
        };
        const cleanup = () => {
          player.removeEventListener('error', onError);
          player.removeEventListener('loadedmetadata', onReady);
        };
        player.addEventListener('error', onError);
        player.addEventListener('loadedmetadata', onReady);
      };
      data.sources.forEach((source, index) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = `${source.label} ${source.quality ? source.quality + 'p' : ''}` +
          `${/h265|hevc/i.test(source.codec || '') ? ' (h265)' : ''}${source.origin === 'server' ? ' [server]' : ''}`;
        btn.addEventListener('click', () => attempt(index));
        list.appendChild(btn);
      });
      sourceBox.append(heading, list);
    } catch (err) {
      sourceBox.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'error';
      p.textContent = `Sumber gagal dimuat: ${err.message}`;
      sourceBox.appendChild(p);
    }
  };

  if (detail.type === 'series') {
    const heading = document.createElement('h3');
    heading.textContent = 'Episode';
    const list = document.createElement('div');
    list.className = 'episodes';
    detail.episodes.forEach((episode) => {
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
  body.appendChild(sourceBox);
}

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

function applyState(state) {
  if (!state || !state.url) return;
  applyingRemote = true;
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

'use strict';

const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');

const DEFAULT_REPOS = [
  'https://raw.githubusercontent.com/tasirin1/moviebox-tasirin/main/repo.json',
];
const CATALOG_TTL_MS = 10 * 60 * 1000;
const MAX_CHAT_HISTORY = 100;
const MAX_MEMBERS_PER_ROOM = 50;

function parseRepos(raw) {
  if (!raw || !String(raw).trim()) return [...DEFAULT_REPOS];
  return String(raw)
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
}

function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanRoomCode(value) {
  return cleanText(value, 12).toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizePlugin(plugin, repoName) {
  if (!plugin || typeof plugin !== 'object') return null;
  const name = cleanText(plugin.name || plugin.internalName, 120);
  if (!name) return null;
  return {
    name,
    internalName: cleanText(plugin.internalName, 120),
    version: plugin.version == null ? '' : String(plugin.version).slice(0, 30),
    description: cleanText(plugin.description, 400),
    iconUrl: isHttpUrl(plugin.iconUrl) ? plugin.iconUrl.replace(/%size%/g, '128') : '',
    language: cleanText(plugin.language, 20),
    tvTypes: Array.isArray(plugin.tvTypes)
      ? plugin.tvTypes.map((t) => cleanText(t, 30)).filter(Boolean).slice(0, 12)
      : [],
    repo: repoName || '',
  };
}

async function fetchJson(url, fetchFn) {
  const res = await fetchFn(url, {
    headers: { 'user-agent': 'tasirin-cloudstream-web/0.1' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Repository ekstensi CloudStream: repo.json -> pluginLists[] -> plugins.json[]
async function fetchCatalog(repos, fetchFn = fetch) {
  const catalog = { repos: [], plugins: [], errors: [] };
  for (const repoUrl of repos) {
    try {
      const repo = await fetchJson(repoUrl, fetchFn);
      const repoName = cleanText(repo && repo.name, 120) || repoUrl;
      catalog.repos.push({
        name: repoName,
        description: cleanText(repo && repo.description, 400),
        url: repoUrl,
      });
      const lists = Array.isArray(repo && repo.pluginLists) ? repo.pluginLists : [];
      for (const listUrl of lists) {
        if (!isHttpUrl(listUrl)) continue;
        try {
          const plugins = await fetchJson(listUrl, fetchFn);
          if (!Array.isArray(plugins)) continue;
          for (const plugin of plugins) {
            const normalized = normalizePlugin(plugin, repoName);
            if (normalized) catalog.plugins.push(normalized);
          }
        } catch (err) {
          catalog.errors.push({ url: listUrl, error: String(err.message || err) });
        }
      }
    } catch (err) {
      catalog.errors.push({ url: repoUrl, error: String(err.message || err) });
    }
  }
  return catalog;
}

function currentPosition(state, now = Date.now()) {
  if (!state.playing) return state.position;
  return state.position + Math.max(0, (now - state.updatedAt) / 1000);
}

function publicState(state, now = Date.now()) {
  return {
    url: state.url,
    title: state.title,
    playing: state.playing,
    position: currentPosition(state, now),
    by: state.by,
  };
}

function createAppServer(options = {}) {
  const repos = options.repos || parseRepos(process.env.EXTENSION_REPOS);
  const fetchFn = options.fetchFn || fetch;
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' https://cdn.jsdelivr.net",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' https: data:",
        "media-src 'self' https: http: blob:",
        "connect-src 'self' ws: wss: https: http:",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    next();
  });
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  let catalogCache = null;
  let catalogCacheAt = 0;
  app.get('/api/catalog', async (req, res) => {
    const now = Date.now();
    if (!catalogCache || now - catalogCacheAt > CATALOG_TTL_MS) {
      catalogCache = await fetchCatalog(repos, fetchFn);
      catalogCacheAt = now;
    }
    res.json(catalogCache);
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
  const rooms = new Map();

  function getRoom(code) {
    if (!rooms.has(code)) {
      rooms.set(code, {
        code,
        members: new Map(),
        chat: [],
        state: { url: '', title: '', playing: false, position: 0, updatedAt: Date.now(), by: '' },
      });
    }
    return rooms.get(code);
  }

  function broadcast(room, payload, except) {
    const text = JSON.stringify(payload);
    for (const member of room.members.values()) {
      if (member.ws !== except && member.ws.readyState === member.ws.OPEN) {
        member.ws.send(text);
      }
    }
  }

  function memberNames(room) {
    return [...room.members.values()].map((m) => m.name);
  }

  wss.on('connection', (ws) => {
    let joined = null;
    let lastChatAt = 0;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'join' && !joined) {
        const name = cleanText(msg.name, 32);
        const code = cleanRoomCode(msg.room);
        if (!name || code.length < 4) {
          ws.send(JSON.stringify({ type: 'error', error: 'Nama dan kode room (min. 4 karakter) wajib diisi.' }));
          return;
        }
        const room = getRoom(code);
        if (room.members.size >= MAX_MEMBERS_PER_ROOM) {
          ws.send(JSON.stringify({ type: 'error', error: 'Room penuh.' }));
          return;
        }
        const id = Math.random().toString(36).slice(2, 10);
        joined = { room, id, name };
        room.members.set(id, { ws, name });
        ws.send(
          JSON.stringify({
            type: 'joined',
            room: code,
            name,
            members: memberNames(room),
            state: publicState(room.state),
            chat: room.chat,
          })
        );
        broadcast(room, { type: 'members', members: memberNames(room) }, ws);
        broadcast(
          room,
          { type: 'chat', message: { system: true, text: `${name} bergabung`, at: Date.now() } },
          ws
        );
        return;
      }

      if (!joined) return;
      const { room, name } = joined;

      if (msg.type === 'chat') {
        const now = Date.now();
        if (now - lastChatAt < 300) return;
        lastChatAt = now;
        const text = cleanText(msg.text, 500);
        if (!text) return;
        const message = { name, text, at: now };
        room.chat.push(message);
        if (room.chat.length > MAX_CHAT_HISTORY) room.chat.shift();
        broadcast(room, { type: 'chat', message });
        return;
      }

      if (msg.type === 'sync') {
        const now = Date.now();
        const state = room.state;
        const position = Number.isFinite(msg.position) ? Math.max(0, msg.position) : currentPosition(state, now);
        if (msg.action === 'url') {
          if (!isHttpUrl(msg.url)) return;
          state.url = String(msg.url);
          state.title = cleanText(msg.title, 200);
          state.position = 0;
          state.playing = true;
        } else if (msg.action === 'play') {
          state.position = position;
          state.playing = true;
        } else if (msg.action === 'pause') {
          state.position = position;
          state.playing = false;
        } else if (msg.action === 'seek') {
          state.position = position;
        } else {
          return;
        }
        state.updatedAt = now;
        state.by = name;
        broadcast(room, { type: 'sync', action: msg.action, state: publicState(state, now) }, ws);
      }
    });

    ws.on('close', () => {
      if (!joined) return;
      const { room, id, name } = joined;
      room.members.delete(id);
      if (room.members.size === 0) {
        rooms.delete(room.code);
      } else {
        broadcast(room, { type: 'members', members: memberNames(room) });
        broadcast(room, {
          type: 'chat',
          message: { system: true, text: `${name} keluar`, at: Date.now() },
        });
      }
      joined = null;
    });
  });

  return { app, server, wss, rooms };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`tasirin-cloudstream-web jalan di port ${port}`);
    console.log(`Repository ekstensi: ${parseRepos(process.env.EXTENSION_REPOS).join(', ')}`);
  });
}

module.exports = { createAppServer, parseRepos, normalizePlugin, fetchCatalog, cleanRoomCode };

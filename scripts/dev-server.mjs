#!/usr/bin/env node
/**
 * Local dev server that serves static assets and mounts Cloudflare Pages Functions
 * (/api/music, /api/auth, /api/sync, /api/recommend) with an in-memory/JSON D1 mock
 * for 1:1 local testing.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequest as musicHandler } from '../functions/api/music.js';
import { onRequest as authHandler } from '../functions/api/auth.js';
import { onRequest as syncHandler } from '../functions/api/sync.js';
import { onRequest as recommendHandler } from '../functions/api/recommend.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

/**
 * Lightweight local D1 mock implementing the exact queries used by auth/sync/recommend.
 */
function createLocalMockD1() {
  const now = Date.now();
  const store = {
    users: [
      { id: 1, username: 'gy', password: 'gy', created_at: now },
      { id: 2, username: 'zcj', password: 'zcj', created_at: now },
    ],
    user_sessions: [],
    user_favorites: [],
    user_playlists: [],
    user_play_history: [],
    recommend_cache: {},
  };

  function runQuery(sql, params) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT id, username, password FROM users WHERE username = \?/i.test(q)) {
      const u = store.users.find((x) => x.username === params[0]) || null;
      return { results: u ? [u] : [] };
    }
    if (/^INSERT INTO user_sessions/i.test(q)) {
      store.user_sessions.push({
        token: params[0],
        user_id: params[1],
        device_info: params[2],
        created_at: params[3],
        last_used_at: params[4],
      });
      return { results: [], success: true };
    }
    if (/^SELECT s\.token, u\.id AS user_id, u\.username FROM user_sessions s JOIN users u/i.test(q)) {
      const s = store.user_sessions.find((x) => x.token === params[0]);
      if (!s) return { results: [] };
      const u = store.users.find((x) => x.id === s.user_id);
      if (!u) return { results: [] };
      return { results: [{ token: s.token, user_id: u.id, username: u.username }] };
    }
    if (/^UPDATE user_sessions SET last_used_at = \? WHERE token = \?/i.test(q)) {
      const s = store.user_sessions.find((x) => x.token === params[1]);
      if (s) s.last_used_at = params[0];
      return { results: [], success: true };
    }
    if (/^DELETE FROM user_sessions WHERE token = \?/i.test(q)) {
      store.user_sessions = store.user_sessions.filter((x) => x.token !== params[0]);
      return { results: [], success: true };
    }
    if (/^SELECT track_json FROM user_favorites WHERE user_id = \?/i.test(q)) {
      const rows = store.user_favorites
        .filter((x) => x.user_id === params[0])
        .sort((a, b) => a.sort_order - b.sort_order || a.updated_at - b.updated_at);
      return { results: rows };
    }
    if (/^DELETE FROM user_favorites WHERE user_id = \?/i.test(q)) {
      store.user_favorites = store.user_favorites.filter((x) => x.user_id !== params[0]);
      return { results: [], success: true };
    }
    if (/^INSERT INTO user_favorites/i.test(q)) {
      store.user_favorites.push({
        user_id: params[0],
        track_uid: params[1],
        track_json: params[2],
        sort_order: params[3],
        updated_at: params[4],
      });
      return { results: [], success: true };
    }
    if (/^SELECT id, name, tracks_json FROM user_playlists WHERE user_id = \?/i.test(q)) {
      const rows = store.user_playlists
        .filter((x) => x.user_id === params[0])
        .sort((a, b) => a.sort_order - b.sort_order || a.updated_at - b.updated_at);
      return { results: rows };
    }
    if (/^DELETE FROM user_playlists WHERE user_id = \?/i.test(q)) {
      store.user_playlists = store.user_playlists.filter((x) => x.user_id !== params[0]);
      return { results: [], success: true };
    }
    if (/^INSERT INTO user_playlists/i.test(q)) {
      store.user_playlists.push({
        id: params[0],
        user_id: params[1],
        name: params[2],
        tracks_json: params[3],
        sort_order: params[4],
        updated_at: params[5],
      });
      return { results: [], success: true };
    }
    if (/^SELECT track_json, played_at FROM user_play_history WHERE user_id = \?/i.test(q)) {
      const rows = store.user_play_history
        .filter((x) => x.user_id === params[0])
        .sort((a, b) => b.played_at - a.played_at)
        .slice(0, 100);
      return { results: rows };
    }
    if (/^DELETE FROM user_play_history WHERE user_id = \? AND track_uid NOT IN/i.test(q)) {
      const userId = params[0];
      const keep = new Set(
        store.user_play_history
          .filter((x) => x.user_id === userId)
          .sort((a, b) => b.played_at - a.played_at)
          .slice(0, 100)
          .map((x) => x.track_uid)
      );
      store.user_play_history = store.user_play_history.filter(
        (x) => x.user_id !== userId || keep.has(x.track_uid)
      );
      return { results: [], success: true };
    }
    if (/^DELETE FROM user_play_history WHERE user_id = \?$/i.test(q)) {
      store.user_play_history = store.user_play_history.filter((x) => x.user_id !== params[0]);
      return { results: [], success: true };
    }
    if (/^INSERT INTO user_play_history/i.test(q)) {
      const [user_id, track_uid, track_json, played_at] = params;
      const idx = store.user_play_history.findIndex(
        (x) => x.user_id === user_id && x.track_uid === track_uid
      );
      if (idx >= 0) {
        store.user_play_history[idx] = { user_id, track_uid, track_json, played_at };
      } else {
        store.user_play_history.push({ user_id, track_uid, track_json, played_at });
      }
      return { results: [], success: true };
    }
    if (/^SELECT payload_json, updated_at FROM recommend_cache WHERE key = \?/i.test(q)) {
      const row = store.recommend_cache[params[0]] || null;
      return { results: row ? [row] : [] };
    }
    if (/^INSERT INTO recommend_cache/i.test(q)) {
      store.recommend_cache[params[0]] = {
        key: params[0],
        payload_json: params[1],
        updated_at: params[2],
      };
      return { results: [], success: true };
    }
    throw new Error(`Unsupported mock D1 query: ${q}`);
  }

  return {
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async first() {
          const r = runQuery(sql, bound);
          return r.results?.[0] || null;
        },
        async all() {
          return runQuery(sql, bound);
        },
        async run() {
          return runQuery(sql, bound);
        },
        _exec() {
          return runQuery(sql, bound);
        },
      };
      return stmt;
    },
    async batch(stmts) {
      return stmts.map((s) => s._exec());
    },
  };
}

const localEnv = { DB: createLocalMockD1() };

const API_ROUTES = {
  '/api/music': musicHandler,
  '/api/auth': authHandler,
  '/api/sync': syncHandler,
  '/api/recommend': recommendHandler,
};

const server = http.createServer(async (req, res) => {
  try {
    const fullUrl = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

    const handler = API_ROUTES[fullUrl.pathname];
    if (handler) {
      let body = undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks);
      }
      const webReq = new Request(fullUrl.toString(), {
        method: req.method,
        headers: req.headers,
        body,
      });
      const webRes = await handler({
        request: webReq,
        env: localEnv,
        waitUntil(promise) {
          Promise.resolve(promise).catch(() => {});
        },
      });
      const headers = {};
      webRes.headers.forEach((v, k) => {
        headers[k] = v;
      });
      res.writeHead(webRes.status, headers);
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
      return;
    }

    let relPath = decodeURIComponent(fullUrl.pathname);
    if (relPath === '/') relPath = '/index.html';
    const filePath = path.resolve(ROOT, '.' + relPath);
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      res.writeHead(404);
      res.end('Not Found');
    } else {
      res.writeHead(500);
      res.end(err?.message || 'Internal Server Error');
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`MusicSquare local dev server running at http://${HOST}:${PORT}/`);
});

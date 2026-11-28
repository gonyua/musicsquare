#!/usr/bin/env node
/**
 * Local dev server that serves static assets and mounts Cloudflare Pages Functions
 * (/functions/api/music.js -> /api/music) for 1:1 local testing.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequest as musicHandler } from '../functions/api/music.js';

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

const server = http.createServer(async (req, res) => {
  try {
    const fullUrl = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

    if (fullUrl.pathname === '/api/music') {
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
      const webRes = await musicHandler({ request: webReq });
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

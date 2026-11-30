const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

const MAX_HISTORY_ITEMS = 100;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function getBearerToken(request, body) {
  const auth = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m && m[1]) return m[1].trim();
  if (body && typeof body.token === 'string' && body.token.trim()) return body.token.trim();
  return '';
}

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeTrack(raw) {
  if (!raw || typeof raw !== 'object' || !raw.uid || !raw.source) return null;
  return {
    uid: String(raw.uid),
    source: String(raw.source),
    title: String(raw.title || ''),
    artist: String(raw.artist || ''),
    album: String(raw.album || ''),
    cover: raw.cover || null,
    pageUrl: raw.pageUrl || null,
    keyword: String(raw.keyword || ''),
    displayIndex: Number.isFinite(raw.displayIndex) ? raw.displayIndex : null,
    apicxIndex: Number.isFinite(raw.apicxIndex) ? raw.apicxIndex : null,
    requestNum: Number.isFinite(raw.requestNum) ? raw.requestNum : null,
    songid: raw.songid || null,
    songMid: raw.songMid || null,
    qqId: raw.qqId || null,
    qqSearchKey: String(raw.qqSearchKey || ''),
    qqIndex: Number.isFinite(raw.qqIndex) ? raw.qqIndex : null,
    jooxIndex: Number.isFinite(raw.jooxIndex) ? raw.jooxIndex : null,
    jooxSongId: raw.jooxSongId || null,
    jooxSongMid: raw.jooxSongMid || null,
    quality: raw.quality || null,
    qualityLabel: raw.qualityLabel || null,
    pay: raw.pay || null,
    qqQualityText: raw.qqQualityText || null,
    jooxQualityText: raw.jooxQualityText || null,
    importKey: String(raw.importKey || ''),
    region: raw.region || null,
    chartLabel: raw.chartLabel || null,
    playedAt: Number.isFinite(raw.playedAt) ? raw.playedAt : undefined,
  };
}

async function authenticate(db, token) {
  if (!token) return null;
  const row = await db
    .prepare(
      'SELECT s.token, u.id AS user_id, u.username FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? LIMIT 1'
    )
    .bind(token)
    .first();
  if (!row) return null;
  await db
    .prepare('UPDATE user_sessions SET last_used_at = ? WHERE token = ?')
    .bind(Date.now(), token)
    .run();
  return { id: row.user_id, username: row.username };
}

async function replaceFavorites(db, userId, favorites) {
  const now = Date.now();
  const list = Array.isArray(favorites) ? favorites.map(sanitizeTrack).filter(Boolean) : [];
  const seen = new Set();
  const deduped = [];
  for (const t of list) {
    if (seen.has(t.uid)) continue;
    seen.add(t.uid);
    deduped.push(t);
  }

  const stmts = [db.prepare('DELETE FROM user_favorites WHERE user_id = ?').bind(userId)];
  deduped.forEach((track, idx) => {
    stmts.push(
      db
        .prepare(
          'INSERT INTO user_favorites (user_id, track_uid, track_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .bind(userId, track.uid, JSON.stringify(track), idx, now)
    );
  });
  await db.batch(stmts);
  return deduped.length;
}

async function replacePlaylists(db, userId, playlists) {
  const now = Date.now();
  const list = Array.isArray(playlists) ? playlists : [];
  const seen = new Set();
  const cleaned = [];
  for (const pl of list) {
    if (!pl || typeof pl !== 'object') continue;
    const id = String(pl.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(pl.name || '未命名歌单').trim() || '未命名歌单';
    const tracks = Array.isArray(pl.tracks) ? pl.tracks.map(sanitizeTrack).filter(Boolean) : [];
    cleaned.push({ id, name, tracks });
  }

  const stmts = [db.prepare('DELETE FROM user_playlists WHERE user_id = ?').bind(userId)];
  cleaned.forEach((pl, idx) => {
    stmts.push(
      db
        .prepare(
          'INSERT INTO user_playlists (id, user_id, name, tracks_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind(pl.id, userId, pl.name, JSON.stringify(pl.tracks), idx, now)
    );
  });
  await db.batch(stmts);
  return cleaned.length;
}

async function replaceHistory(db, userId, history) {
  const list = Array.isArray(history) ? history : [];
  const seen = new Set();
  const cleaned = [];
  for (const item of list) {
    const t = sanitizeTrack(item);
    if (!t || seen.has(t.uid)) continue;
    seen.add(t.uid);
    const playedAt = Number.isFinite(item?.playedAt) ? item.playedAt : Date.now() - cleaned.length;
    t.playedAt = playedAt;
    cleaned.push({ track: t, playedAt });
    if (cleaned.length >= MAX_HISTORY_ITEMS) break;
  }

  const stmts = [db.prepare('DELETE FROM user_play_history WHERE user_id = ?').bind(userId)];
  for (const row of cleaned) {
    stmts.push(
      db
        .prepare(
          'INSERT INTO user_play_history (user_id, track_uid, track_json, played_at) VALUES (?, ?, ?, ?)'
        )
        .bind(userId, row.track.uid, JSON.stringify(row.track), row.playedAt)
    );
  }
  await db.batch(stmts);
  return cleaned.length;
}

async function recordSingleHistory(db, userId, rawTrack, playedAtInput) {
  const track = sanitizeTrack(rawTrack);
  if (!track) return false;
  const playedAt = Number.isFinite(playedAtInput) ? playedAtInput : Date.now();
  track.playedAt = playedAt;

  await db.batch([
    db
      .prepare(
        'INSERT INTO user_play_history (user_id, track_uid, track_json, played_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, track_uid) DO UPDATE SET track_json = excluded.track_json, played_at = excluded.played_at'
      )
      .bind(userId, track.uid, JSON.stringify(track), playedAt),
    db
      .prepare(
        `DELETE FROM user_play_history WHERE user_id = ? AND track_uid NOT IN (SELECT track_uid FROM user_play_history WHERE user_id = ? ORDER BY played_at DESC LIMIT ${MAX_HISTORY_ITEMS})`
      )
      .bind(userId, userId),
  ]);
  return true;
}

async function pullAll(db, userId) {
  const [favRes, plRes, histRes] = await Promise.all([
    db
      .prepare('SELECT track_json FROM user_favorites WHERE user_id = ? ORDER BY sort_order ASC, updated_at ASC')
      .bind(userId)
      .all(),
    db
      .prepare('SELECT id, name, tracks_json FROM user_playlists WHERE user_id = ? ORDER BY sort_order ASC, updated_at ASC')
      .bind(userId)
      .all(),
    db
      .prepare(`SELECT track_json, played_at FROM user_play_history WHERE user_id = ? ORDER BY played_at DESC LIMIT ${MAX_HISTORY_ITEMS}`)
      .bind(userId)
      .all(),
  ]);

  const favorites = (favRes.results || [])
    .map((r) => safeJsonParse(r.track_json, null))
    .filter(Boolean);

  const playlists = (plRes.results || []).map((r) => ({
    id: r.id,
    name: r.name,
    tracks: safeJsonParse(r.tracks_json, []),
  }));

  const history = (histRes.results || [])
    .map((r) => {
      const t = safeJsonParse(r.track_json, null);
      if (!t) return null;
      t.playedAt = r.played_at;
      return t;
    })
    .filter(Boolean);

  return { favorites, playlists, history };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const db = env?.DB;
  if (!db) {
    return jsonResponse({ ok: false, error: 'D1 database binding DB is missing' }, 500);
  }

  let body = {};
  if (request.method === 'POST') {
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object') body = parsed;
    } catch {
      body = {};
    }
  }

  const url = new URL(request.url);
  const action = String(body.action || url.searchParams.get('action') || 'pull').trim();
  const token = getBearerToken(request, body);

  try {
    const user = await authenticate(db, token);
    if (!user) {
      return jsonResponse({ ok: false, error: '登录已失效，请重新登录' }, 401);
    }

    if (action === 'pull') {
      const data = await pullAll(db, user.id);
      return jsonResponse({
        ok: true,
        user,
        ...data,
        serverTime: Date.now(),
      });
    }

    if (action === 'saveFavorites') {
      const count = await replaceFavorites(db, user.id, body.favorites);
      return jsonResponse({ ok: true, count, serverTime: Date.now() });
    }

    if (action === 'savePlaylists') {
      const count = await replacePlaylists(db, user.id, body.playlists);
      return jsonResponse({ ok: true, count, serverTime: Date.now() });
    }

    if (action === 'recordHistory') {
      const saved = await recordSingleHistory(db, user.id, body.track, body.playedAt);
      return jsonResponse({ ok: true, saved, serverTime: Date.now() });
    }

    if (action === 'saveHistory') {
      const count = await replaceHistory(db, user.id, body.history);
      return jsonResponse({ ok: true, count, serverTime: Date.now() });
    }

    if (action === 'pushAll') {
      const favCount = Array.isArray(body.favorites)
        ? await replaceFavorites(db, user.id, body.favorites)
        : null;
      const plCount = Array.isArray(body.playlists)
        ? await replacePlaylists(db, user.id, body.playlists)
        : null;
      const histCount = Array.isArray(body.history)
        ? await replaceHistory(db, user.id, body.history)
        : null;
      return jsonResponse({
        ok: true,
        counts: { favorites: favCount, playlists: plCount, history: histCount },
        serverTime: Date.now(),
      });
    }

    return jsonResponse({ ok: false, error: 'unsupported action' }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, error: err?.message || 'sync error' }, 500);
  }
}

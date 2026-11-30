const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

const STALE_MS = 14 * 60 * 60 * 1000; // 14 hours safety net (cron refreshes every 12h at 06:00 & 18:00 CST)

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function normalizeHttps(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return 'https:' + trimmed;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

function pickQueryParam(rawUrl, key) {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).searchParams.get(key) || '';
  } catch {
    const m = String(rawUrl).match(new RegExp('[?&]' + key + '=([^&]+)'));
    return m ? decodeURIComponent(m[1]) : '';
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, */*;q=0.8',
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNeteaseChart(playlistId, region, chartLabel, maxCount) {
  try {
    const url = `https://api.qijieya.cn/meting/?type=playlist&id=${encodeURIComponent(playlistId)}&server=netease`;
    const list = await fetchJsonWithTimeout(url, 15000);
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length && out.length < maxCount; i++) {
      const it = list[i];
      if (!it || !it.name) continue;
      const songId = pickQueryParam(it.url, 'id') || `${playlistId}-${i + 1}`;
      const uid = `netease-${songId}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      out.push({
        uid,
        source: 'netease',
        songid: String(songId),
        title: String(it.name || '').trim(),
        artist: String(it.artist || '').trim(),
        album: '',
        cover: normalizeHttps(it.pic),
        lrcUrl: normalizeHttps(it.lrc),
        keyword: `${it.name || ''} ${it.artist || ''}`.trim(),
        region,
        chartLabel,
        rank: i + 1,
      });
    }
    return out;
  } catch (err) {
    console.warn(`fetchNeteaseChart ${playlistId} failed:`, err?.message || err);
    return [];
  }
}

async function fetchAppleFallback(country, region, chartLabel, maxCount) {
  try {
    const url = `https://rss.marketingtools.apple.com/api/v2/${country}/music/most-played/${maxCount}/songs.json`;
    const json = await fetchJsonWithTimeout(url, 10000);
    const list = Array.isArray(json?.feed?.results) ? json.feed.results : [];
    return list
      .filter((it) => it && it.id && it.name)
      .slice(0, maxCount)
      .map((it, i) => ({
        uid: `apple-${country}-${it.id}`,
        source: 'kuwo',
        songid: '',
        title: String(it.name || '').trim(),
        artist: String(it.artistName || '').trim(),
        album: '',
        cover: normalizeHttps(it.artworkUrl100),
        keyword: `${it.name || ''} ${it.artistName || ''}`.trim(),
        displayIndex: 1,
        region,
        chartLabel,
        rank: i + 1,
      }));
  } catch {
    return [];
  }
}

function dedupeTracks(list) {
  const seenUid = new Set();
  const seenKey = new Set();
  const out = [];
  for (const track of list) {
    if (!track || !track.uid || !track.title) continue;
    const normKey = `${track.title.toLowerCase().trim()}::${(track.artist || '').toLowerCase().trim()}`;
    if (seenUid.has(track.uid) || seenKey.has(normKey)) continue;
    seenUid.add(track.uid);
    seenKey.add(normKey);
    out.push(track);
  }
  return out;
}

export async function fetchFullRecommendPool() {
  const [cnHot, cnNew, usBillboard, usHot, jpOricon, krHot] = await Promise.all([
    fetchNeteaseChart('3778678', 'cn', '华语热歌', 80),
    fetchNeteaseChart('3779629', 'cn', '华语新歌', 70),
    fetchNeteaseChart('60198', 'us', '美国Billboard', 45),
    fetchNeteaseChart('2809513713', 'us', '欧美热榜', 45),
    fetchNeteaseChart('60131', 'jpkr', '日本Oricon', 35),
    fetchNeteaseChart('745956260', 'jpkr', '韩语热榜', 45),
  ]);

  let usPool = dedupeTracks([...usBillboard, ...usHot]);
  let jpPool = dedupeTracks(jpOricon);
  let krPool = dedupeTracks(krHot);

  if (usPool.length < 15) {
    usPool = dedupeTracks([...usPool, ...(await fetchAppleFallback('us', 'us', '美国热榜', 25))]);
  }
  if (jpPool.length < 10) {
    jpPool = dedupeTracks([...jpPool, ...(await fetchAppleFallback('jp', 'jpkr', '日本热榜', 20))]);
  }
  if (krPool.length < 10) {
    krPool = dedupeTracks([...krPool, ...(await fetchAppleFallback('kr', 'jpkr', '韩国热榜', 20))]);
  }

  return {
    version: 1,
    updatedAt: Date.now(),
    updatedAtIso: new Date().toISOString(),
    buckets: {
      cnHot: dedupeTracks(cnHot),
      cnNew: dedupeTracks(cnNew),
      us: usPool,
      jp: jpPool,
      kr: krPool,
    },
  };
}

function seededPick(arr, count, seed, globalSeen) {
  if (!Array.isArray(arr) || !arr.length || count <= 0) return [];
  const n = arr.length;
  const start = seed > 0 ? (seed * Math.max(5, Math.floor(count * 0.7))) % n : 0;
  const rotated = arr.slice(start).concat(arr.slice(0, start));

  // Light deterministic shuffle when seed > 0 for fresh feel on "换一批"
  if (seed > 0) {
    let s = (seed * 2654435761) >>> 0;
    for (let i = Math.min(rotated.length, count * 2) - 1; i > 0; i--) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const j = s % (i + 1);
      const tmp = rotated[i];
      rotated[i] = rotated[j];
      rotated[j] = tmp;
    }
  }

  const picked = [];
  for (const item of rotated) {
    if (!item || !item.uid) continue;
    const key = `${(item.title || '').toLowerCase()}::${(item.artist || '').toLowerCase()}`;
    if (globalSeen.has(item.uid) || globalSeen.has(key)) continue;
    globalSeen.add(item.uid);
    globalSeen.add(key);
    picked.push(item);
    if (picked.length >= count) break;
  }
  return picked;
}

/**
 * Build a 50-track batch strictly matching 60% CN (30: 15 hot + 15 new),
 * 20% US (10), and 20% JP/KR (10: 5 JP + 5 KR), interleaved 3:1:1 every 5 items.
 */
function buildRecommendBatch(pool, seed = 0, total = 50) {
  const buckets = pool?.buckets || {};
  const cnTarget = Math.round(total * 0.6); // 30
  const usTarget = Math.round(total * 0.2); // 10
  const jpkrTarget = Math.max(0, total - cnTarget - usTarget); // 10

  const seen = new Set();

  // CN 60%: half hot songs, half new songs
  const cnHotHalf = Math.ceil(cnTarget / 2);
  const cnNewHalf = cnTarget - cnHotHalf;
  const cnHotPicked = seededPick(buckets.cnHot || [], cnHotHalf, seed, seen);
  const cnNewPicked = seededPick(buckets.cnNew || [], cnNewHalf, seed + 1, seen);
  let cnList = [];
  const maxCn = Math.max(cnHotPicked.length, cnNewPicked.length);
  for (let i = 0; i < maxCn; i++) {
    if (cnHotPicked[i]) cnList.push(cnHotPicked[i]);
    if (cnNewPicked[i]) cnList.push(cnNewPicked[i]);
  }
  if (cnList.length < cnTarget) {
    cnList = cnList.concat(
      seededPick([...(buckets.cnHot || []), ...(buckets.cnNew || [])], cnTarget - cnList.length, seed + 2, seen)
    );
  }

  // US 20%
  const usList = seededPick(buckets.us || [], usTarget, seed + 3, seen);

  // JP/KR 20%: half JP, half KR
  const jpHalf = Math.ceil(jpkrTarget / 2);
  const krHalf = jpkrTarget - jpHalf;
  const jpPicked = seededPick(buckets.jp || [], jpHalf, seed + 4, seen);
  const krPicked = seededPick(buckets.kr || [], krHalf, seed + 5, seen);
  let jpkrList = [];
  const maxJk = Math.max(jpPicked.length, krPicked.length);
  for (let i = 0; i < maxJk; i++) {
    if (jpPicked[i]) jpkrList.push(jpPicked[i]);
    if (krPicked[i]) jpkrList.push(krPicked[i]);
  }
  if (jpkrList.length < jpkrTarget) {
    jpkrList = jpkrList.concat(
      seededPick([...(buckets.kr || []), ...(buckets.jp || [])], jpkrTarget - jpkrList.length, seed + 6, seen)
    );
  }

  // Interleave in 3 CN : 1 US : 1 JP/KR blocks (exact 60% / 20% / 20% rhythm)
  const interleaved = [];
  let ci = 0;
  let ui = 0;
  let ji = 0;
  while (ci < cnList.length || ui < usList.length || ji < jpkrList.length) {
    if (ci < cnList.length) interleaved.push(cnList[ci++]);
    if (ci < cnList.length) interleaved.push(cnList[ci++]);
    if (ui < usList.length) interleaved.push(usList[ui++]);
    if (ci < cnList.length) interleaved.push(cnList[ci++]);
    if (ji < jpkrList.length) interleaved.push(jpkrList[ji++]);
  }

  return {
    tracks: interleaved,
    breakdown: {
      total: interleaved.length,
      cn: cnList.length,
      us: usList.length,
      jpkr: jpkrList.length,
    },
  };
}

async function loadPoolFromD1(db) {
  if (!db) return null;
  try {
    const row = await db
      .prepare('SELECT payload_json, updated_at FROM recommend_cache WHERE key = ? LIMIT 1')
      .bind('pool')
      .first();
    if (!row || !row.payload_json) return null;
    const parsed = JSON.parse(row.payload_json);
    if (!parsed || !parsed.buckets) return null;
    parsed.updatedAt = parsed.updatedAt || row.updated_at;
    return parsed;
  } catch (err) {
    console.warn('loadPoolFromD1 failed:', err?.message || err);
    return null;
  }
}

async function savePoolToD1(db, pool) {
  if (!db || !pool) return;
  const totalCount =
    (pool.buckets?.cnHot?.length || 0) +
    (pool.buckets?.cnNew?.length || 0) +
    (pool.buckets?.us?.length || 0) +
    (pool.buckets?.jp?.length || 0) +
    (pool.buckets?.kr?.length || 0);
  if (totalCount < 20) return;
  await db
    .prepare(
      'INSERT INTO recommend_cache (key, payload_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at'
    )
    .bind('pool', JSON.stringify(pool), pool.updatedAt)
    .run();
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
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
  const action = String(body.action || url.searchParams.get('action') || 'list').trim().toLowerCase();
  const seed = Math.max(0, parseInt(body.seed ?? url.searchParams.get('seed') ?? '0', 10) || 0);
  const limit = Math.max(10, Math.min(80, parseInt(body.limit ?? url.searchParams.get('limit') ?? '50', 10) || 50));
  const db = env?.DB;

  try {
    // Explicit warm-up trigger: fetch fresh charts and store in D1
    if (action === 'warm') {
      const freshPool = await fetchFullRecommendPool();
      await savePoolToD1(db, freshPool);
      const batch = buildRecommendBatch(freshPool, 0, limit);
      return jsonResponse({
        ok: true,
        source: 'live-warmed',
        updatedAt: freshPool.updatedAt,
        breakdown: batch.breakdown,
        poolCounts: {
          cnHot: freshPool.buckets.cnHot.length,
          cnNew: freshPool.buckets.cnNew.length,
          us: freshPool.buckets.us.length,
          jp: freshPool.buckets.jp.length,
          kr: freshPool.buckets.kr.length,
        },
        tracks: batch.tracks,
      });
    }

    // Fast path: directly read pre-warmed recommendation pool from D1
    let pool = await loadPoolFromD1(db);
    let sourceLabel = 'd1-cache';

    if (pool) {
      const age = Date.now() - (pool.updatedAt || 0);
      if (age > STALE_MS && typeof context.waitUntil === 'function') {
        context.waitUntil(
          fetchFullRecommendPool()
            .then((fresh) => savePoolToD1(db, fresh))
            .catch(() => {})
        );
      }
    } else {
      // Cold fallback if D1 has not been warmed yet
      pool = await fetchFullRecommendPool();
      sourceLabel = 'live-cold-init';
      if (db) {
        if (typeof context.waitUntil === 'function') {
          context.waitUntil(savePoolToD1(db, pool).catch(() => {}));
        } else {
          await savePoolToD1(db, pool).catch(() => {});
        }
      }
    }

    const batch = buildRecommendBatch(pool, seed, limit);
    return jsonResponse({
      ok: true,
      source: sourceLabel,
      seed,
      updatedAt: pool.updatedAt || Date.now(),
      breakdown: batch.breakdown,
      tracks: batch.tracks,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err?.message || 'recommend error', tracks: [] }, 502);
  }
}

/**
 * Cloudflare Worker: musicsquare-recommend-cron
 * Runs twice daily at 06:00 and 18:00 Asia/Shanghai (22:00 UTC and 10:00 UTC)
 * to pre-fetch CN (60%), US (20%), JP/KR (20%) hot & new songs and store them
 * in D1 `recommend_cache` for instant loading in MusicSquare.
 */

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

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
  } catch (err) {
    console.warn(`fetchAppleFallback ${country} failed:`, err?.message || err);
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

async function fetchFullRecommendPool() {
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
    const fb = await fetchAppleFallback('us', 'us', '美国热榜', 25);
    usPool = dedupeTracks([...usPool, ...fb]);
  }
  if (jpPool.length < 10) {
    const fb = await fetchAppleFallback('jp', 'jpkr', '日本热榜', 20);
    jpPool = dedupeTracks([...jpPool, ...fb]);
  }
  if (krPool.length < 10) {
    const fb = await fetchAppleFallback('kr', 'jpkr', '韩国热榜', 20);
    krPool = dedupeTracks([...krPool, ...fb]);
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

async function refreshD1RecommendCache(db) {
  const pool = await fetchFullRecommendPool();
  const totalCount =
    pool.buckets.cnHot.length +
    pool.buckets.cnNew.length +
    pool.buckets.us.length +
    pool.buckets.jp.length +
    pool.buckets.kr.length;
  if (totalCount < 20) {
    throw new Error(`Recommend pool too small (${totalCount}), aborting overwrite`);
  }
  await db
    .prepare(
      'INSERT INTO recommend_cache (key, payload_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at'
    )
    .bind('pool', JSON.stringify(pool), pool.updatedAt)
    .run();

  return {
    ok: true,
    updatedAt: pool.updatedAt,
    updatedAtIso: pool.updatedAtIso,
    counts: {
      cnHot: pool.buckets.cnHot.length,
      cnNew: pool.buckets.cnNew.length,
      us: pool.buckets.us.length,
      jp: pool.buckets.jp.length,
      kr: pool.buckets.kr.length,
    },
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      refreshD1RecommendCache(env.DB)
        .then((res) => console.log('Scheduled recommend refresh ok:', JSON.stringify(res)))
        .catch((err) => console.error('Scheduled recommend refresh failed:', err))
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/run' && request.method === 'POST') {
      try {
        const res = await refreshD1RecommendCache(env.DB);
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }), {
          status: 500,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
    }
    return new Response(
      JSON.stringify({
        ok: true,
        service: 'musicsquare-recommend-cron',
        schedules: ['0 22 * * * (06:00 CST)', '0 10 * * * (18:00 CST)'],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  },
};

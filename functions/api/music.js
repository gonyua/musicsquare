const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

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

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function cleanHtmlLrc(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const text = decodeHtmlEntities(
    raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\uFEFF/g, '')
    .trim();
  if (!text || /该歌曲暂无歌词|歌词获取失败|暂无歌词/.test(text)) return null;
  return text;
}

function formatKuwoLrcList(lrclist) {
  if (!Array.isArray(lrclist) || !lrclist.length) return null;
  const lines = [];
  for (const item of lrclist) {
    const sec = parseFloat(item?.time);
    const text = (item?.lineLyric || '').trim();
    if (!Number.isFinite(sec) || !text) continue;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const cs = Math.floor((sec - Math.floor(sec)) * 100);
    lines.push(`[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}]${text}`);
  }
  return lines.length ? lines.join('\n') : null;
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/html, */*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(opts.headers || {}),
      },
      redirect: opts.redirect || 'follow',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchKuwoOfficialLrc(rid) {
  if (!rid) return null;
  try {
    const res = await fetchWithTimeout(
      `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(rid)}`,
      {},
      6000
    );
    const j = await res.json();
    return formatKuwoLrcList(j?.data?.lrclist);
  } catch {
    return null;
  }
}

function inferQualityMeta(url, hint = '') {
  const combined = `${hint} ${url || ''}`.toLowerCase();
  if (/\.flac(?:\?|$)|lossless|无损|sq|hr|hi-res|m800.*flac/.test(combined)) {
    return { quality: 'lossless', qualityLabel: 'LOSSLESS' };
  }
  if (/m800|320|exhigh|超高|极高/.test(combined)) {
    return { quality: '320k', qualityLabel: '320K' };
  }
  return { quality: '128k', qualityLabel: '128K' };
}

// ===================== 1. 米兔音乐 (qqmp3.vip) =====================

async function searchQqmp3(kw, limit) {
  const queries = [kw];
  const firstToken = kw.trim().split(/\s+/)[0];
  if (firstToken && firstToken !== kw.trim()) queries.push(firstToken);

  for (const q of queries) {
    try {
      const url = `https://www.qqmp3.vip/api/songs.php?type=search&keyword=${encodeURIComponent(q)}`;
      const res = await fetchWithTimeout(url, {
        headers: { Referer: 'https://www.qqmp3.vip/', 'X-Requested-With': 'XMLHttpRequest' },
      });
      const json = await res.json();
      const list = Array.isArray(json?.data) ? json.data : [];
      if (list.length) {
        return list.slice(0, limit).map((it, idx) => ({
          id: String(it.rid || it.id || ''),
          title: String(it.name || it.title || '').trim(),
          artist: String(it.artist || it.singer || '').trim(),
          album: String(it.album || '').trim(),
          cover: normalizeHttps(it.pic || it.cover),
          displayIndex: idx + 1,
        })).filter((x) => x.id && x.title);
      }
    } catch {
      // try next query
    }
  }
  return [];
}

async function detailQqmp3(id) {
  const levels = ['exhigh', 'standard'];
  let bestUrl = null;
  let bestLrc = null;
  let usedLevel = '';

  for (const level of levels) {
    try {
      const url = `https://www.qqmp3.vip/api/kw.php?rid=${encodeURIComponent(id)}&type=json&level=${level}&lrc=true`;
      const res = await fetchWithTimeout(url, {
        headers: { Referer: 'https://www.qqmp3.vip/', 'X-Requested-With': 'XMLHttpRequest' },
      });
      const json = await res.json();
      const d = json?.data || {};
      const candidateUrl = normalizeHttps(d.url || json?.url);
      const candidateLrc = cleanHtmlLrc(d.lrc || json?.lrc);
      if (candidateLrc && !bestLrc) bestLrc = candidateLrc;
      if (candidateUrl) {
        bestUrl = candidateUrl;
        usedLevel = level;
        break;
      }
    } catch {
      // try fallback level
    }
  }

  if (!bestLrc) {
    bestLrc = await fetchKuwoOfficialLrc(id);
  }
  if (!bestUrl) {
    throw new Error('qqmp3 audio url unavailable');
  }

  const q = inferQualityMeta(bestUrl, usedLevel);
  return {
    url: bestUrl,
    lrc: bestLrc,
    quality: q.quality,
    qualityLabel: q.qualityLabel,
    pageUrl: 'https://www.qqmp3.vip/',
  };
}

// ===================== 2 & 3. 歌曲宝 (gequbao.com) & 放屁音乐 (fangpiw.com) =====================

function parseGqbSearchHtml(html, limit) {
  const results = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*href=["']\/music\/(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = anchorRe.exec(html)) !== null) {
    const id = match[1];
    if (seen.has(id)) continue;

    const fullTag = match[0];
    const inner = match[2] || '';
    const titleAttrMatch = fullTag.match(/\btitle=["']([^"']+)["']/i);

    let title = '';
    let artist = '';
    if (titleAttrMatch) {
      const rawTitle = decodeHtmlEntities(titleAttrMatch[1]).trim();
      const sepIdx = rawTitle.lastIndexOf(' - ');
      if (sepIdx > 0) {
        title = rawTitle.slice(0, sepIdx).trim();
        artist = rawTitle.slice(sepIdx + 3).trim();
      } else {
        title = rawTitle;
      }
    }

    if (!title) {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
      if (!text || /播放|下载/.test(text)) continue;
      const sepIdx = text.lastIndexOf(' - ');
      if (sepIdx > 0) {
        title = text.slice(0, sepIdx).trim();
        artist = text.slice(sepIdx + 3).trim();
      } else {
        title = text;
      }
    }

    if (!title || /播放&下载|播放下载/.test(title)) continue;
    seen.add(id);
    results.push({
      id,
      title,
      artist,
      album: '',
      cover: null,
      displayIndex: results.length + 1,
    });
    if (results.length >= limit) break;
  }

  return results;
}

async function searchGqbStyle(host, kw, limit) {
  const url = `${host}/s/${encodeURIComponent(kw)}`;
  const res = await fetchWithTimeout(url, {
    headers: { Referer: `${host}/` },
  });
  if (!res.ok) return [];
  const html = await res.text();
  return parseGqbSearchHtml(html, limit);
}

async function detailGqbStyle(host, id) {
  const pageUrl = `${host}/music/${encodeURIComponent(id)}`;
  const pageRes = await fetchWithTimeout(pageUrl, {
    headers: { Referer: `${host}/` },
  });
  if (!pageRes.ok) throw new Error(`detail page HTTP ${pageRes.status}`);

  const html = await pageRes.text();
  const appMatch = html.match(/window\.appData\s*=\s*JSON\.parse\('([\s\S]*?)'\)/);
  if (!appMatch) throw new Error('appData not found');

  const decodedJsonStr = JSON.parse(`"${appMatch[1]}"`);
  const appData = JSON.parse(decodedJsonStr);
  if (!appData?.play_id) throw new Error('play_id missing');

  const lrcMatch = html.match(/id=["']content-lrc["'][^>]*>([\s\S]*?)<\/div>/i);
  const lrc = cleanHtmlLrc(lrcMatch ? lrcMatch[1] : null);

  const cookieHeader = pageRes.headers.get('set-cookie');
  const postHeaders = {
    Referer: pageUrl,
    Origin: host,
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (cookieHeader) {
    postHeaders.Cookie = cookieHeader
      .split(/,(?=[^;]+=)/)
      .map((part) => part.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  }

  const playRes = await fetchWithTimeout(`${host}/member/common-play-url`, {
    method: 'POST',
    headers: postHeaders,
    body: `id=${encodeURIComponent(appData.play_id)}&purpose=play`,
  });
  const playJson = await playRes.json();
  const audioUrl = normalizeHttps(playJson?.data?.url);
  if (!audioUrl) {
    throw new Error(playJson?.msg || 'play url unavailable');
  }

  const q = inferQualityMeta(audioUrl);
  return {
    title: appData.mp3_title || '',
    artist: appData.mp3_author || '',
    cover: normalizeHttps(appData.mp3_cover),
    url: audioUrl,
    lrc,
    quality: q.quality,
    qualityLabel: q.qualityLabel,
    pageUrl,
  };
}

// ===================== 4. 布谷音乐 (buguyy.top / buguyy.cc) =====================

const BUGUYY_HOSTS = ['http://buguyy.top', 'https://buguyy.cc'];

async function fetchBuguyyJson(path) {
  let lastError = null;
  for (const host of BUGUYY_HOSTS) {
    try {
      const res = await fetchWithTimeout(`${host}${path}`, {
        headers: { Referer: `${host}/`, Origin: host },
      }, 6000);
      if (!res.ok) {
        lastError = new Error(`${host} HTTP ${res.status}`);
        continue;
      }
      return await res.json();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('buguyy request failed');
}

async function searchBuguyy(kw, limit) {
  const queries = [kw];
  const firstToken = kw.trim().split(/\s+/)[0];
  if (firstToken && firstToken !== kw.trim()) queries.push(firstToken);

  for (const q of queries) {
    try {
      const json = await fetchBuguyyJson(`/api/search?keyword=${encodeURIComponent(q)}`);
      const list = Array.isArray(json?.data) ? json.data : [];
      if (list.length) {
        return list.slice(0, limit).map((it, idx) => ({
          id: String(it.id || ''),
          title: String(it.title || '').trim(),
          artist: String(it.singer || '').trim(),
          album: '',
          cover: normalizeHttps(it.picurl),
          lrc: cleanHtmlLrc(it.about),
          displayIndex: idx + 1,
        })).filter((x) => x.id && x.title);
      }
    } catch {
      // try next query
    }
  }
  return [];
}

async function detailBuguyy(id) {
  const json = await fetchBuguyyJson(`/api/geturl?id=${encodeURIComponent(id)}`);
  const audioUrl = normalizeHttps(json?.url);
  if (!audioUrl) {
    throw new Error('buguyy audio url unavailable');
  }
  const lrc = cleanHtmlLrc(json?.lrc);
  const q = inferQualityMeta(audioUrl);
  return {
    title: json?.name || '',
    url: audioUrl,
    lrc,
    quality: q.quality,
    qualityLabel: q.qualityLabel,
    pageUrl: 'http://buguyy.top/',
  };
}

// ===================== Cloudflare Pages Function Entry =====================

export async function onRequest(context) {
  const { request } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  let bodyParams = {};
  if (request.method === 'POST') {
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object') bodyParams = parsed;
    } catch {
      bodyParams = {};
    }
  }

  const pick = (key, fallback = '') => {
    const val = bodyParams[key] ?? url.searchParams.get(key) ?? fallback;
    return String(val ?? '').trim();
  };

  const source = pick('source').toLowerCase();
  const action = pick('action', 'search').toLowerCase();
  const kw = pick('kw');
  const id = pick('id');
  const limit = Math.max(1, Math.min(50, parseInt(pick('limit', '10'), 10) || 10));

  try {
    if (action === 'search') {
      if (!kw) return jsonResponse({ ok: false, error: 'missing kw', data: [] }, 400);
      let data = [];
      if (source === 'qqmp3') data = await searchQqmp3(kw, limit);
      else if (source === 'fangpiw') data = await searchGqbStyle('https://www.fangpiw.com', kw, limit);
      else if (source === 'gequbao') data = await searchGqbStyle('https://www.gequbao.com', kw, limit);
      else if (source === 'buguyy') data = await searchBuguyy(kw, limit);
      else return jsonResponse({ ok: false, error: 'unsupported source', data: [] }, 400);

      return jsonResponse({ ok: true, source, data });
    }

    if (action === 'detail') {
      if (!id) return jsonResponse({ ok: false, error: 'missing id' }, 400);
      let data = null;
      if (source === 'qqmp3') data = await detailQqmp3(id);
      else if (source === 'fangpiw') data = await detailGqbStyle('https://www.fangpiw.com', id);
      else if (source === 'gequbao') data = await detailGqbStyle('https://www.gequbao.com', id);
      else if (source === 'buguyy') data = await detailBuguyy(id);
      else return jsonResponse({ ok: false, error: 'unsupported source' }, 400);

      return jsonResponse({ ok: true, source, data });
    }

    return jsonResponse({ ok: false, error: 'unsupported action' }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, source, error: err?.message || 'internal error' }, 502);
  }
}

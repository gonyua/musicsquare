/* MusicSquare PWA Service Worker: Cache-first shell with reliable background revalidation & update notify */
const CACHE_VERSION = 'v13';
const CACHE_NAME = `musicsquare-shell-${CACHE_VERSION}`;

/* 核心应用壳：任一失败将中止新 SW 安装，保住旧缓存，杜绝白屏 */
const PRECACHE_CORE = [
  './',
  './index.html',
  './manifest.webmanifest'
];

/* 静态资源：失败不阻塞安装 */
const PRECACHE_OPTIONAL = [
  './docs/logo.png',
  './icons/app-icon.svg?v=20261130',
  './icons/icon-192.png?v=20261130',
  './icons/icon-512.png?v=20261130',
  './icons/maskable-512.png?v=20261130',
  './icons/apple-touch-icon.png?v=20261130',
  './fonts/baloo2-400-latin.woff2',
  './fonts/baloo2-600-latin.woff2',
  './fonts/nunito-400-latin.woff2',
  './fonts/nunito-600-latin.woff2'
];

function toAbsoluteUrl(path) {
  return new URL(path, self.location).toString();
}

function isCacheable(response) {
  return !!(
    response &&
    response.ok &&
    (response.type === 'basic' || response.type === 'cors' || response.type === 'default')
  );
}

function isMediaOrFontAsset(url) {
  const p = url.pathname.toLowerCase();
  return (
    p.startsWith('/icons/') ||
    p.startsWith('/fonts/') ||
    p.startsWith('/docs/') ||
    p.endsWith('.png') ||
    p.endsWith('.svg') ||
    p.endsWith('.gif') ||
    p.endsWith('.woff2') ||
    p.endsWith('.ico')
  );
}

function isShellDocument(url, request) {
  if (request.mode === 'navigate' || request.destination === 'document') return true;
  const p = url.pathname;
  return p === '/' || p.endsWith('/index.html') || p.endsWith('/manifest.webmanifest');
}

function fetchWithTimeout(request, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(request, { signal: ctrl.signal, cache: 'no-store' }).then(
    res => {
      clearTimeout(timer);
      return res;
    },
    err => {
      clearTimeout(timer);
      throw err;
    }
  );
}

async function putShellResponse(cache, response) {
  if (!isCacheable(response)) return;
  await cache.put(toAbsoluteUrl('./index.html'), response.clone());
  await cache.put(toAbsoluteUrl('./'), response.clone());
}

async function notifyShellUpdated() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach(client => {
    client.postMessage({ type: 'SHELL_UPDATED', cache: CACHE_NAME });
  });
}

async function bodiesDiffer(a, b) {
  try {
    const [ta, tb] = await Promise.all([a.clone().text(), b.clone().text()]);
    return ta !== tb;
  } catch {
    return false;
  }
}

async function revalidateAsset(cache, request, cached, isNavDoc) {
  try {
    const fresh = await fetchWithTimeout(request, 25000);
    if (!isCacheable(fresh)) return null;
    const nextCopy = fresh.clone();
    if (!cached) {
      if (isNavDoc) await putShellResponse(cache, fresh);
      else await cache.put(request, fresh);
      return nextCopy;
    }
    const changed = isNavDoc ? await bodiesDiffer(cached, fresh) : false;
    if (isNavDoc) await putShellResponse(cache, fresh);
    else await cache.put(request, fresh);
    if (changed && isNavDoc) {
      await notifyShellUpdated();
    }
    return nextCopy;
  } catch {
    return null;
  }
}

async function matchShellFromCache(cache, request) {
  return (
    (await cache.match(request)) ||
    (await cache.match(toAbsoluteUrl('./index.html'))) ||
    (await cache.match(toAbsoluteUrl('./')))
  );
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // 强制拉取最新核心外壳，避免浏览器 HTTP 缓存干扰
    await Promise.all(
      PRECACHE_CORE.map(async path => {
        const abs = toAbsoluteUrl(path);
        const res = await fetch(abs, { cache: 'no-store' });
        if (!res || !res.ok) throw new Error(`Core precache failed: ${path}`);
        await cache.put(abs, res.clone());
      })
    );
    await Promise.all(
      PRECACHE_OPTIONAL.map(async path => {
        const abs = toAbsoluteUrl(path);
        try {
          const res = await fetch(abs, { cache: 'reload' });
          if (isCacheable(res)) await cache.put(abs, res.clone());
        } catch {
          // 可选资源失败不影响安装
        }
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(key => key.startsWith('musicsquare-shell-') && key !== CACHE_NAME)
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // 跨域音频/第三方接口与本站 /api/ 一律直通网络，绝不走缓存
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  const isNav = request.mode === 'navigate' || request.destination === 'document';
  const isMedia = isMediaOrFontAsset(url);
  const hasVersionParam = /(^|[?&])v=/.test(url.search);
  const isShellDoc = isShellDocument(url, request);

  if (isNav) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await matchShellFromCache(cache, request);
      if (cached) {
        // 关键修复：用 event.waitUntil 保持后台校验存活，避免 iOS Safari 提前终止 SW
        event.waitUntil(revalidateAsset(cache, request, cached, true));
        return cached;
      }
      const fresh = await revalidateAsset(cache, request, null, true);
      if (fresh) return fresh;
      return new Response('离线且尚未缓存应用外壳，请联网后打开一次。', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached =
      (await cache.match(request)) ||
      (isMedia ? await cache.match(request, { ignoreSearch: true }) : null);
    if (cached) {
      if (!isMedia && !hasVersionParam) {
        event.waitUntil(revalidateAsset(cache, request, cached, isShellDoc));
      }
      return cached;
    }
    const fresh = await revalidateAsset(cache, request, null, isShellDoc);
    if (fresh) return fresh;
    return Response.error();
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

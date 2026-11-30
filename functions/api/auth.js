const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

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

function generateSessionToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyPassword(inputPassword, storedPassword) {
  if (!storedPassword || typeof inputPassword !== 'string') return false;
  if (storedPassword.startsWith('sha256:')) {
    const expected = storedPassword.slice(7).toLowerCase();
    const actual = await sha256Hex(inputPassword);
    return constantTimeEqual(actual, expected);
  }
  return constantTimeEqual(inputPassword, storedPassword);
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
  const action = String(body.action || url.searchParams.get('action') || '').trim().toLowerCase();

  try {
    if (action === 'login') {
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const deviceInfo = String(body.deviceInfo || '').slice(0, 160);

      if (!username || !password) {
        return jsonResponse({ ok: false, error: '请输入账号和密码' }, 400);
      }

      const user = await db
        .prepare('SELECT id, username, password FROM users WHERE username = ? LIMIT 1')
        .bind(username)
        .first();

      if (!user || !(await verifyPassword(password, user.password))) {
        return jsonResponse({ ok: false, error: '账号或密码错误' }, 401);
      }

      const token = generateSessionToken();
      const now = Date.now();
      await db
        .prepare('INSERT INTO user_sessions (token, user_id, device_info, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)')
        .bind(token, user.id, deviceInfo, now, now)
        .run();

      return jsonResponse({
        ok: true,
        token,
        user: { id: user.id, username: user.username },
      });
    }

    if (action === 'verify') {
      const token = getBearerToken(request, body);
      if (!token) return jsonResponse({ ok: false, error: '未登录' }, 401);

      const row = await db
        .prepare(
          'SELECT s.token, u.id AS user_id, u.username FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? LIMIT 1'
        )
        .bind(token)
        .first();

      if (!row) return jsonResponse({ ok: false, error: '登录已失效，请重新登录' }, 401);

      await db
        .prepare('UPDATE user_sessions SET last_used_at = ? WHERE token = ?')
        .bind(Date.now(), token)
        .run();

      return jsonResponse({
        ok: true,
        user: { id: row.user_id, username: row.username },
      });
    }

    if (action === 'logout') {
      const token = getBearerToken(request, body);
      if (token) {
        await db.prepare('DELETE FROM user_sessions WHERE token = ?').bind(token).run();
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: 'unsupported action' }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, error: err?.message || 'auth error' }, 500);
  }
}

export { TicTacToeRoom } from './tictactoe';

export interface Env {
  GAMES_DB: D1Database;
  GAMES_KV: KVNamespace;
  TICTACTOE_ROOM: DurableObjectNamespace;
  TURNSTILE_SECRET: string;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

function err(msg: string, status = 400) {
  return json({ error: msg }, status);
}

// ── DB init ──────────────────────────────────────────────────────────────────
async function initDB(db: D1Database) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS games_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS games_snake_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    score INTEGER NOT NULL,
    played_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS games_memory_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    moves INTEGER NOT NULL,
    time_secs INTEGER NOT NULL,
    pairs INTEGER NOT NULL,
    played_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS games_ttt_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    winner TEXT NOT NULL,
    loser TEXT NOT NULL,
    played_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
}

// ── Turnstile verify ─────────────────────────────────────────────────────────
async function verifyTurnstile(token: string, secret: string, ip: string): Promise<boolean> {
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, response: token, remoteip: ip }),
  });
  const data = await res.json() as { success: boolean };
  return data.success;
}

// ── Session helpers (KV) ─────────────────────────────────────────────────────
function makeToken() {
  return crypto.randomUUID();
}

async function getSession(kv: KVNamespace, token: string): Promise<string | null> {
  return await kv.get(`session:${token}`);
}

async function createSession(kv: KVNamespace, username: string): Promise<string> {
  const token = makeToken();
  await kv.put(`session:${token}`, username, { expirationTtl: 60 * 60 * 24 * 7 }); // 7 days
  return token;
}

// ── Router ───────────────────────────────────────────────────────────────────
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // Init DB on first request (idempotent)
    try { await initDB(env.GAMES_DB); } catch { /* already exists */ }

    // ── POST /api/auth/register ─────────────────────────────────────────────
    if (path === '/api/auth/register' && method === 'POST') {
      const body = await request.json() as { username?: string; turnstile_token?: string };
      const username = body.username?.trim();
      const tsToken = body.turnstile_token;

      if (!username || username.length < 2 || username.length > 20) {
        return err('Username must be 2–20 characters');
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
        return err('Username may only contain letters, numbers, _ and -');
      }
      if (!tsToken) return err('Turnstile token required');

      const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
      const valid = await verifyTurnstile(tsToken, env.TURNSTILE_SECRET, ip);
      if (!valid) return err('Turnstile verification failed', 403);

      // Check if username exists
      const existing = await env.GAMES_DB.prepare(
        'SELECT username FROM games_users WHERE username = ?'
      ).bind(username).first();

      if (existing) return err('Username already taken', 409);

      await env.GAMES_DB.prepare(
        'INSERT INTO games_users (username) VALUES (?)'
      ).bind(username).run();

      const token = await createSession(env.GAMES_KV, username);
      return json({ token, username });
    }

    // ── POST /api/auth/login ────────────────────────────────────────────────
    if (path === '/api/auth/login' && method === 'POST') {
      const body = await request.json() as { username?: string; turnstile_token?: string };
      const username = body.username?.trim();
      const tsToken = body.turnstile_token;

      if (!username) return err('Username required');
      if (!tsToken) return err('Turnstile token required');

      const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
      const valid = await verifyTurnstile(tsToken, env.TURNSTILE_SECRET, ip);
      if (!valid) return err('Turnstile verification failed', 403);

      const existing = await env.GAMES_DB.prepare(
        'SELECT username FROM games_users WHERE username = ?'
      ).bind(username).first();

      if (!existing) return err('Username not found. Register first.', 404);

      const token = await createSession(env.GAMES_KV, username);
      return json({ token, username: existing.username });
    }

    // ── GET /api/auth/me ────────────────────────────────────────────────────
    if (path === '/api/auth/me' && method === 'GET') {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      if (!token) return err('No token', 401);
      const username = await getSession(env.GAMES_KV, token);
      if (!username) return err('Session expired', 401);
      return json({ username });
    }

    // ── GET /api/users/check?username=xxx ───────────────────────────────────
    if (path === '/api/users/check' && method === 'GET') {
      const username = url.searchParams.get('username')?.trim();
      if (!username) return err('username required');
      const existing = await env.GAMES_DB.prepare(
        'SELECT username FROM games_users WHERE username = ?'
      ).bind(username).first();
      return json({ exists: !!existing });
    }

    // ── GET /api/leaderboard/snake ──────────────────────────────────────────
    if (path === '/api/leaderboard/snake' && method === 'GET') {
      const rows = await env.GAMES_DB.prepare(
        `SELECT username, MAX(score) as best_score, COUNT(*) as games_played
         FROM games_snake_scores GROUP BY username ORDER BY best_score DESC LIMIT 20`
      ).all();
      return json({ leaderboard: rows.results });
    }

    // ── POST /api/leaderboard/snake ─────────────────────────────────────────
    if (path === '/api/leaderboard/snake' && method === 'POST') {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      const body = await request.json() as { score?: number; guest_username?: string };
      const score = body.score;
      if (typeof score !== 'number' || score < 0) return err('Invalid score');

      let username: string;
      if (token) {
        const u = await getSession(env.GAMES_KV, token);
        username = u || body.guest_username || 'Guest';
      } else {
        username = body.guest_username || 'Guest';
      }

      await env.GAMES_DB.prepare(
        'INSERT INTO games_snake_scores (username, score) VALUES (?, ?)'
      ).bind(username, score).run();
      return json({ saved: true, username, score });
    }

    // ── GET /api/leaderboard/memory ─────────────────────────────────────────
    if (path === '/api/leaderboard/memory' && method === 'GET') {
      const rows = await env.GAMES_DB.prepare(
        `SELECT username, MIN(moves) as best_moves, MIN(time_secs) as best_time, COUNT(*) as games_played
         FROM games_memory_scores WHERE pairs = 8 GROUP BY username ORDER BY best_moves ASC, best_time ASC LIMIT 20`
      ).all();
      return json({ leaderboard: rows.results });
    }

    // ── POST /api/leaderboard/memory ────────────────────────────────────────
    if (path === '/api/leaderboard/memory' && method === 'POST') {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      const body = await request.json() as { moves?: number; time_secs?: number; pairs?: number; guest_username?: string };
      const { moves, time_secs, pairs } = body;
      if (typeof moves !== 'number' || typeof time_secs !== 'number' || typeof pairs !== 'number') {
        return err('moves, time_secs, pairs required');
      }

      let username: string;
      if (token) {
        const u = await getSession(env.GAMES_KV, token);
        username = u || body.guest_username || 'Guest';
      } else {
        username = body.guest_username || 'Guest';
      }

      await env.GAMES_DB.prepare(
        'INSERT INTO games_memory_scores (username, moves, time_secs, pairs) VALUES (?, ?, ?, ?)'
      ).bind(username, moves, time_secs, pairs).run();
      return json({ saved: true });
    }

    // ── POST /api/ttt/record ────────────────────────────────────────────────
    if (path === '/api/ttt/record' && method === 'POST') {
      const body = await request.json() as { winner?: string; loser?: string };
      const { winner, loser } = body;
      if (!winner || !loser) return err('winner and loser required');
      await env.GAMES_DB.prepare(
        'INSERT INTO games_ttt_scores (winner, loser) VALUES (?, ?)'
      ).bind(winner, loser).run();
      return json({ saved: true });
    }

    // ── WebSocket: /api/ttt/ws ��� proxy to Durable Object ────────────────────
    if (path === '/api/ttt/ws') {
      const roomId = url.searchParams.get('room') || 'default';
      const id = env.TICTACTOE_ROOM.idFromName(roomId);
      const stub = env.TICTACTOE_ROOM.get(id);
      return stub.fetch(request);
    }

    // ── GET /api/leaderboard/ttt ────────────────────────────────────────────
    if (path === '/api/leaderboard/ttt' && method === 'GET') {
      const rows = await env.GAMES_DB.prepare(
        `SELECT username,
           SUM(CASE WHEN type='win' THEN 1 ELSE 0 END) as wins,
           SUM(CASE WHEN type='loss' THEN 1 ELSE 0 END) as losses
         FROM (
           SELECT winner as username, 'win' as type FROM games_ttt_scores
           UNION ALL
           SELECT loser as username, 'loss' as type FROM games_ttt_scores
         ) GROUP BY username ORDER BY wins DESC LIMIT 20`
      ).all();
      return json({ leaderboard: rows.results });
    }

    // ── Health ───────────────────────────────────────────────────────────────
    if (path === '/' || path === '/api/health') {
      return json({ status: 'ok', service: 'ShrutiGames API', version: '1.0' });
    }

    return err('Not found', 404);
  },
};

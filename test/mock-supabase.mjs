// Lille efterligning af Supabase (login + RPC) oven på den lokale testdatabase,
// så den rigtige app kan testes i en browser. Kun til test.
//   node test/mock-supabase.mjs [port]
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const PORT = Number(process.argv[2] || 54321);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const SECRET = 'lokal-test-hemmelighed';
const pool = new pg.Pool({ host: '127.0.0.1', user: 'postgres', password: 'postgres', database: 'bktest' });
const refresh = new Map(); // refresh_token -> user id

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function sign(payload) {
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64(payload);
  return `${head}.${body}.${createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
function verify(token) {
  const [h, b, s] = String(token || '').split('.');
  if (!s || createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url') !== s) return null;
  const p = JSON.parse(Buffer.from(b, 'base64url').toString());
  return p.exp * 1000 > Date.now() ? p : null;
}
function userJson(u) {
  return {
    id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, phone: '',
    email_confirmed_at: u.email_confirmed_at, confirmed_at: u.email_confirmed_at,
    last_sign_in_at: new Date().toISOString(), app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: u.raw_user_meta_data || {}, identities: [], created_at: u.created_at, updated_at: u.updated_at, is_anonymous: false
  };
}
function sessionFor(u) {
  const now = Math.floor(Date.now() / 1000), exp = now + 3600;
  const rt = randomBytes(16).toString('hex');
  refresh.set(rt, u.id);
  return {
    access_token: sign({ sub: u.id, role: 'authenticated', aud: 'authenticated', email: u.email, iat: now, exp, session_id: randomUUID() }),
    token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: rt, user: userJson(u)
  };
}
const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body === undefined ? '' : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)));
};
const authErr = (res, status, code, msg) => send(res, status, { code: status, error_code: code, msg });
async function readBody(req) {
  const chunks = []; for await (const c of req) chunks.push(c);
  const t = Buffer.concat(chunks).toString();
  return t ? JSON.parse(t) : {};
}
async function getUser(id) { return (await pool.query('select * from auth.users where id = $1', [id])).rows[0]; }

async function handleAuth(req, res, url) {
  const route = url.pathname.replace('/auth/v1', '');
  if (route === '/signup' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.password || b.password.length < 6) return authErr(res, 422, 'weak_password', 'Password should be at least 6 characters.');
    if (!/^\S+@\S+\.\S+$/.test(b.email || '')) return authErr(res, 400, 'validation_failed', 'Unable to validate email address: invalid format');
    const exists = await pool.query('select 1 from auth.users where lower(email) = lower($1)', [b.email]);
    if (exists.rowCount) return authErr(res, 422, 'user_already_exists', 'User already registered');
    try {
      const r = await pool.query(`insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
        values ($1, lower($2), extensions.crypt($3, extensions.gen_salt('bf')), now(), $4) returning *`, [randomUUID(), b.email, b.password, b.data || {}]);
      return send(res, 200, sessionFor(r.rows[0]));
    } catch (e) {
      console.log('[signup afvist]', e.message);
      return authErr(res, 500, 'unexpected_failure', 'Database error saving new user');
    }
  }
  if (route === '/token' && req.method === 'POST') {
    const b = await readBody(req), grant = url.searchParams.get('grant_type');
    if (grant === 'password') {
      const r = await pool.query(`select * from auth.users where lower(email) = lower($1)
        and encrypted_password = extensions.crypt($2, encrypted_password)`, [b.email || '', b.password || '']);
      if (!r.rowCount) return authErr(res, 400, 'invalid_credentials', 'Invalid login credentials');
      return send(res, 200, sessionFor(r.rows[0]));
    }
    if (grant === 'refresh_token') {
      const id = refresh.get(b.refresh_token);
      if (!id) return authErr(res, 400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
      refresh.delete(b.refresh_token);
      return send(res, 200, sessionFor(await getUser(id)));
    }
  }
  const claims = verify((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (route === '/user' && claims) {
    if (req.method === 'GET') return send(res, 200, userJson(await getUser(claims.sub)));
    if (req.method === 'PUT') {
      const b = await readBody(req);
      if (b.password) {
        if (b.password.length < 6) return authErr(res, 422, 'weak_password', 'Password should be at least 6 characters.');
        await pool.query(`update auth.users set encrypted_password = extensions.crypt($2, extensions.gen_salt('bf')), updated_at = now() where id = $1`, [claims.sub, b.password]);
      }
      return send(res, 200, userJson(await getUser(claims.sub)));
    }
  }
  if (route === '/logout') return send(res, 204);
  return authErr(res, 401, 'no_authorization', 'This endpoint requires a valid Bearer token');
}

async function handleRpc(req, res, url) {
  const fn = url.pathname.split('/').pop();
  if (!/^[a-z_]+$/.test(fn)) return send(res, 404, { code: 'PGRST202', message: 'not found' });
  const args = await readBody(req);
  const keys = Object.keys(args);
  if (!keys.every(k => /^p_[a-z0-9_]+$/.test(k))) return send(res, 400, { code: 'PGRST', message: 'bad args' });
  const claims = verify((req.headers.authorization || '').replace(/^Bearer /i, ''));
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${claims ? 'authenticated' : 'anon'}`);
    await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims || { role: 'anon' })]);
    const vals = keys.map(k => (args[k] !== null && typeof args[k] === 'object' && !Array.isArray(args[k])) ? JSON.stringify(args[k]) : args[k]);
    const r = await c.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, vals);
    await c.query('commit');
    return send(res, 200, JSON.stringify(r.rows[0].r ?? null));
  } catch (e) {
    await c.query('rollback').catch(() => {});
    if (process.env.MOCK_LOG) console.error('rpc-fejl', fn, e.code, e.message);
    const status = e.code === '28000' ? 403 : e.code === '42501' ? (claims ? 403 : 401) : e.code === '42883' ? 404 : 400;
    return send(res, status, { code: e.code, message: e.message, details: null, hint: null });
  } finally { c.release(); }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain' };
async function handleStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  if (p === '/config.js') return send(res, 200, `window.BK_CONFIG = { url: ${JSON.stringify(`http://localhost:${PORT}`)}, key: 'sb_publishable_test', live: false };`, TYPES['.js']);
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT)) return send(res, 403, 'nej', 'text/plain');
  try { return send(res, 200, await readFile(file), TYPES[path.extname(file)] || 'application/octet-stream'); }
  catch { return send(res, 404, 'Ikke fundet', 'text/plain'); }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname.startsWith('/auth/v1/')) return await handleAuth(req, res, url);
    if (url.pathname.startsWith('/rest/v1/rpc/')) return await handleRpc(req, res, url);
    return await handleStatic(req, res, url);
  } catch (e) { console.error(e); send(res, 500, { message: String(e.message) }); }
}).listen(PORT, () => console.log(`mock-supabase på http://localhost:${PORT}`));

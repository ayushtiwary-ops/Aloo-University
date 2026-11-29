// Black-box smoke tests for the AdmitGuard API.
//
// Every assertion here backs a claim in the README (security model, API table).
// The suite boots the real server (`node src/server.js`) against a real
// PostgreSQL database with migrations applied, creates two throwaway staff
// users, and talks to it over HTTP. No application code is imported or mocked.
//
// Needs: DATABASE_URL (migrated with `npm run migrate:up`) and JWT_SECRET.
// Run:   npm run test:smoke   (node --test, no extra dependencies)
//
// Order matters for one reason: the login rate limiter allows 5 attempts per
// IP per 15 minutes and counts successful logins too. The tests below make
// exactly 5 login calls before the rate limit test makes the 6th.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import bcrypt from 'bcrypt';
import pg from 'pg';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3900 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const run = randomBytes(4).toString('hex');
const admin = { email: `smoke-admin-${run}@example.test`, password: randomBytes(18).toString('base64url') };
const staff = { email: `smoke-user-${run}@example.test`, password: randomBytes(18).toString('base64url') };
const tokens = {};
let server;
let db;

async function waitForHealth() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not answer /health within 10 s');
}

const login = (email, password) => fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
});
const authed = (path, token, init = {}) => fetch(`${BASE}${path}`, {
  ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
});
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

before(async () => {
  for (const key of ['DATABASE_URL', 'JWT_SECRET']) assert.ok(process.env[key], `${key} must be set`);
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  for (const [u, role] of [[admin, 'admin'], [staff, 'user']]) {
    await db.query('INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3)', [u.email, await bcrypt.hash(u.password, 12), role]);
  }
  // The server runs with the default token lifetime and without Google credentials.
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'test' };
  for (const key of ['JWT_EXPIRES_IN', 'GOOGLE_SERVICE_ACCOUNT_KEY_PATH', 'GOOGLE_SHEET_ID']) delete env[key];
  server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, stdio: 'ignore', env });
  await waitForHealth();
});

after(async () => {
  server?.kill();
  if (db) {
    await db.query('DELETE FROM audit_records WHERE email LIKE $1', [`%-${run}@example.test`]);
    await db.query('DELETE FROM users WHERE email = ANY($1)', [[admin.email, staff.email]]);
    await db.end();
  }
});

test('GET /health answers without touching auth', async () => {
  const res = await fetch(`${BASE}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('helmet security headers are set and X-Powered-By is removed', async () => {
  const res = await fetch(`${BASE}/health`);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('strict-transport-security'));
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('unknown user and wrong password get the same 401 (no account enumeration)', async () => {
  const unknown = await login(`nobody-${run}@example.test`, 'irrelevant-password');   // login call 1
  const wrong = await login(admin.email, 'definitely-not-the-password');              // login call 2
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await unknown.json(), await wrong.json());
});

test('a SQL injection string in the email field is treated as data', async () => {
  const res = await login("' OR '1'='1' --", "' OR '1'='1' --");                         // login call 3
  assert.equal(res.status, 401);
});

test('login returns an HS256 JWT carrying only id and role, valid for 8 hours', async () => {
  const res = await login(admin.email.toUpperCase(), admin.password);                    // login call 4
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.user.role, 'admin');
  const [header, payload] = body.token.split('.');
  assert.equal(decode(header).alg, 'HS256');
  const claims = decode(payload);
  assert.deepEqual(Object.keys(claims).sort(), ['exp', 'iat', 'id', 'role']);
  assert.equal(claims.exp - claims.iat, 8 * 60 * 60);
  tokens.admin = body.token;

  const staffRes = await login(staff.email, staff.password);                            // login call 5
  assert.equal(staffRes.status, 200);
  tokens.staff = (await staffRes.json()).token;
});

test('protected routes reject a missing or forged token with 401', async () => {
  assert.equal((await fetch(`${BASE}/api/audit`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/analytics`)).status, 401);
  const [h, p] = tokens.admin.split('.');
  assert.equal((await authed('/api/audit', `${h}.${p}.forgedsignature`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/audit?token=${tokens.admin}`)).status, 401);
});

test('GET /api/auth/me returns the decoded session', async () => {
  const res = await authed('/api/auth/me', tokens.staff);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).user.role, 'user');
});

test('role checks: the user role cannot reach admin-only routes', async () => {
  assert.equal((await authed('/api/audit/export', tokens.staff)).status, 403);
  const sheets = await authed('/api/export/google-sheets', tokens.staff, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records: [] }),
  });
  assert.equal(sheets.status, 403);
  assert.equal((await authed('/api/audit/export', tokens.admin)).status, 200);
  assert.equal((await authed('/api/analytics', tokens.staff)).status, 200);
});

test('POST /api/audit refuses a submission flagged as a strict violation', async () => {
  const res = await fetch(`${BASE}/api/audit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidateData: { fullName: 'Smoke Test', email: `blocked-${run}@example.test` }, exceptionCount: 0, flagged: false, strictValid: false }),
  });
  assert.equal(res.status, 400);
});

test('GET /api/audit clamps the page size to 100', async () => {
  for (let i = 0; i < 101; i++) {
    const res = await fetch(`${BASE}/api/audit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateData: { fullName: `Smoke ${i}`, email: `rec${i}-${run}@example.test` }, exceptionCount: 0, flagged: false, strictValid: true }),
    });
    assert.equal(res.status, 201);
  }
  const res = await authed('/api/audit?limit=1000', tokens.staff);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.records.length, 100);
  assert.ok(body.total >= 101);
});

test('Google Sheets export answers 503 when it is not configured', async () => {
  const res = await authed('/api/export/google-sheets', tokens.admin, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records: [] }),
  });
  assert.equal(res.status, 503);
});

test('the 6th login attempt in 15 minutes is rate limited with standard headers', async () => {
  const res = await login(admin.email, admin.password);                                 // login call 6
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('ratelimit-policy'), '5;w=900');
  assert.ok(Number(res.headers.get('retry-after')) > 0);
});

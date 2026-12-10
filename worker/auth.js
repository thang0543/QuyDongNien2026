// Admin sign-in for the Worker: one account (ADMIN_USERNAME) whose PBKDF2 hash is the
// ADMIN_PASSWORD_HASH secret. Sessions are random tokens in an HttpOnly cookie; only their
// SHA-256 is stored in D1, so a database leak does not hand out live sessions.
import { HttpError } from '../lib/validate.js';
import { parseHash, verifyPassword, PASSWORD_MAX } from '../lib/password.js';

export const COOKIE = '__Host-quy_sid';
const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 5 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_TOTAL = 20;

export const AUTH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    pw_fp TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS login_failures (
    key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    window_start INTEGER NOT NULL
  )`,
];

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function adminConfig(env) {
  const username = String(env.ADMIN_USERNAME || '').trim();
  const parsed = parseHash(env.ADMIN_PASSWORD_HASH);
  if (!username || !parsed) return null;
  return { username, parsed, raw: String(env.ADMIN_PASSWORD_HASH).trim() };
}

function readCookie(request) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

export function sessionCookie(token, maxAgeS) {
  return `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}`;
}

export class Auth {
  constructor(db, env) {
    this.db = db;
    this.cfg = adminConfig(env);
  }

  async #fingerprint() {
    return (await sha256(this.cfg.raw)).slice(0, 32);
  }

  /** The signed-in admin's username, or null. Expired/idle/stale sessions are deleted. */
  async current(request, now = Date.now()) {
    const token = readCookie(request);
    if (!this.cfg || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const idHash = await sha256(token);
    const row = await this.db.prepare('SELECT username, pw_fp, last_seen, expires_at FROM sessions WHERE id_hash = ?').bind(idHash).first();
    if (!row) return null;
    // A changed password or username ends every existing session.
    const valid = row.expires_at > now && row.last_seen + SESSION_IDLE_MS > now
      && row.username === this.cfg.username && row.pw_fp === await this.#fingerprint();
    if (!valid) {
      await this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(idHash).run();
      return null;
    }
    if (now - row.last_seen > TOUCH_EVERY_MS) {
      await this.db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').bind(now, idHash).run();
    }
    return row.username;
  }

  async #failures(ip, now) {
    const { results } = await this.db.prepare('SELECT key, failures, window_start FROM login_failures WHERE key IN (?, ?)')
      .bind(`ip:${ip}`, 'all').all();
    const live = (k) => {
      const r = results.find((x) => x.key === k);
      return r && r.window_start + WINDOW_MS > now ? r.failures : 0;
    };
    return { ip: live(`ip:${ip}`), all: live('all') };
  }

  async #recordFailure(ip, now) {
    const sql = `INSERT INTO login_failures (key, failures, window_start) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        failures = CASE WHEN window_start + ? <= ? THEN 1 ELSE failures + 1 END,
        window_start = CASE WHEN window_start + ? <= ? THEN excluded.window_start ELSE window_start END`;
    await this.db.batch([`ip:${ip}`, 'all'].map((k) => this.db.prepare(sql).bind(k, now, WINDOW_MS, now, WINDOW_MS, now)));
  }

  /** Returns { username, cookie } on success; throws HttpError otherwise. */
  async login(body, ip, now = Date.now()) {
    if (!this.cfg) throw new HttpError(503, 'Chưa cài mật khẩu admin trên máy chủ (ADMIN_PASSWORD_HASH).');
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!username || !password || username.length > 60 || password.length > PASSWORD_MAX) {
      throw new HttpError(400, 'Nhập tên đăng nhập và mật khẩu.');
    }
    const fails = await this.#failures(ip, now);
    if (fails.ip >= MAX_FAILS_PER_IP || fails.all >= MAX_FAILS_TOTAL) {
      throw new HttpError(429, 'Nhập sai quá nhiều lần. Đợi 15 phút rồi thử lại.');
    }
    // Always run PBKDF2 so a wrong username takes as long as a wrong password.
    const passwordOk = await verifyPassword(password, this.cfg.parsed);
    if (!passwordOk || username !== this.cfg.username) {
      await this.#recordFailure(ip, now);
      throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu.');
    }
    await this.db.prepare('DELETE FROM login_failures WHERE key = ?').bind(`ip:${ip}`).run();

    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await this.db.batch([
      this.db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen <= ?').bind(now, now - SESSION_IDLE_MS),
      this.db.prepare('INSERT INTO sessions (id_hash, username, pw_fp, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(await sha256(token), username, await this.#fingerprint(), now, now, now + SESSION_ABSOLUTE_MS),
    ]);
    return { username, cookie: sessionCookie(token, SESSION_ABSOLUTE_MS / 1000) };
  }

  async logout(request) {
    const token = readCookie(request);
    if (token) await this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await sha256(token)).run();
    return sessionCookie('', 0);
  }
}

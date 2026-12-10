// Cloudflare Worker entry: same API and security headers as server.js, backed by D1 + R2.
import {
  HttpError, LIMITS, UUID_RE, IMAGE_TYPES,
  validateEntry, parseListQuery, parseVersion, sniffImage, cleanFileName,
} from '../lib/validate.js';
import { D1Store } from './d1-store.js';
import { AuthError, accessConfig, verifyAccessJwt } from './access.js';
import { Auth, AUTH_SCHEMA } from './auth.js';

const STATIC_PATHS = new Set(['/', '/index.html', '/app.css', '/app.js', '/favicon.svg']);

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "img-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

function headers(extra) {
  return new Headers({ ...BASE_HEADERS, ...extra });
}

function json(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    }),
  });
}

async function readBody(request, limit) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, 'Tệp gửi lên quá lớn.');
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'Tệp gửi lên quá lớn.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

async function readJson(request) {
  const ctype = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') throw new HttpError(415, 'Yêu cầu phải gửi dạng JSON.');
  const buf = await readBody(request, LIMITS.maxJsonBytes);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {
    throw new HttpError(400, 'JSON không hợp lệ.');
  }
}

// One schema check per isolate and database; CREATE ... IF NOT EXISTS makes it safe to repeat.
const stores = new WeakMap();
function getStore(env) {
  if (!env.DB || !env.PHOTOS) throw new Error('Thiếu binding DB (D1) hoặc PHOTOS (R2) trong wrangler.jsonc');
  let ready = stores.get(env.DB);
  if (!ready) {
    ready = new D1Store(env.DB, env.PHOTOS).init(AUTH_SCHEMA).catch((err) => {
      stores.delete(env.DB);
      throw err;
    });
    stores.set(env.DB, ready);
  }
  return ready;
}

async function reject(store, request, actor, reason, status, message) {
  await store.audit('security.reject', actor, { reason, method: request.method, path: new URL(request.url).pathname });
  throw new HttpError(status, message);
}

/**
 * Optional outer gate: when Cloudflare Access is configured, every API call needs its signed JWT.
 * Without it, reading is public (the group's choice) and only writes need the admin session.
 */
async function checkAccess(request, env, store, opts) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  let cfg;
  try {
    cfg = accessConfig(env);
  } catch (err) {
    console.error('Cấu hình Access sai:', err.message);
    throw new HttpError(503, 'Máy chủ cấu hình đăng nhập sai. Báo người quản trị.');
  }
  if (!cfg) return null;
  try {
    return await verifyAccessJwt(request.headers.get('cf-access-jwt-assertion'), cfg, opts);
  } catch (err) {
    if (!(err instanceof AuthError)) {
      console.error('Không kiểm tra được phiên Access:', err?.message);
      throw new HttpError(503, 'Không kiểm tra được đăng nhập. Thử lại sau.');
    }
    await reject(store, request, `unknown@${ip}`, `access:${err.message}`, 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Tải lại trang để đăng nhập.');
  }
}

async function guardWrite(request, store, actor) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  // Writes must come from this page: same origin plus a custom header (forces a CORS preflight).
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if ((origin && origin !== new URL(request.url).origin) || (site && !['same-origin', 'none'].includes(site))) {
    await reject(store, request, actor, 'origin', 403, 'Yêu cầu không đến từ trang quỹ ăn uống.');
  }
  if (request.headers.get('x-requested-with') !== 'quy-an-uong') {
    await reject(store, request, actor, 'csrf-header', 403, 'Thiếu tiêu đề xác thực yêu cầu.');
  }
}

async function handleApi(request, env, url, opts) {
  const store = await getStore(env);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const accessEmail = await checkAccess(request, env, store, opts);
  await guardWrite(request, store, accessEmail || `anon@${ip}`);
  const auth = new Auth(env.DB, env);

  if (url.pathname === '/api/session' && request.method === 'GET') {
    const admin = await auth.current(request);
    return json(200, { admin: Boolean(admin), username: admin || null, loginEnabled: Boolean(auth.cfg) });
  }
  if (url.pathname === '/api/login' && request.method === 'POST') {
    let result;
    try {
      result = await auth.login(await readJson(request), ip);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 429)) {
        await store.audit('login.fail', `anon@${ip}`, { status: err.status });
      }
      throw err;
    }
    await store.audit('login', result.username, { ip });
    const res = json(200, { admin: true, username: result.username, loginEnabled: true });
    res.headers.append('Set-Cookie', result.cookie);
    return res;
  }
  if (url.pathname === '/api/logout' && request.method === 'POST') {
    const admin = await auth.current(request);
    const cookie = await auth.logout(request);
    if (admin) await store.audit('logout', admin, { ip });
    return new Response(null, { status: 204, headers: headers({ 'Cache-Control': 'no-store', 'Set-Cookie': cookie }) });
  }

  // Reads are open; every change to the ledger needs the admin session.
  let actor = accessEmail || `anon@${ip}`;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const admin = await auth.current(request);
    if (!admin) await reject(store, request, actor, 'not-admin', 401, 'Chỉ admin được thêm, sửa, xóa. Đăng nhập để tiếp tục.');
    actor = accessEmail ? `${admin} (${accessEmail})` : admin;
  }

  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const [resource, id, sub, subId] = parts;
  const method = request.method;

  if (resource === 'entries') {
    if (id !== undefined && !UUID_RE.test(id)) throw new HttpError(404, 'Không tìm thấy khoản này.');
    if (parts.length === 1) {
      if (method === 'GET') return json(200, await store.list(parseListQuery(url.searchParams)));
      if (method === 'POST') return json(201, await store.create(validateEntry(await readJson(request)), actor));
    }
    if (parts.length === 2) {
      if (method === 'GET') return json(200, await store.get(id));
      if (method === 'PUT') return json(200, await store.update(id, validateEntry(await readJson(request), { update: true }), actor));
      if (method === 'DELETE') {
        await store.remove(id, parseVersion(url.searchParams.get('version')), actor);
        return new Response(null, { status: 204, headers: headers({ 'Cache-Control': 'no-store' }) });
      }
    }
    if (sub === 'photos' && parts.length === 3 && method === 'POST') {
      await store.assertExists(id); // 404 before reading a large body for a missing entry
      const declared = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES[declared]) throw new HttpError(415, 'Chỉ nhận ảnh JPG, PNG hoặc WebP.');
      const bytes = await readBody(request, LIMITS.maxUploadBytes);
      const sniffed = sniffImage(bytes);
      if (!sniffed || sniffed !== declared) await reject(store, request, actor, 'upload-type-mismatch', 415, 'Tệp không phải ảnh JPG, PNG hoặc WebP hợp lệ.');
      return json(201, await store.addPhoto(id, bytes, sniffed, cleanFileName(request.headers.get('x-file-name')), actor));
    }
    if (sub === 'photos' && parts.length === 4 && method === 'DELETE') {
      if (!UUID_RE.test(subId)) throw new HttpError(404, 'Không tìm thấy ảnh.');
      return json(200, await store.removePhoto(id, subId, actor));
    }
  }

  if (resource === 'photos' && parts.length === 2 && method === 'GET') {
    const photo = await store.getPhoto(id);
    if (!photo) throw new HttpError(404, 'Không tìm thấy ảnh.');
    return new Response(photo.body, {
      status: 200,
      headers: headers({
        'Content-Type': photo.mime,
        'Content-Length': String(photo.size),
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': `inline; filename="hoa-don.${IMAGE_TYPES[photo.mime]}"; filename*=UTF-8''${encodeURIComponent(photo.name)}`,
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; sandbox",
      }),
    });
  }
  throw new HttpError(404, 'Không tìm thấy địa chỉ yêu cầu.');
}

async function handleStatic(request, env, url) {
  if (!STATIC_PATHS.has(url.pathname) || (request.method !== 'GET' && request.method !== 'HEAD')) {
    throw new HttpError(404, 'Không tìm thấy trang.');
  }
  const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin), { method: request.method }));
  const res = new Response(asset.body, asset);
  for (const [k, v] of Object.entries(BASE_HEADERS)) res.headers.set(k, v);
  if ((res.headers.get('content-type') || '').startsWith('text/html')) {
    res.headers.set('Content-Security-Policy', PAGE_CSP);
    res.headers.set('Cache-Control', 'no-cache');
  }
  return res;
}

export async function handle(request, env, opts = {}) {
  try {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return await handleApi(request, env, url, opts);
    return await handleStatic(request, env, url);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message, ...(err.extra || {}) });
    console.error('Lỗi máy chủ:', err?.stack || err);
    return json(500, { error: 'Máy chủ gặp lỗi khi xử lý yêu cầu. Thử lại sau.' });
  }
}

export default {
  fetch: (request, env) => handle(request, env),
};

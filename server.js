import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './lib/store.js';
import {
  HttpError, LIMITS, UUID_RE, IMAGE_TYPES,
  validateEntry, parseListQuery, parseVersion, sniffImage, cleanFileName,
} from './lib/validate.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

// Static files are served from a fixed allow-list; request paths never reach the filesystem.
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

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

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    ...extra,
  };
}

function sendJson(res, status, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  }));
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, 'Tệp gửi lên quá lớn.'));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'Tệp gửi lên quá lớn.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => !failed && resolve(Buffer.concat(chunks)));
    req.on('error', (err) => !failed && reject(err));
  });
}

async function readJson(req) {
  const ctype = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') throw new HttpError(415, 'Yêu cầu phải gửi dạng JSON.');
  const buf = await readBody(req, LIMITS.maxJsonBytes);
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON không hợp lệ.');
  }
}

export async function createApp({
  dataDir = path.join(ROOT, 'data'),
  allowedHosts = ['localhost', '127.0.0.1'],
} = {}) {
  const store = await new Store(dataDir).init();
  const actorOf = (req) => req.socket.remoteAddress || 'unknown';

  async function reject(req, reason, status, message) {
    await store.audit({ action: 'security.reject', reason, method: req.method, ip: actorOf(req) });
    throw new HttpError(status, message);
  }

  async function guard(req) {
    // Rejecting unknown Host headers blocks DNS-rebinding attacks against a localhost service.
    const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (!allowedHosts.includes(host)) await reject(req, 'host', 421, 'Tên máy chủ không được phép.');
    if (req.method === 'GET' || req.method === 'HEAD') return;
    // Writes must come from this page: same origin plus a custom header (forces a CORS preflight).
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if ((origin && origin !== `http://${req.headers.host}`) || (site && !['same-origin', 'none'].includes(site))) {
      await reject(req, 'origin', 403, 'Yêu cầu không đến từ trang quỹ ăn uống.');
    }
    if (req.headers['x-requested-with'] !== 'quy-an-uong') await reject(req, 'csrf-header', 403, 'Thiếu tiêu đề xác thực yêu cầu.');
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    const [resource, id, sub, subId] = parts;
    const actor = actorOf(req);

    // This server only listens on the local machine, so whoever uses it is the admin.
    if (resource === 'session' && parts.length === 1 && req.method === 'GET') {
      return sendJson(res, 200, { admin: true, username: null, loginEnabled: false });
    }

    if (resource === 'entries') {
      if (id !== undefined && !UUID_RE.test(id)) throw new HttpError(404, 'Không tìm thấy khoản này.');
      if (parts.length === 1) {
        if (req.method === 'GET') return sendJson(res, 200, store.list(parseListQuery(url.searchParams)));
        if (req.method === 'POST') return sendJson(res, 201, await store.create(validateEntry(await readJson(req)), actor));
      }
      if (parts.length === 2) {
        if (req.method === 'GET') return sendJson(res, 200, store.get(id));
        if (req.method === 'PUT') return sendJson(res, 200, await store.update(id, validateEntry(await readJson(req), { update: true }), actor));
        if (req.method === 'DELETE') {
          await store.remove(id, parseVersion(url.searchParams.get('version')), actor);
          res.writeHead(204, baseHeaders({ 'Cache-Control': 'no-store' }));
          return res.end();
        }
      }
      if (sub === 'photos' && parts.length === 3 && req.method === 'POST') {
        store.get(id); // 404 before reading a large body for a missing entry
        const declared = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!IMAGE_TYPES[declared]) throw new HttpError(415, 'Chỉ nhận ảnh JPG, PNG hoặc WebP.');
        const buf = await readBody(req, LIMITS.maxUploadBytes);
        const sniffed = sniffImage(buf);
        if (!sniffed || sniffed !== declared) await reject(req, 'upload-type-mismatch', 415, 'Tệp không phải ảnh JPG, PNG hoặc WebP hợp lệ.');
        return sendJson(res, 201, await store.addPhoto(id, buf, sniffed, cleanFileName(req.headers['x-file-name']), actor));
      }
      if (sub === 'photos' && parts.length === 4 && req.method === 'DELETE') {
        if (!UUID_RE.test(subId)) throw new HttpError(404, 'Không tìm thấy ảnh.');
        return sendJson(res, 200, await store.removePhoto(id, subId, actor));
      }
    }

    if (resource === 'photos' && parts.length === 2 && req.method === 'GET') {
      const photo = store.getPhoto(id);
      if (!photo) throw new HttpError(404, 'Không tìm thấy ảnh.');
      const data = await readFile(photo.path);
      res.writeHead(200, baseHeaders({
        'Content-Type': photo.mime,
        'Content-Length': data.length,
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': `inline; filename="hoa-don.${IMAGE_TYPES[photo.mime]}"; filename*=UTF-8''${encodeURIComponent(photo.name)}`,
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; sandbox",
      }));
      return res.end(data);
    }
    throw new HttpError(404, 'Không tìm thấy địa chỉ yêu cầu.');
  }

  async function handleStatic(req, res, url) {
    const entry = STATIC.get(url.pathname);
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) throw new HttpError(404, 'Không tìm thấy trang.');
    const data = await readFile(path.join(PUBLIC_DIR, entry[0]));
    res.writeHead(200, baseHeaders({
      'Content-Type': entry[1],
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': PAGE_CSP,
    }));
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = http.createServer(async (req, res) => {
    try {
      await guard(req);
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else await handleStatic(req, res, url);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, ...(err.extra || {}) });
      } else {
        console.error(`[${new Date().toISOString()}] Lỗi máy chủ:`, err);
        sendJson(res, 500, { error: 'Máy chủ gặp lỗi khi xử lý yêu cầu. Thử lại sau.' });
      }
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return { server, store };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const { server } = await createApp();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Cổng ${port} đang được dùng bởi một chương trình khác (có thể là một cửa sổ "npm start" khác).`);
      console.error('Đóng chương trình đó, hoặc chạy trên cổng khác:  set PORT=3001 && npm start');
    } else {
      console.error('Không khởi động được máy chủ:', err.message);
    }
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Quỹ ăn uống đang chạy tại http://localhost:${port}`);
  });
}

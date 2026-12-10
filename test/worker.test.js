// Exercises the Cloudflare Worker against a real SQLite engine (node:sqlite) standing in for D1,
// an in-memory R2 and a fake ASSETS binding. Access JWTs are signed with a key generated here.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { handle } from '../worker/index.js';
import { _resetKeyCacheForTests } from '../worker/access.js';

const ORIGIN = 'https://quy.example.workers.dev';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(2)]);

class FakeStmt {
  constructor(db, sql, params = []) { Object.assign(this, { db, sql, params }); }
  bind(...params) { return new FakeStmt(this.db, this.sql, params); }
  exec() { return this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r })); }
  async all() { return { results: this.exec(), meta: {} }; }
  async first() { return this.exec()[0] ?? null; }
  async run() { this.exec(); return { meta: {} }; }
}

class FakeD1 {
  constructor() {
    this.sql = new DatabaseSync(':memory:');
    this.sql.exec('PRAGMA foreign_keys = ON');
  }
  prepare(sql) { return new FakeStmt(this.sql, sql); }
  async batch(stmts) {
    this.sql.exec('BEGIN');
    try {
      const out = stmts.map((s) => ({ results: s.exec(), meta: {} }));
      this.sql.exec('COMMIT');
      return out;
    } catch (err) {
      this.sql.exec('ROLLBACK');
      throw err;
    }
  }
}

class FakeR2 {
  constructor() { this.objects = new Map(); }
  async put(key, bytes) { this.objects.set(key, new Uint8Array(bytes)); }
  async get(key) {
    const b = this.objects.get(key);
    return b ? { body: b, size: b.byteLength } : null;
  }
  async delete(keys) { for (const k of [].concat(keys)) this.objects.delete(k); }
}

const ASSETS = {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const files = { '/': ['<!doctype html>', 'text/html'], '/index.html': ['<!doctype html>', 'text/html'], '/app.js': ['//', 'text/javascript'], '/app.css': ['', 'text/css'], '/favicon.svg': ['<svg/>', 'image/svg+xml'] };
    const f = files[path];
    return f ? new Response(f[0], { headers: { 'Content-Type': f[1] } }) : new Response('nope', { status: 404 });
  },
};

let env;
let opts = {};
function makeEnv(vars = { ALLOW_UNAUTHENTICATED: 'true' }) {
  return { DB: new FakeD1(), PHOTOS: new FakeR2(), ASSETS, ...vars };
}

function req(path, { method = 'GET', json, body, headers = {} } = {}) {
  const h = { 'X-Requested-With': 'quy-an-uong', ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  return handle(new Request(ORIGIN + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body }), env, opts);
}
const post = async (json) => (await req('/api/entries', { method: 'POST', json })).json();
const gop = (over = {}) => ({ kind: 'gop', date: '2026-03-01', amount: 500_000, note: '', person: 'Lan', ...over });
const chi = (over = {}) => ({ kind: 'chi', date: '2026-03-15', amount: 850_000, note: 'Lẩu Thái', person: '', ...over });
const upload = (id, buf, type) => req(`/api/entries/${id}/photos`, { method: 'POST', body: buf, headers: { 'Content-Type': type } });
const auditRows = () => env.DB.sql.prepare('SELECT action, actor, detail FROM audit ORDER BY seq').all();

describe('Worker: nghiệp vụ trên D1 + R2', () => {
  beforeEach(() => { env = makeEnv(); opts = {}; });

  test('góp và chi: quỹ còn, tổng theo tháng, theo người, mới nhất lên đầu', async () => {
    await post(gop({ person: 'Lan' }));
    await post(gop({ person: 'Minh', amount: 300_000 }));
    await post(gop({ person: 'lan', date: '2026-04-01' }));
    await post(chi());
    const all = await (await req('/api/entries')).json();
    assert.equal(all.balance, 500_000 + 300_000 + 500_000 - 850_000);
    const march = await (await req('/api/entries?month=2026-03')).json();
    assert.deepEqual(march.period, { gop: 800_000, chi: 850_000 });
    assert.equal(march.balance, all.balance);
    assert.equal(all.people.find((p) => p.name === 'Lan').gop, 1_000_000);
    assert.deepEqual(all.items.map((e) => e.date), ['2026-04-01', '2026-03-15', '2026-03-01', '2026-03-01']);
    const onlyGop = await (await req('/api/entries?limit=500&kind=gop')).json();
    assert.equal(onlyGop.items.length, 3);
    assert.ok(onlyGop.items.every((e) => e.kind === 'gop'));
  });

  test('từ chối dữ liệu không hợp lệ', async () => {
    for (const body of [chi({ amount: 0 }), chi({ amount: 2.5 }), chi({ amount: 1e10 }), chi({ date: '2026-02-30' }), chi({ kind: 'thu' }), chi({ note: '' }), gop({ person: ' ' }), { ...chi(), photos: [] }]) {
      assert.equal((await req('/api/entries', { method: 'POST', json: body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await req('/api/entries', { method: 'POST', body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
    assert.equal((await req('/api/entries', { method: 'POST', body: '{bad', headers: { 'Content-Type': 'application/json' } })).status, 400);
    assert.equal((await req('/api/entries', { method: 'POST', body: 'x'.repeat(20_000), headers: { 'Content-Type': 'application/json' } })).status, 413);
    assert.equal((await req('/api/entries?month=2026-13')).status, 400);
    assert.equal((await req('/api/entries/not-a-uuid')).status, 404);
  });

  test('sửa cần đúng phiên bản; sửa đồng thời chỉ một yêu cầu thắng', async () => {
    const e = await post(chi());
    const ok = await req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: 900_000 }), version: 1 } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).version, 2);
    const stale = await req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: 1 }), version: 1 } });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).current.amount, 900_000);
    const res = await Promise.all([1, 2, 3].map((i) => req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: i }), version: 2 } })));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409, 409]);
    const gone = await req('/api/entries/00000000-0000-4000-8000-000000000000', { method: 'PUT', json: { ...chi(), version: 1 } });
    assert.equal(gone.status, 404);
  });

  test('tải, xem, gỡ ảnh; ảnh lưu trên R2 với khóa do máy chủ đặt', async () => {
    const e = await post(chi());
    const up = await req(`/api/entries/${e.id}/photos`, { method: 'POST', body: PNG, headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('../../hoá đơn.png') } });
    assert.equal(up.status, 201);
    const after = await up.json();
    assert.equal(after.version, 2, 'thêm ảnh tăng phiên bản');
    const photo = after.photos[0];
    assert.equal(photo.name, 'hoá đơn.png');
    assert.deepEqual(Object.keys(photo).sort(), ['id', 'name', 'size'], 'không lộ khóa lưu trữ');
    assert.ok([...env.PHOTOS.objects.keys()].every((k) => /^photos\/[0-9a-f-]{36}\.png$/.test(k)));
    const img = await req(`/api/photos/${photo.id}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    const del = await req(`/api/entries/${e.id}/photos/${photo.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).version, 3);
    assert.equal(env.PHOTOS.objects.size, 0);
    assert.equal((await req(`/api/photos/${photo.id}`)).status, 404);
    assert.equal((await req(`/api/entries/${e.id}/photos/${photo.id}`, { method: 'DELETE' })).status, 404);
  });

  test('chặn tệp giả ảnh, sai định dạng, quá cỡ, quá 6 ảnh và khoản không tồn tại', async () => {
    const e = await post(chi());
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>'.padEnd(64, ' '));
    assert.equal((await upload(e.id, html, 'image/png')).status, 415);
    assert.equal((await upload(e.id, JPEG, 'image/png')).status, 415);
    assert.equal((await upload(e.id, new TextEncoder().encode('<svg/>'), 'image/svg+xml')).status, 415);
    assert.equal((await upload(e.id, new Uint8Array(5 * 1024 * 1024 + 10), 'image/jpeg')).status, 413);
    for (let i = 0; i < 6; i++) assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 201);
    assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 409);
    assert.equal(env.PHOTOS.objects.size, 6, 'ảnh bị từ chối không để lại tệp trên R2');
    assert.equal((await upload('00000000-0000-4000-8000-000000000000', JPEG, 'image/jpeg')).status, 404);
  });

  test('xóa khoản cần đúng phiên bản và xóa luôn ảnh trên R2', async () => {
    const e = await post(chi());
    const withPhoto = await (await upload(e.id, JPEG, 'image/jpeg')).json();
    assert.equal((await req(`/api/entries/${e.id}?version=1`, { method: 'DELETE' })).status, 409);
    assert.equal(env.PHOTOS.objects.size, 1, 'xóa sai phiên bản không đụng tới ảnh');
    assert.equal((await req(`/api/entries/${e.id}`, { method: 'DELETE' })).status, 400);
    assert.equal((await req(`/api/entries/${e.id}?version=${withPhoto.version}`, { method: 'DELETE' })).status, 204);
    assert.equal((await req(`/api/entries/${e.id}`)).status, 404);
    assert.equal(env.PHOTOS.objects.size, 0);
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);
    assert.ok(auditRows().some((r) => r.action === 'delete'));
  });

  test('chặn ghi từ trang khác hoặc thiếu tiêu đề, có ghi nhật ký', async () => {
    assert.equal((await req('/api/entries', { method: 'POST', json: chi(), headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await req('/api/entries', { method: 'POST', json: chi(), headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await req('/api/entries', { method: 'POST', json: chi(), headers: { 'X-Requested-With': '' } })).status, 403);
    assert.ok(auditRows().filter((r) => r.action === 'security.reject').length >= 3);
    assert.equal((await req('/api/entries')).status, 200, 'đọc không cần tiêu đề CSRF');
  });

  test('trang tĩnh có tiêu đề bảo mật; tệp ngoài danh sách trả 404; lỗi không lộ chi tiết', async () => {
    const res = await req('/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('strict-transport-security'), /max-age/);
    for (const p of ['/server.js', '/wrangler.jsonc', '/%2e%2e/package.json', '/data/quy.json', '/worker/index.js']) {
      assert.equal((await req(p)).status, 404, p);
    }
    assert.equal((await req('/api/photos/..%2F..%2Fx')).status, 404);
    env.DB.prepare = () => { throw new Error('SECRET internal detail'); };
    const boom = await req('/api/entries');
    assert.equal(boom.status, 500);
    assert.doesNotMatch(await boom.text(), /SECRET/);
  });
});

// ---- Cloudflare Access ---------------------------------------------------------------

const TEAM = 'nhom-ban.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
);
const otherKey = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
)).privateKey;
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256' };
let certFetches = 0;
const fetchImpl = async (url) => {
  certFetches++;
  assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
  return new Response(JSON.stringify({ keys: [jwk] }));
};

async function sign(payloadOver = {}, { key = privateKey, header = { alg: 'RS256', kid: 'k1' } } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud: [AUD], iss: `https://${TEAM}`, email: 'Lan@Example.com', exp: now + 600, iat: now, ...payloadOver };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}
const withToken = (token, init = {}) => req('/api/entries', { ...init, headers: { ...(init.headers || {}), ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}) } });

describe('Worker: đăng nhập Cloudflare Access', () => {
  beforeEach(() => {
    env = makeEnv({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });
    opts = { fetchImpl };
    _resetKeyCacheForTests();
  });

  test('chưa cấu hình Access thì API khóa (503), trang vẫn mở', async () => {
    env = makeEnv({});
    assert.equal((await req('/api/entries')).status, 503);
    assert.equal((await req('/')).status, 200);
    env = makeEnv({ ALLOW_UNAUTHENTICATED: 'false' });
    assert.equal((await req('/api/entries')).status, 503);
    env = makeEnv({ ACCESS_TEAM_DOMAIN: 'evil.example.com', ACCESS_AUD: AUD });
    assert.equal((await req('/api/entries')).status, 503, 'tên miền Access sai định dạng không được dùng');
  });

  test('token hợp lệ: được vào, nhật ký ghi email người dùng', async () => {
    const token = await sign();
    assert.equal((await withToken(token)).status, 200);
    const created = await withToken(token, { method: 'POST', json: gop() });
    assert.equal(created.status, 201);
    assert.ok(auditRows().some((r) => r.action === 'create' && r.actor === 'lan@example.com'));
  });

  test('ALLOW_UNAUTHENTICATED không vượt qua được khi Access đã cấu hình', async () => {
    env.ALLOW_UNAUTHENTICATED = 'true';
    assert.equal((await withToken(null)).status, 401);
  });

  test('từ chối token thiếu, sai chữ ký, sai aud/iss, hết hạn, alg lạ', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = {
      missing: null,
      garbage: 'abc.def.ghi',
      wrongKey: await sign({}, { key: otherKey }),
      wrongAud: await sign({ aud: ['b'.repeat(64)] }),
      wrongIss: await sign({ iss: 'https://evil.cloudflareaccess.com' }),
      expired: await sign({ exp: now - 3600 }),
      notYet: await sign({ nbf: now + 3600 }),
      noEmail: await sign({ email: undefined }),
      unknownKid: await sign({}, { header: { alg: 'RS256', kid: 'k9' } }),
      algNone: `${b64url(JSON.stringify({ alg: 'none', kid: 'k1' }))}.${b64url(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, email: 'x@y', exp: now + 600 }))}.`,
    };
    const valid = await sign();
    const [h, p] = valid.split('.');
    cases.tampered = `${h}.${b64url(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, email: 'boss@example.com', exp: now + 600 }))}.${valid.split('.')[2]}`;
    void p;
    for (const [name, token] of Object.entries(cases)) {
      const res = await withToken(token);
      assert.equal(res.status, 401, name);
      assert.deepEqual(Object.keys(await res.json()), ['error'], name);
    }
    assert.ok(auditRows().filter((r) => r.action === 'security.reject').length >= Object.keys(cases).length);
  });

  test('khóa Access được cache, không tải lại mỗi yêu cầu', async () => {
    certFetches = 0;
    const token = await sign();
    for (let i = 0; i < 5; i++) assert.equal((await withToken(token)).status, 200);
    assert.equal(certFetches, 1);
  });

  test('không tải được khóa Access thì trả 503, không cho qua', async () => {
    opts = { fetchImpl: async () => new Response('down', { status: 502 }) };
    assert.equal((await withToken(await sign())).status, 503);
  });
});

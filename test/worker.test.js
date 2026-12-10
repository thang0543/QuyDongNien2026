// Exercises the Cloudflare Worker against a real SQLite engine (node:sqlite) standing in for D1
// and a fake ASSETS binding. Access JWTs are signed with a key generated here.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { handle } from '../worker/index.js';
import { _resetKeyCacheForTests } from '../worker/access.js';
import { hashPassword, parseHash, verifyPassword, passwordProblem, credentialString } from '../lib/password.js';
import { BUILTIN_ADMIN_CREDENTIAL } from '../worker/admin-credential.js';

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

const ASSETS = {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const files = { '/': ['<!doctype html>', 'text/html'], '/index.html': ['<!doctype html>', 'text/html'], '/app.js': ['//', 'text/javascript'], '/app.css': ['', 'text/css'], '/favicon.svg': ['<svg/>', 'image/svg+xml'] };
    const f = files[path];
    return f ? new Response(f[0], { headers: { 'Content-Type': f[1] } }) : new Response('nope', { status: 404 });
  },
};

const ADMIN = 'admin-test';
const ADMIN_PASSWORD = 'Quy-an-uong-test-2026!';
const ADMIN_HASH = await hashPassword(credentialString(ADMIN, ADMIN_PASSWORD));

let env;
let opts = {};
let cookie = '';
let ip = '203.0.113.7';
function makeEnv(vars = {}) {
  cookie = '';
  return { DB: new FakeD1(), ASSETS, ADMIN_CREDENTIAL_HASH: ADMIN_HASH, ...vars };
}

function req(path, { method = 'GET', json, body, headers = {} } = {}) {
  const h = { 'X-Requested-With': 'quy-an-uong', 'CF-Connecting-IP': ip, ...(cookie ? { Cookie: cookie } : {}), ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  return handle(new Request(ORIGIN + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body }), env, opts);
}
async function login(username = ADMIN, password = ADMIN_PASSWORD, extra = {}) {
  const res = await req('/api/login', { method: 'POST', json: { username, password }, ...extra });
  const set = res.headers.get('set-cookie');
  if (res.status === 200) cookie = set.split(';')[0];
  return res;
}
const post = async (json) => (await req('/api/entries', { method: 'POST', json })).json();
const gop = (over = {}) => ({ kind: 'gop', date: '2026-03-01', amount: 500_000, note: '', person: 'Lan', ...over });
const chi = (over = {}) => ({ kind: 'chi', date: '2026-03-15', amount: 850_000, note: 'Lẩu Thái', person: '', ...over });
const upload = (id, buf, type) => req(`/api/entries/${id}/photos`, { method: 'POST', body: buf, headers: { 'Content-Type': type } });
const photoRows = () => env.DB.sql.prepare('SELECT COUNT(*) AS n FROM photos').get().n;
const auditRows = () => env.DB.sql.prepare('SELECT action, actor, detail FROM audit ORDER BY seq').all();

describe('Worker: nghiệp vụ trên D1 (admin đã đăng nhập)', () => {
  beforeEach(async () => {
    env = makeEnv();
    opts = {};
    assert.equal((await login()).status, 200);
  });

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

  test('tải, xem, gỡ ảnh; ảnh lưu trong D1 và đọc lại đúng từng byte', async () => {
    const e = await post(chi());
    const up = await req(`/api/entries/${e.id}/photos`, { method: 'POST', body: PNG, headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('../../hoá đơn.png') } });
    assert.equal(up.status, 201);
    const after = await up.json();
    assert.equal(after.version, 2, 'thêm ảnh tăng phiên bản');
    const photo = after.photos[0];
    assert.equal(photo.name, 'hoá đơn.png');
    assert.deepEqual(Object.keys(photo).sort(), ['id', 'name', 'size'], 'không lộ dữ liệu lưu trữ');
    const img = await req(`/api/photos/${photo.id}`);
    assert.equal(img.status, 200);
    assert.deepEqual(new Uint8Array(await img.clone().arrayBuffer()), PNG);
    const listed = await (await req('/api/entries')).json();
    assert.ok(!JSON.stringify(listed).includes('"data"'), 'danh sách không kèm dữ liệu ảnh');
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    const del = await req(`/api/entries/${e.id}/photos/${photo.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).version, 3);
    assert.equal(photoRows(), 0);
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
    const big = new Uint8Array(1_800_000);
    big.set(JPEG);
    const over = new Uint8Array(1_800_001);
    over.set(JPEG);
    assert.equal((await upload(e.id, over, 'image/jpeg')).status, 413, 'quá 1,8 MB (giới hạn hàng của D1)');
    const okBig = await upload(e.id, big, 'image/jpeg');
    assert.equal(okBig.status, 201, 'đúng 1,8 MB vẫn nhận');
    const bigId = (await okBig.json()).photos[0].id;
    assert.equal((await req(`/api/entries/${e.id}/photos/${bigId}`, { method: 'DELETE' })).status, 200);
    for (let i = 0; i < 6; i++) assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 201);
    assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 409);
    assert.equal(photoRows(), 6, 'ảnh bị từ chối không được lưu');
    assert.equal((await upload('00000000-0000-4000-8000-000000000000', JPEG, 'image/jpeg')).status, 404);
  });

  test('xóa khoản cần đúng phiên bản và xóa luôn ảnh', async () => {
    const e = await post(chi());
    const withPhoto = await (await upload(e.id, JPEG, 'image/jpeg')).json();
    assert.equal((await req(`/api/entries/${e.id}?version=1`, { method: 'DELETE' })).status, 409);
    assert.equal(photoRows(), 1, 'xóa sai phiên bản không đụng tới ảnh');
    assert.equal((await req(`/api/entries/${e.id}`, { method: 'DELETE' })).status, 400);
    assert.equal((await req(`/api/entries/${e.id}?version=${withPhoto.version}`, { method: 'DELETE' })).status, 204);
    assert.equal((await req(`/api/entries/${e.id}`)).status, 404);
    assert.equal(photoRows(), 0);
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

  test('Access cấu hình sai định dạng thì API khóa (503), trang vẫn mở', async () => {
    env = makeEnv({ ACCESS_TEAM_DOMAIN: 'evil.example.com', ACCESS_AUD: AUD });
    assert.equal((await req('/api/entries')).status, 503);
    assert.equal((await req('/')).status, 200);
  });

  test('token hợp lệ: được xem; ghi vẫn cần admin; nhật ký ghi cả admin và email', async () => {
    const token = await sign();
    assert.equal((await withToken(token)).status, 200);
    assert.equal((await withToken(token, { method: 'POST', json: gop() })).status, 401, 'Access thôi chưa đủ để ghi');
    const res = await req('/api/login', { method: 'POST', json: { username: ADMIN, password: ADMIN_PASSWORD }, headers: { 'Cf-Access-Jwt-Assertion': token } });
    assert.equal(res.status, 200);
    cookie = res.headers.get('set-cookie').split(';')[0];
    assert.equal((await withToken(token, { method: 'POST', json: gop() })).status, 201);
    assert.ok(auditRows().some((r) => r.action === 'create' && r.actor === 'admin (lan@example.com)'));
  });

  test('cookie admin không vượt qua được Access', async () => {
    const token = await sign();
    const res = await req('/api/login', { method: 'POST', json: { username: ADMIN, password: ADMIN_PASSWORD }, headers: { 'Cf-Access-Jwt-Assertion': token } });
    cookie = res.headers.get('set-cookie').split(';')[0];
    assert.equal((await withToken(null)).status, 401);
    assert.equal((await withToken(null, { method: 'POST', json: gop() })).status, 401);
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

// ---- Admin account --------------------------------------------------------------------

describe('Worker: tài khoản admin', () => {
  beforeEach(() => { env = makeEnv(); opts = {}; ip = '203.0.113.7'; });

  test('ai cũng xem được; chưa đăng nhập thì không thêm, sửa, xóa được', async () => {
    assert.equal((await login()).status, 200);
    const e = await post(chi());
    const up = await (await upload(e.id, JPEG, 'image/jpeg')).json();
    cookie = '';
    assert.equal((await req('/api/entries')).status, 200);
    assert.equal((await req(`/api/entries/${e.id}`)).status, 200);
    assert.equal((await req(`/api/photos/${up.photos[0].id}`)).status, 200);
    const s = await (await req('/api/session')).json();
    assert.deepEqual(s, { admin: false, loginEnabled: true });
    const attempts = [
      req('/api/entries', { method: 'POST', json: gop() }),
      req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: 1 }), version: up.version } }),
      req(`/api/entries/${e.id}?version=${up.version}`, { method: 'DELETE' }),
      upload(e.id, JPEG, 'image/jpeg'),
      req(`/api/entries/${e.id}/photos/${up.photos[0].id}`, { method: 'DELETE' }),
    ];
    for (const res of await Promise.all(attempts)) assert.equal(res.status, 401);
    const after = await (await req(`/api/entries/${e.id}`)).json();
    assert.equal(after.version, up.version);
    assert.equal(after.amount, 850_000);
    assert.equal(after.photos.length, 1);
    assert.equal((await (await req('/api/entries')).json()).total, 1);
    assert.ok(auditRows().some((r) => r.action === 'security.reject' && JSON.parse(r.detail).reason === 'not-admin'));
  });

  test('đăng nhập đúng: cookie an toàn, phiên lưu dạng băm, /api/session báo admin', async () => {
    const res = await login();
    assert.equal(res.status, 200);
    const set = res.headers.get('set-cookie');
    assert.match(set, /^__Host-quy_sid=[A-Za-z0-9_-]{43};/);
    for (const flag of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(set.includes(flag), flag);
    const token = cookie.split('=')[1];
    const rows = env.DB.sql.prepare('SELECT * FROM sessions').all();
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(token), 'không lưu token gốc');
    const session = await (await req('/api/session')).json();
    assert.deepEqual(session, { admin: true, loginEnabled: true }, 'không trả tên đăng nhập ra ngoài');
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 201);
    assert.ok(auditRows().some((r) => r.action === 'create' && r.actor === 'admin'));
    assert.ok(!JSON.stringify(rows).includes(ADMIN), 'không lưu tên đăng nhập');
    assert.ok(!auditRows().some((r) => JSON.stringify(r).includes(ADMIN)), 'nhật ký không chứa tên đăng nhập');
  });

  test('sai tên hoặc sai mật khẩu: cùng một thông báo, không có cookie', async () => {
    const a = await login(ADMIN, 'sai-mat-khau-123');
    const b = await login('admin', ADMIN_PASSWORD);
    const c = await login(ADMIN.toUpperCase(), ADMIN_PASSWORD);
    for (const r of [a, b, c]) {
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('set-cookie'), null);
    }
    assert.equal((await a.json()).error, (await b.json()).error);
    assert.equal((await login('', '')).status, 400);
    assert.equal((await login(ADMIN, 'x'.repeat(129))).status, 400);
  });

  test('sai 5 lần thì khóa IP đó 15 phút, kể cả khi nhập đúng; IP khác vẫn vào được', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login(ADMIN, `sai-${i}-mat-khau`)).status, 401);
    assert.equal((await login()).status, 429);
    ip = '198.51.100.9';
    assert.equal((await login()).status, 200);
    assert.ok(auditRows().filter((r) => r.action === 'login.fail').length >= 6);
  });

  test('đăng nhập cần tiêu đề chống CSRF và cùng nguồn', async () => {
    assert.equal((await login(ADMIN, ADMIN_PASSWORD, { headers: { 'X-Requested-With': '' } })).status, 403);
    assert.equal((await login(ADMIN, ADMIN_PASSWORD, { headers: { Origin: 'https://evil.example' } })).status, 403);
  });

  test('đăng xuất, cookie giả, hết hạn, đổi mật khẩu đều làm mất quyền ghi', async () => {
    await login();
    const old = cookie;
    assert.equal((await req('/api/logout', { method: 'POST' })).status, 204);
    cookie = old;
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401, 'cookie sau khi đăng xuất');

    cookie = `__Host-quy_sid=${'A'.repeat(43)}`;
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401, 'cookie giả');

    await login();
    env.DB.sql.exec('UPDATE sessions SET expires_at = 1');
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401, 'hết hạn tuyệt đối');

    await login();
    env.DB.sql.exec(`UPDATE sessions SET last_seen = ${Date.now() - 3 * 60 * 60 * 1000}`);
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401, 'không hoạt động quá lâu');

    await login();
    env.ADMIN_CREDENTIAL_HASH = await hashPassword(credentialString(ADMIN, 'Mat-khau-moi-hoan-toan-2027'));
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401, 'đổi mật khẩu');
    assert.equal((await login()).status, 401, 'mật khẩu cũ hết hiệu lực');
  });

  test('secret cấu hình sai: không ai ghi được, đăng nhập báo 503 (không quay về tài khoản dựng sẵn)', async () => {
    env = makeEnv({ ADMIN_CREDENTIAL_HASH: 'plain-text-password' });
    assert.equal((await login(ADMIN, 'plain-text-password')).status, 503);
    assert.equal((await req('/api/entries', { method: 'POST', json: gop() })).status, 401);
    assert.deepEqual(await (await req('/api/session')).json(), { admin: false, loginEnabled: false });
  });

  test('không đặt secret thì dùng tài khoản dựng sẵn (chỉ có hash trong code)', async () => {
    env = makeEnv({ ADMIN_CREDENTIAL_HASH: '' });
    assert.ok(parseHash(BUILTIN_ADMIN_CREDENTIAL), 'hash dựng sẵn hợp lệ');
    assert.deepEqual(await (await req('/api/session')).json(), { admin: false, loginEnabled: true });
    assert.equal((await login(ADMIN, ADMIN_PASSWORD)).status, 401, 'tài khoản test không mở được tài khoản dựng sẵn');
  });

  test('chính sách mật khẩu và băm PBKDF2', async () => {
    for (const weak of ['123456', '1234567', 'password', 'Password1', '11111111', '12345678901', 'admin-test2026']) {
      assert.ok(passwordProblem(weak, ADMIN), weak);
    }
    assert.equal(passwordProblem('Lau-thai-co-ba-2026', ADMIN), null);
    const parsed = parseHash(ADMIN_HASH);
    assert.ok(parsed);
    assert.equal(await verifyPassword(credentialString(ADMIN, ADMIN_PASSWORD), parsed), true);
    assert.equal(await verifyPassword(credentialString(ADMIN, `${ADMIN_PASSWORD} `), parsed), false);
    assert.equal(await verifyPassword(credentialString('khac', ADMIN_PASSWORD), parsed), false);
    assert.notEqual(await hashPassword(credentialString(ADMIN, ADMIN_PASSWORD)), ADMIN_HASH, 'mỗi lần băm có salt mới');
  });
});

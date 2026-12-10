import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import path from 'node:path';
import { createApp } from '../server.js';

let server;
let base;
let dataDir;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

function req(pathname, { method = 'GET', json, body, headers = {} } = {}) {
  const h = { 'X-Requested-With': 'quy-an-uong', ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  return fetch(base + pathname, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body });
}
const post = async (json) => (await req('/api/entries', { method: 'POST', json })).json();
const gop = (over = {}) => ({ kind: 'gop', date: '2026-03-01', amount: 500_000, note: '', person: 'Lan', ...over });
const chi = (over = {}) => ({ kind: 'chi', date: '2026-03-15', amount: 850_000, note: 'Lẩu Thái', person: '', ...over });
const upload = (id, buf, type) => req(`/api/entries/${id}/photos`, { method: 'POST', body: buf, headers: { 'Content-Type': type } });

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'quy-an-uong-test-'));
  ({ server } = await createApp({ dataDir }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dataDir, { recursive: true, force: true });
});

test('góp và chi: tính quỹ còn, tổng theo tháng và theo người', async () => {
  await post(gop({ person: 'Lan' }));
  await post(gop({ person: 'Minh', amount: 300_000 }));
  await post(gop({ person: 'lan', date: '2026-04-01' }));
  await post(chi());
  const all = await (await req('/api/entries')).json();
  assert.equal(all.balance, 500_000 + 300_000 + 500_000 - 850_000);
  const march = await (await req('/api/entries?month=2026-03')).json();
  assert.deepEqual(march.period, { gop: 800_000, chi: 850_000 });
  assert.equal(march.balance, all.balance, 'quỹ còn luôn tính trên toàn bộ');
  assert.equal(all.people.find((p) => p.name === 'Lan').gop, 1_000_000, 'gộp tên không phân biệt hoa thường');
  assert.deepEqual(all.items.map((e) => e.date), ['2026-04-01', '2026-03-15', '2026-03-01', '2026-03-01'], 'mới nhất lên đầu');
});

test('tìm theo món, tên và lọc theo loại, người', async () => {
  const byWord = await (await req(`/api/entries?q=${encodeURIComponent('LẨU')}`)).json();
  assert.ok(byWord.items.length >= 1 && byWord.items.every((e) => e.note.includes('Lẩu')));
  const onlyGop = await (await req('/api/entries?kind=gop')).json();
  assert.ok(onlyGop.items.every((e) => e.kind === 'gop'));
  const minh = await (await req(`/api/entries?person=${encodeURIComponent('minh')}`)).json();
  assert.equal(minh.items.length, 1);
});

test('từ chối dữ liệu không hợp lệ', async () => {
  const bad = [
    chi({ amount: 0 }), chi({ amount: -1 }), chi({ amount: 2.5 }), chi({ amount: 1e10 }), chi({ amount: '100' }),
    chi({ date: '2026-02-30' }), chi({ kind: 'thu' }), chi({ note: '' }), gop({ person: '  ' }),
    chi({ note: 'x'.repeat(201) }), chi({ note: 'a\u0000b' }), { ...chi(), photos: [] },
  ];
  for (const body of bad) {
    const res = await req('/api/entries', { method: 'POST', json: body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await req('/api/entries', { method: 'POST', body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await req('/api/entries?month=2026-13')).status, 400);
});

test('sửa cần đúng phiên bản; bản cũ bị từ chối', async () => {
  const e = await post(chi());
  const ok = await req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: 900_000 }), version: 1 } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).version, 2);
  const stale = await req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: 1 }), version: 1 } });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).current.amount, 900_000);
});

test('sửa đồng thời cùng phiên bản: chỉ một yêu cầu thắng', async () => {
  const e = await post(chi());
  const res = await Promise.all([1, 2, 3, 4].map((i) => req(`/api/entries/${e.id}`, { method: 'PUT', json: { ...chi({ amount: i * 1000 }), version: 1 } })));
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409, 409, 409]);
});

test('ghi đồng thời không mất dữ liệu', async () => {
  const before = (await (await req('/api/entries?limit=500')).json()).total;
  await Promise.all(Array.from({ length: 30 }, () => post(gop({ person: 'Hà', date: '2025-01-01' }))));
  const db = JSON.parse(await readFile(path.join(dataDir, 'quy.json'), 'utf8'));
  assert.equal(db.entries.length, before + 30);
});

test('tải, xem, gỡ ảnh hóa đơn', async () => {
  const e = await post(chi());
  const up = await req(`/api/entries/${e.id}/photos`, { method: 'POST', body: PNG, headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('../../hoá đơn.png') } });
  assert.equal(up.status, 201);
  const photo = (await up.json()).photos[0];
  assert.equal(photo.name, 'hoá đơn.png');
  const img = await req(`/api/photos/${photo.id}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  const files = await readdir(path.join(dataDir, 'photos'));
  assert.ok(files.every((f) => /^[0-9a-f-]{36}\.(png|jpg|webp)$/.test(f)), 'tên tệp do máy chủ đặt');
  assert.equal((await req(`/api/entries/${e.id}/photos/${photo.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await req(`/api/photos/${photo.id}`)).status, 404);
});

test('chặn tệp giả ảnh, sai định dạng, quá cỡ và quá 6 ảnh', async () => {
  const e = await post(chi());
  const html = Buffer.from('<html><script>alert(1)</script></html>'.padEnd(64, ' '));
  assert.equal((await upload(e.id, html, 'image/png')).status, 415);
  assert.equal((await upload(e.id, JPEG, 'image/png')).status, 415);
  assert.equal((await upload(e.id, Buffer.from('<svg/>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(e.id, Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]), 'image/jpeg')).status, 413);
  for (let i = 0; i < 6; i++) assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 201);
  assert.equal((await upload(e.id, JPEG, 'image/jpeg')).status, 409);
});

test('xóa khoản: cần đúng phiên bản và xóa luôn ảnh', async () => {
  const e = await post(chi({ amount: 123_000 }));
  const withPhoto = await (await upload(e.id, JPEG, 'image/jpeg')).json();
  const photoFile = (await readdir(path.join(dataDir, 'photos'))).length;
  assert.equal((await req(`/api/entries/${e.id}?version=1`, { method: 'DELETE' })).status, 409);
  assert.equal((await req(`/api/entries/${e.id}`, { method: 'DELETE' })).status, 400);
  assert.equal((await req(`/api/entries/${e.id}?version=${withPhoto.version}`, { method: 'DELETE' })).status, 204);
  assert.equal((await req(`/api/entries/${e.id}`)).status, 404);
  assert.equal((await readdir(path.join(dataDir, 'photos'))).length, photoFile - 1);
  assert.equal((await req(`/api/photos/${withPhoto.photos[0].id}`)).status, 404);
});

test('chặn yêu cầu ghi từ trang khác, thiếu tiêu đề và Host lạ', async () => {
  assert.equal((await req('/api/entries', { method: 'POST', json: chi(), headers: { Origin: 'http://evil.example' } })).status, 403);
  const noHeader = await fetch(`${base}/api/entries`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chi()) });
  assert.equal(noHeader.status, 403);
  const status = await new Promise((resolve, reject) => {
    const r = request(`${base}/api/entries`, { headers: { Host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject);
    r.end();
  });
  assert.equal(status, 421);
  assert.match(await readFile(path.join(dataDir, 'audit.log'), 'utf8'), /"security.reject"/);
});

test('không lộ tệp ngoài danh sách; mã định danh sai trả 404', async () => {
  for (const p of ['/server.js', '/%2e%2e/package.json', '/data/quy.json', '/lib/store.js']) {
    assert.equal((await req(p)).status, 404, p);
  }
  assert.equal((await req('/api/entries/not-a-uuid')).status, 404);
  assert.equal((await req('/api/photos/..%2F..%2Fquy.json')).status, 404);
});

test('trang chính có tiêu đề bảo mật; lỗi không lộ chi tiết', async () => {
  const res = await req('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const bad = await req('/api/entries', { method: 'POST', body: '{bad', headers: { 'Content-Type': 'application/json' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(await bad.json()), ['error']);
});

// Ledger storage on Cloudflare D1: records and receipt photos (as BLOBs, so no R2 bucket is needed).
// Photos are capped at LIMITS.maxUploadBytes, below D1's 2 MB row limit.
// Every mutation is a single statement or a D1 batch (one transaction) whose WHERE clause
// carries the version check, so concurrent requests can never both win.
import { HttpError, IMAGE_TYPES, LIMITS, UUID_RE } from '../lib/validate.js';
import { publicEntry, summarize } from '../lib/ledger.js';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('gop', 'chi')),
    date TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND ${LIMITS.amountMax}),
    note TEXT NOT NULL,
    person TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1)
  )`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 1 AND ${LIMITS.maxUploadBytes}),
    data BLOB NOT NULL,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS photos_entry ON photos(entry_id)',
  `CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    t TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail TEXT NOT NULL
  )`,
];

const ENTRY_COLS = 'id, kind, date, amount, note, person, created_at, updated_at, version';
const notFound = () => new HttpError(404, 'Không tìm thấy khoản này. Có thể ai đó vừa xóa nó.');

function rowToEntry(r, photos = []) {
  return {
    id: r.id, kind: r.kind, date: r.date, amount: r.amount, note: r.note, person: r.person,
    createdAt: r.created_at, updatedAt: r.updated_at, version: r.version, photos,
  };
}

export class D1Store {
  constructor(db) {
    this.db = db;
  }

  async init(extraSchema = []) {
    await this.db.batch([...SCHEMA, ...extraSchema].map((sql) => this.db.prepare(sql)));
    return this;
  }

  async audit(action, actor, detail = {}) {
    try {
      await this.db.prepare('INSERT INTO audit (t, action, actor, detail) VALUES (?, ?, ?, ?)')
        .bind(new Date().toISOString(), action, String(actor).slice(0, 200), JSON.stringify(detail)).run();
    } catch (err) {
      console.error('Không ghi được nhật ký:', err?.message);
    }
    // Also visible in Workers Logs: ids, action and actor only, never notes or photo contents.
    console.log(JSON.stringify({ audit: action, actor, ...detail }));
  }

  async #photosOf(entryId) {
    const { results } = await this.db.prepare('SELECT id, name, size FROM photos WHERE entry_id = ? ORDER BY created_at, id').bind(entryId).all();
    return results;
  }

  async #load(id) {
    const row = await this.db.prepare(`SELECT ${ENTRY_COLS} FROM entries WHERE id = ?`).bind(id).first();
    if (!row) return null;
    return rowToEntry(row, await this.#photosOf(id));
  }

  /** After a guarded write changed nothing: tell "gone" (404) from "edited meanwhile" (409). */
  async #conflict(id) {
    const current = await this.#load(id);
    if (!current) throw notFound();
    throw new HttpError(409, 'Khoản này vừa được người khác sửa. Tải lại để xem bản mới nhất.', { current: publicEntry(current) });
  }

  async get(id) {
    const e = await this.#load(id);
    if (!e) throw notFound();
    return publicEntry(e);
  }

  async create(input, actor) {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await this.db.prepare(`INSERT INTO entries (${ENTRY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .bind(id, input.kind, input.date, input.amount, input.note, input.person, now, now).run();
    await this.audit('create', actor, { id });
    return this.get(id);
  }

  async update(id, input, actor) {
    const row = await this.db.prepare(
      `UPDATE entries SET kind = ?, date = ?, amount = ?, note = ?, person = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ? RETURNING id`,
    ).bind(input.kind, input.date, input.amount, input.note, input.person, new Date().toISOString(), id, input.version).first();
    if (!row) await this.#conflict(id);
    await this.audit('update', actor, { id });
    return this.get(id);
  }

  async remove(id, version, actor) {
    // Photos go with the entry (ON DELETE CASCADE) in the same statement.
    const row = await this.db.prepare('DELETE FROM entries WHERE id = ? AND version = ? RETURNING amount, kind').bind(id, version).first();
    if (!row) await this.#conflict(id);
    await this.audit('delete', actor, { id, amount: row.amount, kind: row.kind });
  }

  async assertExists(id) {
    const row = await this.db.prepare('SELECT 1 AS ok FROM entries WHERE id = ?').bind(id).first();
    if (!row) throw notFound();
  }

  async addPhoto(id, bytes, mime, name, actor) {
    const pid = crypto.randomUUID();
    const now = new Date().toISOString();
    // The photo cap and the entry's existence are checked inside the same transaction as the insert.
    const [ins] = await this.db.batch([
      this.db.prepare(
        `INSERT INTO photos (id, entry_id, name, mime, size, data, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM entries WHERE id = ?)
           AND (SELECT COUNT(*) FROM photos WHERE entry_id = ?) < ?
         RETURNING id`,
      ).bind(pid, id, name, mime, bytes.byteLength, bytes, now, id, id, LIMITS.maxPhotos),
      this.db.prepare('UPDATE entries SET version = version + 1, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM photos WHERE id = ?)')
        .bind(now, id, pid),
    ]);
    if (!ins.results.length) {
      await this.assertExists(id);
      throw new HttpError(409, `Mỗi khoản kèm tối đa ${LIMITS.maxPhotos} ảnh.`);
    }
    await this.audit('photo.add', actor, { id, photo: pid, size: bytes.byteLength });
    return this.get(id);
  }

  async removePhoto(id, pid, actor) {
    const [del] = await this.db.batch([
      this.db.prepare('DELETE FROM photos WHERE id = ? AND entry_id = ? RETURNING id').bind(pid, id),
      this.db.prepare('UPDATE entries SET version = version + 1, updated_at = ? WHERE id = ? AND changes() > 0')
        .bind(new Date().toISOString(), id),
    ]);
    if (!del.results.length) {
      await this.assertExists(id);
      throw new HttpError(404, 'Không tìm thấy ảnh.');
    }
    await this.audit('photo.remove', actor, { id, photo: pid });
    return this.get(id);
  }

  async getPhoto(pid) {
    if (!UUID_RE.test(pid)) return null;
    const row = await this.db.prepare('SELECT mime, name, data FROM photos WHERE id = ?').bind(pid).first();
    if (!row) return null;
    // D1 returns BLOBs as an array of byte values; local SQLite drivers may return a typed array.
    const body = row.data instanceof Uint8Array ? row.data
      : row.data instanceof ArrayBuffer ? new Uint8Array(row.data) : Uint8Array.from(row.data);
    return { body, size: body.byteLength, mime: row.mime, name: row.name };
  }

  async list(query) {
    const [entries, photos] = await this.db.batch([
      this.db.prepare(`SELECT ${ENTRY_COLS} FROM entries`),
      this.db.prepare('SELECT id, entry_id, name, size FROM photos ORDER BY created_at, id'),
    ]);
    const byEntry = new Map();
    for (const p of photos.results) {
      if (!byEntry.has(p.entry_id)) byEntry.set(p.entry_id, []);
      byEntry.get(p.entry_id).push({ id: p.id, name: p.name, size: p.size });
    }
    return summarize(entries.results.map((r) => rowToEntry(r, byEntry.get(r.id) || [])), query);
  }
}

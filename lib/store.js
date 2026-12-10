import { readFile, writeFile, rename, mkdir, unlink, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HttpError, IMAGE_TYPES, LIMITS, UUID_RE } from './validate.js';
import { publicEntry, summarize } from './ledger.js';

async function renameWithRetry(from, to) {
  // Windows can briefly lock the target (antivirus, indexer); retry a few times.
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'quy.json');
    this.photoDir = path.join(dir, 'photos');
    this.auditFile = path.join(dir, 'audit.log');
    this.queue = Promise.resolve();
    this.db = null;
  }

  async init() {
    await mkdir(this.photoDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      if (!parsed || !Array.isArray(parsed.entries)) throw new Error('quy.json có cấu trúc không hợp lệ');
      this.db = parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.db = { schema: 1, entries: [] };
    }
    return this;
  }

  /** Serializes every mutation so read-modify-write cycles never interleave. */
  #exclusive(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async #commit(next) {
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(next, null, 1), { flag: 'wx' });
      await renameWithRetry(tmp, this.file);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    this.db = next;
  }

  async audit(event) {
    try {
      await appendFile(this.auditFile, JSON.stringify({ t: new Date().toISOString(), ...event }) + '\n');
    } catch (err) {
      console.error('Không ghi được nhật ký:', err.code);
    }
  }

  #find(db, id) {
    const e = db.entries.find((x) => x.id === id);
    if (!e) throw new HttpError(404, 'Không tìm thấy khoản này. Có thể ai đó vừa xóa nó.');
    return e;
  }

  #checkVersion(e, version) {
    if (e.version !== version) {
      throw new HttpError(409, 'Khoản này vừa được người khác sửa. Tải lại để xem bản mới nhất.', { current: publicEntry(e) });
    }
  }

  get(id) {
    return publicEntry(this.#find(this.db, id));
  }

  create(input, actor) {
    return this.#exclusive(async () => {
      const next = structuredClone(this.db);
      const now = new Date().toISOString();
      const e = { id: randomUUID(), kind: input.kind, date: input.date, amount: input.amount, note: input.note, person: input.person, photos: [], createdAt: now, updatedAt: now, version: 1 };
      next.entries.push(e);
      await this.#commit(next);
      await this.audit({ action: 'create', id: e.id, actor });
      return publicEntry(e);
    });
  }

  update(id, input, actor) {
    return this.#exclusive(async () => {
      const next = structuredClone(this.db);
      const e = this.#find(next, id);
      this.#checkVersion(e, input.version);
      Object.assign(e, { kind: input.kind, date: input.date, amount: input.amount, note: input.note, person: input.person, updatedAt: new Date().toISOString(), version: e.version + 1 });
      await this.#commit(next);
      await this.audit({ action: 'update', id, actor });
      return publicEntry(e);
    });
  }

  remove(id, version, actor) {
    return this.#exclusive(async () => {
      const next = structuredClone(this.db);
      const e = this.#find(next, id);
      this.#checkVersion(e, version);
      next.entries = next.entries.filter((x) => x.id !== id);
      await this.#commit(next);
      // Files go only after the record no longer points at them.
      await Promise.all(e.photos.map((p) => unlink(path.join(this.photoDir, p.file)).catch(() => {})));
      await this.audit({ action: 'delete', id, amount: e.amount, kind: e.kind, actor });
    });
  }

  addPhoto(id, buffer, mime, name, actor) {
    return this.#exclusive(async () => {
      const next = structuredClone(this.db);
      const e = this.#find(next, id);
      if (e.photos.length >= LIMITS.maxPhotos) throw new HttpError(409, `Mỗi khoản kèm tối đa ${LIMITS.maxPhotos} ảnh.`);
      const pid = randomUUID();
      const file = `${pid}.${IMAGE_TYPES[mime]}`;
      const full = path.join(this.photoDir, file);
      await writeFile(full, buffer, { flag: 'wx' });
      e.photos.push({ id: pid, file, name, mime, size: buffer.length });
      e.updatedAt = new Date().toISOString();
      e.version += 1;
      try {
        await this.#commit(next);
      } catch (err) {
        await unlink(full).catch(() => {});
        throw err;
      }
      await this.audit({ action: 'photo.add', id, photo: pid, size: buffer.length, actor });
      return publicEntry(e);
    });
  }

  removePhoto(id, pid, actor) {
    return this.#exclusive(async () => {
      const next = structuredClone(this.db);
      const e = this.#find(next, id);
      const idx = e.photos.findIndex((p) => p.id === pid);
      if (idx === -1) throw new HttpError(404, 'Không tìm thấy ảnh.');
      const [removed] = e.photos.splice(idx, 1);
      e.updatedAt = new Date().toISOString();
      e.version += 1;
      await this.#commit(next);
      await unlink(path.join(this.photoDir, removed.file)).catch(() => {});
      await this.audit({ action: 'photo.remove', id, photo: pid, actor });
      return publicEntry(e);
    });
  }

  getPhoto(pid) {
    if (!UUID_RE.test(pid)) return null;
    for (const e of this.db.entries) {
      const p = e.photos.find((x) => x.id === pid);
      if (p) return { path: path.join(this.photoDir, p.file), mime: p.mime, name: p.name };
    }
    return null;
  }

  list(query) {
    return summarize(this.db.entries, query);
  }
}

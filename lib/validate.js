export class HttpError extends Error {
  constructor(status, message, extra = undefined) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const LIMITS = Object.freeze({
  amountMax: 999_999_999,
  note: 200,
  person: 60,
  query: 100,
  fileName: 120,
  maxPhotos: 6,
  maxUploadBytes: 1_800_000, // photos live in Cloudflare D1, whose rows are capped at 2 MB
  maxJsonBytes: 16 * 1024,
  maxListLimit: 500,
});

export const KINDS = Object.freeze(['gop', 'chi']);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CONTROL_RE = /[\u0000-\u001F\u007F‪-‮⁦-⁩]/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ENTRY_FIELDS = new Set(['kind', 'date', 'amount', 'note', 'person', 'version']);

const bad = (message) => new HttpError(400, message);

export function cleanString(value, label, { min = 0, max }) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw bad(`${label} phải là chữ.`);
  const v = value.normalize('NFC').trim();
  if (CONTROL_RE.test(v)) throw bad(`${label} có ký tự không hợp lệ.`);
  if (v.length < min) throw bad(`Cần nhập ${label.toLowerCase()}.`);
  if (v.length > max) throw bad(`${label} dài tối đa ${max} ký tự.`);
  return v;
}

export function isValidDate(s) {
  if (typeof s !== 'string') return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** A contribution needs who paid in; a spending needs what it was for. */
export function validateEntry(body, { update = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Dữ liệu không hợp lệ.');
  for (const key of Object.keys(body)) {
    if (!ENTRY_FIELDS.has(key)) throw bad('Dữ liệu có trường không được phép.');
  }
  if (!KINDS.includes(body.kind)) throw bad('Chọn góp tiền hoặc chi tiêu.');
  if (update && (!Number.isSafeInteger(body.version) || body.version < 1)) throw bad('Thiếu phiên bản của khoản này.');
  if (!isValidDate(body.date)) throw bad('Ngày không hợp lệ.');
  if (!Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > LIMITS.amountMax) {
    throw bad('Số tiền phải là số nguyên dương, tối đa 999.999.999 đ.');
  }
  const isGop = body.kind === 'gop';
  return {
    kind: body.kind,
    date: body.date,
    amount: body.amount,
    note: cleanString(body.note, isGop ? 'Ghi chú' : 'Nội dung chi', { min: isGop ? 0 : 1, max: LIMITS.note }),
    person: cleanString(body.person, isGop ? 'Người góp' : 'Người trả', { min: isGop ? 1 : 0, max: LIMITS.person }),
    version: body.version,
  };
}

function intParam(raw, label, { min, max, fallback }) {
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,9}$/.test(raw)) throw bad(`${label} không hợp lệ.`);
  const n = Number(raw);
  if (n < min || n > max) throw bad(`${label} không hợp lệ.`);
  return n;
}

export function parseListQuery(params) {
  const kind = params.get('kind') || '';
  if (kind && !KINDS.includes(kind)) throw bad('Loại không hợp lệ.');
  const month = params.get('month') || '';
  if (month && !MONTH_RE.test(month)) throw bad('Tháng không hợp lệ.');
  return {
    q: cleanString(params.get('q'), 'Từ khóa', { max: LIMITS.query }),
    kind,
    month,
    person: cleanString(params.get('person'), 'Tên', { max: LIMITS.person }),
    limit: intParam(params.get('limit'), 'Giới hạn', { min: 1, max: LIMITS.maxListLimit, fallback: 200 }),
    offset: intParam(params.get('offset'), 'Vị trí', { min: 0, max: 1_000_000, fallback: 0 }),
  };
}

export function parseVersion(raw) {
  if (!raw || !/^\d{1,9}$/.test(raw) || Number(raw) < 1) throw bad('Thiếu phiên bản của khoản này.');
  return Number(raw);
}

export const IMAGE_TYPES = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});

/** Identifies the image format from its magic bytes; never trusts the client's Content-Type alone. */
// Works on any Uint8Array (a Node Buffer is one), so the Worker can share it.
const startsWith = (buf, bytes, at = 0) => bytes.every((b, i) => buf[at + i] === b);
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

export function sniffImage(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 12) return null;
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(buf, PNG_MAGIC)) return 'image/png';
  if (startsWith(buf, RIFF) && startsWith(buf, WEBP, 8)) return 'image/webp';
  return null;
}

export function cleanFileName(raw) {
  let name = '';
  try {
    name = decodeURIComponent(String(raw ?? ''));
  } catch {
    name = '';
  }
  name = name.normalize('NFC').replace(/[\u0000-\u001F\u007F‪-‮⁦-⁩]/g, '');
  name = name.split(/[\\/]/).pop().trim().slice(0, LIMITS.fileName);
  return name || 'hoa-don';
}

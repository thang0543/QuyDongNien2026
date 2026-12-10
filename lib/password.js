// Password hashing shared by the Worker and scripts/hash-password.js (WebCrypto only, runs on both).
// Format: pbkdf2-sha256.<iterations>.<salt b64url>.<hash b64url> — no "$" so it survives shells and .dev.vars.
// 100 000 iterations is the most the Workers runtime allows for PBKDF2.

export const PBKDF2_ITERATIONS = 100_000;
const PREFIX = 'pbkdf2-sha256';
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

/** The admin credential is hashed as one string so the username is never stored on its own. */
export function credentialString(username, password) {
  return `${String(username).normalize('NFC').trim()}\n${password}`;
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return [PREFIX, PBKDF2_ITERATIONS, b64url(salt), b64url(await derive(password, salt, PBKDF2_ITERATIONS))].join('.');
}

export function parseHash(stored) {
  const parts = String(stored || '').trim().split('.');
  if (parts.length !== 4 || parts[0] !== PREFIX || Number(parts[1]) !== PBKDF2_ITERATIONS) return null;
  try {
    const salt = fromB64url(parts[2]);
    const hash = fromB64url(parts[3]);
    if (salt.length < 16 || hash.length !== 32) return null;
    return { salt, hash, iterations: PBKDF2_ITERATIONS };
  } catch {
    return null;
  }
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Constant-time compare of the derived key; always does the full PBKDF2 work. */
export async function verifyPassword(password, parsed) {
  const derived = await derive(String(password), parsed.salt, parsed.iterations);
  return equal(derived, parsed.hash);
}

// The most common leaked passwords (a short list; scripts/hash-password.js rejects these).
const COMMON = new Set(`123456 123456789 12345678 password qwerty123 qwerty1 111111 12345 1234567 123123 1234567890
000000 abc123 password1 iloveyou 1q2w3e4r 123321 qwertyuiop 654321 666666 987654321 1qaz2wsx 7777777 121212 112233
qwerty 11111111 88888888 66666666 99999999 00000000 12341234 aa123456 a123456 123456a 1234qwer 147258369 159753
anhyeuem matkhau 123456aa abcd1234 admin123 admin@123 password123 passw0rd p@ssw0rd p@ssword welcome1 letmein
iloveyou1 sunshine princess dragon monkey football baseball superman trustno1 master shadow 1234abcd 147258
zxcvbnm asdfghjkl 123qwe 123abc 1q2w3e 1q2w3e4r5t q1w2e3r4 vietnam123 hanoi123 saigon123 iloveyou123`.split(/\s+/));

/** Returns an error message, or null when the password is acceptable. */
export function passwordProblem(password, username = '') {
  const p = String(password);
  if (p.length < PASSWORD_MIN) return `Mật khẩu cần ít nhất ${PASSWORD_MIN} ký tự (nên từ 15 ký tự trở lên).`;
  if (p.length > PASSWORD_MAX) return `Mật khẩu dài tối đa ${PASSWORD_MAX} ký tự.`;
  const lower = p.toLowerCase();
  if (COMMON.has(lower)) return 'Mật khẩu này quá phổ biến, dễ bị đoán.';
  if (/^(.)\1+$/.test(p) || (/^\d+$/.test(p) && p.length < 12)) return 'Mật khẩu quá dễ đoán (chỉ toàn số hoặc lặp một ký tự).';
  if (username && lower.includes(username.toLowerCase())) return 'Mật khẩu không được chứa tên đăng nhập.';
  return null;
}

// Verifies the Cloudflare Access JWT (Cf-Access-Jwt-Assertion) on every API request.
// Access sits in front of the Worker; checking its signed token here means a request that
// somehow bypasses Access (another route, a misconfigured policy) still gets no data.

const TEAM_RE = /^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/;
const AUD_RE = /^[0-9a-f]{64}$/;
const CLOCK_SKEW_S = 60;
const KEY_TTL_MS = 10 * 60 * 1000;

export class AuthError extends Error {}

const keyCache = new Map(); // team -> { at, keys: Map<kid, CryptoKey> }

function b64urlBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function b64urlJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
}

async function loadKeys(team, fetchImpl) {
  const res = await fetchImpl(`https://${team}/cdn-cgi/access/certs`, { cf: { cacheTtl: 300 } });
  if (!res.ok) throw new Error(`Access certs HTTP ${res.status}`);
  const { keys = [] } = await res.json();
  const out = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== 'RSA' || !jwk.kid) continue;
    out.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  keyCache.set(team, { at: Date.now(), keys: out });
  return out;
}

async function keyFor(team, kid, fetchImpl) {
  const cached = keyCache.get(team);
  if (cached && Date.now() - cached.at < KEY_TTL_MS && cached.keys.has(kid)) return cached.keys.get(kid);
  // Unknown kid: Access may have rotated its keys, so refetch once.
  return (await loadKeys(team, fetchImpl)).get(kid);
}

export function accessConfig(env) {
  const team = String(env.ACCESS_TEAM_DOMAIN || '').trim().toLowerCase();
  const aud = String(env.ACCESS_AUD || '').trim().toLowerCase();
  if (!team && !aud) return null;
  if (!TEAM_RE.test(team) || !AUD_RE.test(aud)) throw new Error('ACCESS_TEAM_DOMAIN hoặc ACCESS_AUD sai định dạng');
  return { team, aud };
}

/** Returns the signed-in user's email, or throws AuthError. */
export async function verifyAccessJwt(token, { team, aud }, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (typeof token !== 'string' || token.length > 8192) throw new AuthError('missing');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('malformed');
  let header;
  let payload;
  try {
    header = b64urlJson(parts[0]);
    payload = b64urlJson(parts[1]);
  } catch {
    throw new AuthError('malformed');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new AuthError('alg');
  const key = await keyFor(team, header.kid, fetchImpl);
  if (!key) throw new AuthError('kid');
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new AuthError('signature');

  const t = Math.floor(now / 1000);
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) throw new AuthError('aud');
  if (payload.iss !== `https://${team}`) throw new AuthError('iss');
  if (!Number.isFinite(payload.exp) || payload.exp + CLOCK_SKEW_S < t) throw new AuthError('expired');
  if (Number.isFinite(payload.nbf) && payload.nbf - CLOCK_SKEW_S > t) throw new AuthError('nbf');
  if (typeof payload.email !== 'string' || !payload.email) throw new AuthError('identity');
  return payload.email.toLowerCase();
}

export function _resetKeyCacheForTests() {
  keyCache.clear();
}

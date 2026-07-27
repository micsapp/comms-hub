/**
 * Password hashing — scrypt from node:crypto.
 *
 * Chosen over argon2/bcrypt because those are native modules, and the project's
 * "no compiler needed" property (see README Requirements) is worth keeping.
 * scrypt is memory-hard and in the standard library.
 *
 * The stored string is self-describing:
 *
 *   scrypt$16384$8$1$<salt-b64url>$<hash-b64url>
 *
 * so the cost parameters can be raised later without breaking existing hashes —
 * verification reads them from the stored value, and `needsRehash()` tells the
 * login path when to transparently upgrade one.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number },
) => Promise<Buffer>;

/** Current cost. Raise N over time; old hashes keep verifying. */
const PARAMS = { N: 16384, r: 8, p: 1 };
const KEYLEN = 64;
const SALT_BYTES = 16;

const b64 = (b: Buffer) => b.toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url');

/** scrypt's default maxmem (32MB) is too tight once N goes up. */
const maxmem = (N: number, r: number) => Math.max(32 * 1024 * 1024, 256 * N * r * 2);

export async function hashPassword(password: string): Promise<string> {
  assertStrength(password);
  const salt = randomBytes(SALT_BYTES);
  const { N, r, p } = PARAMS;
  const hash = await scrypt(password, salt, KEYLEN, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N}$${r}$${p}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, sN, sr, sp, sSalt, sHash] = parts as [string, string, string, string, string, string];
  const N = Number(sN);
  const r = Number(sr);
  const p = Number(sp);
  if (!N || !r || !p) return false;

  const salt = unb64(sSalt);
  const expected = unb64(sHash);

  let actual: Buffer;
  try {
    actual = await scrypt(password, salt, expected.length, { N, r, p, maxmem: maxmem(N, r) });
  } catch {
    return false;
  }
  // Lengths must match before timingSafeEqual, which throws otherwise.
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** True when a hash was made with weaker parameters than we now use. */
export function needsRehash(stored: string | null): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return true;
  return Number(parts[1]) < PARAMS.N || Number(parts[2]) < PARAMS.r;
}

/**
 * Minimum bar only. Long passphrases beat character-class rules, so length is
 * what's enforced; the rest is left to the operator.
 */
export function assertStrength(password: string): void {
  if (typeof password !== 'string' || password.length < 10) {
    throw Object.assign(new Error('password must be at least 10 characters'), { statusCode: 400 });
  }
  if (password.length > 256) {
    throw Object.assign(new Error('password must be at most 256 characters'), { statusCode: 400 });
  }
}

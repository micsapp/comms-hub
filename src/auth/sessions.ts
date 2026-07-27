/**
 * Session issue / lookup / revoke.
 *
 * The client holds a random 32-byte token; the DB holds only its SHA-256. A
 * lookup therefore hashes the presented token and matches on an indexed column —
 * one indexed read, and a dumped database yields no usable sessions.
 *
 * Portability: plain SELECT/INSERT/DELETE on portable column types. Moving to
 * Postgres is a dialect change, not a rewrite.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, lt } from 'drizzle-orm';
import { db, schema } from '../db/client.js';

export const SESSION_COOKIE = 'ch_session';
/** 12h idle-free absolute lifetime; sliding renewal happens on touch. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type SessionUser = {
  id: string;
  orgId: string;
  email: string;
  name: string;
  role: string;
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createSession(
  userId: string,
  meta: { userAgent?: string; ip?: string } = {},
): Promise<{ token: string; expiresAt: number }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;

  await db.insert(schema.sessions).values({
    id: randomBytes(16).toString('hex'),
    userId,
    tokenHash: sha256(token),
    expiresAt,
    lastSeenAt: Date.now(),
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    ip: meta.ip ?? null,
    createdAt: Date.now(),
  });

  return { token, expiresAt };
}

/**
 * Resolve a token to its user, or null. Enforces expiry, user deactivation, and
 * the `sessionsValidFrom` watermark that a password change bumps.
 */
export async function resolveSession(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;

  const rows = await db
    .select({
      sessionId: schema.sessions.id,
      expiresAt: schema.sessions.expiresAt,
      createdAt: schema.sessions.createdAt,
      lastSeenAt: schema.sessions.lastSeenAt,
      id: schema.users.id,
      orgId: schema.users.orgId,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.users.role,
      isActive: schema.users.isActive,
      validFrom: schema.users.sessionsValidFrom,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .where(eq(schema.sessions.tokenHash, sha256(token)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const now = Date.now();
  if (row.expiresAt < now || !row.isActive || row.createdAt < row.validFrom) {
    await db.delete(schema.sessions).where(eq(schema.sessions.id, row.sessionId));
    return null;
  }

  // Sliding window, but only written once a minute — every request would make
  // each read a write, which is exactly what SQLite's single writer dislikes.
  if (now - row.lastSeenAt > 60_000) {
    await db
      .update(schema.sessions)
      .set({ lastSeenAt: now, expiresAt: now + SESSION_TTL_MS })
      .where(eq(schema.sessions.id, row.sessionId));
  }

  return { id: row.id, orgId: row.orgId, email: row.email, name: row.name, role: row.role };
}

export async function revokeSession(token: string | undefined): Promise<void> {
  if (!token) return;
  await db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, sha256(token)));
}

/** Every session for a user — used on password change and deactivation. */
export async function revokeAllForUser(userId: string): Promise<number> {
  const gone = await db.delete(schema.sessions).where(eq(schema.sessions.userId, userId)).returning();
  return gone.length;
}

export async function listSessionsForUser(userId: string) {
  return db
    .select({
      id: schema.sessions.id,
      createdAt: schema.sessions.createdAt,
      lastSeenAt: schema.sessions.lastSeenAt,
      expiresAt: schema.sessions.expiresAt,
      userAgent: schema.sessions.userAgent,
      ip: schema.sessions.ip,
    })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId));
}

/** Housekeeping; cheap enough to run on an interval. */
export async function purgeExpired(): Promise<number> {
  const gone = await db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, Date.now())).returning();
  return gone.length;
}

/** Constant-time compare for anything token-shaped. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

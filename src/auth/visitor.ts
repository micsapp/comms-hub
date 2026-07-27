/**
 * Visitor credentials — the anonymous half of authentication.
 *
 * Until this existed, a conversation UUID *was* the credential: anyone holding
 * one could read the thread, and a client could claim any `contactId` it liked.
 * A visitor now gets an opaque token bound to their contact, and every visitor
 * route checks that the thread being touched belongs to it.
 *
 * Carried in a custom header rather than a cookie, which is not an accident:
 * a cross-site page cannot set custom headers without a CORS preflight, and
 * CORS is registered with `origin: false`. So the widget gets no CSRF surface
 * to defend, and an embedded iframe on another domain still works because the
 * token travels in JS, not in cookie jars subject to partitioning.
 *
 * Mirrors `sessions.ts` deliberately: same hash-at-rest, same sliding renewal,
 * same portable column types. If you change one, look at the other.
 */
import { createHash, randomBytes } from 'node:crypto';
import { eq, lt } from 'drizzle-orm';
import { db, schema } from '../db/client.js';

export const VISITOR_HEADER = 'x-visitor-token';

/**
 * 30 days, sliding.
 *
 * Long because a support visitor comes back next week and expects their thread;
 * safe because the token grants nothing but access to conversations the same
 * visitor started.
 */
export const VISITOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type Visitor = { contactId: string; orgId: string };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function issueVisitorToken(contactId: string): Promise<{ token: string; expiresAt: number }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + VISITOR_TTL_MS;

  await db.insert(schema.contactTokens).values({
    id: randomBytes(16).toString('hex'),
    contactId,
    tokenHash: sha256(token),
    expiresAt,
    lastSeenAt: Date.now(),
    createdAt: Date.now(),
  });

  return { token, expiresAt };
}

/** Resolve a token to its contact, or null. Expired tokens are deleted on sight. */
export async function resolveVisitorToken(token: string | undefined): Promise<Visitor | null> {
  if (!token) return null;

  const rows = await db
    .select({
      tokenId: schema.contactTokens.id,
      expiresAt: schema.contactTokens.expiresAt,
      lastSeenAt: schema.contactTokens.lastSeenAt,
      contactId: schema.contacts.id,
      orgId: schema.contacts.orgId,
    })
    .from(schema.contactTokens)
    .innerJoin(schema.contacts, eq(schema.contactTokens.contactId, schema.contacts.id))
    .where(eq(schema.contactTokens.tokenHash, sha256(token)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const now = Date.now();
  if (row.expiresAt < now) {
    await db.delete(schema.contactTokens).where(eq(schema.contactTokens.id, row.tokenId));
    return null;
  }

  // Sliding, but written at most once a day. Sessions use a minute; a visitor
  // token lives for a month, so a finer touch would only add writes to SQLite's
  // single writer for no practical difference in expiry.
  if (now - row.lastSeenAt > 24 * 60 * 60 * 1000) {
    await db
      .update(schema.contactTokens)
      .set({ lastSeenAt: now, expiresAt: now + VISITOR_TTL_MS })
      .where(eq(schema.contactTokens.id, row.tokenId));
  }

  return { contactId: row.contactId, orgId: row.orgId };
}

export async function revokeVisitorTokensFor(contactId: string): Promise<number> {
  const gone = await db
    .delete(schema.contactTokens)
    .where(eq(schema.contactTokens.contactId, contactId))
    .returning();
  return gone.length;
}

/** Housekeeping, alongside the session purge. */
export async function purgeExpiredVisitorTokens(): Promise<number> {
  const gone = await db
    .delete(schema.contactTokens)
    .where(lt(schema.contactTokens.expiresAt, Date.now()))
    .returning();
  return gone.length;
}

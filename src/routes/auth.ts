/**
 * Login, logout, whoami, self-service password change.
 *
 * Everything here is deliberately quiet about *why* a login failed: unknown
 * email, no password set, wrong password and deactivated account all return the
 * same `invalid_credentials`, so the endpoint can't be used to enumerate staff.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { hashPassword, needsRehash, verifyPassword } from '../auth/passwords.js';
import {
  SESSION_COOKIE,
  createSession,
  listSessionsForUser,
  revokeAllForUser,
  revokeSession,
} from '../auth/sessions.js';
import { clearFailures, isLockedOut, loadUser, recordFailure, throttleKey, tokenFrom } from '../auth/middleware.js';

/** Secure only over TLS, so http://localhost logins still work in dev. */
function cookieHeader(token: string, expiresAt: number, req: { headers: Record<string, any> }): string {
  const proto = (req.headers['x-forwarded-proto'] as string) ?? 'http';
  const secure = proto === 'https' ? '; Secure' : '';
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    // Lax rather than Strict: Strict would drop the cookie when arriving from an
    // external link, logging people out for no security gain here.
    'SameSite=Lax',
    `Max-Age=${Math.floor((expiresAt - Date.now()) / 1000)}`,
  ].join('; ') + secure;
}

const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/login', async (req, reply) => {
    const body = z
      .object({ email: z.string().min(1), password: z.string().min(1) })
      .parse(req.body);

    const ip = req.ip;
    const key = throttleKey(body.email, ip);
    const wait = isLockedOut(key);
    if (wait) {
      return reply.code(429).send({ error: 'too_many_attempts', retryAfterSeconds: wait });
    }

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, body.email.toLowerCase().trim()))
      .limit(1);
    const user = rows[0];

    const ok = user ? await verifyPassword(body.password, user.passwordHash) : false;
    if (!user || !ok || !user.isActive) {
      recordFailure(key);
      // Uniform response — see file header.
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    clearFailures(key);

    // Opportunistic upgrade when cost parameters have moved on.
    if (needsRehash(user.passwordHash)) {
      await db
        .update(schema.users)
        .set({ passwordHash: await hashPassword(body.password) })
        .where(eq(schema.users.id, user.id));
    }

    const { token, expiresAt } = await createSession(user.id, {
      userAgent: req.headers['user-agent'],
      ip,
    });
    await db.update(schema.users).set({ lastLoginAt: Date.now() }).where(eq(schema.users.id, user.id));

    return reply
      .header('set-cookie', cookieHeader(token, expiresAt, req))
      .send({
        user: { id: user.id, orgId: user.orgId, email: user.email, name: user.name, role: user.role },
        // Returned for non-browser clients (chctl); browsers use the cookie.
        token,
        expiresAt,
      });
  });

  app.post('/api/auth/logout', async (req, reply) => {
    await revokeSession(tokenFrom(req));
    return reply.header('set-cookie', clearCookie).send({ ok: true });
  });

  app.get('/api/auth/me', async (req, reply) => {
    await loadUser(req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
    return { user: req.user };
  });

  app.get('/api/auth/sessions', async (req, reply) => {
    await loadUser(req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
    return listSessionsForUser(req.user.id);
  });

  /** Change own password. Requires the current one, even when logged in. */
  app.post('/api/auth/password', async (req, reply) => {
    await loadUser(req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });

    const body = z
      .object({ currentPassword: z.string().min(1), newPassword: z.string().min(1) })
      .parse(req.body);

    const rows = await db.select().from(schema.users).where(eq(schema.users.id, req.user.id)).limit(1);
    const user = rows[0];
    if (!user || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }

    let hash: string;
    try {
      hash = await hashPassword(body.newPassword);
    } catch (e: any) {
      return reply.code(400).send({ error: 'weak_password', message: e.message });
    }

    const now = Date.now();
    await db
      .update(schema.users)
      // sessionsValidFrom invalidates every session issued before this moment,
      // including any an attacker holds. The current one is reissued below.
      .set({ passwordHash: hash, passwordSetAt: now, sessionsValidFrom: now })
      .where(eq(schema.users.id, user.id));
    await revokeAllForUser(user.id);

    const { token, expiresAt } = await createSession(user.id, {
      userAgent: req.headers['user-agent'],
      ip: req.ip,
    });
    return reply
      .header('set-cookie', cookieHeader(token, expiresAt, req))
      .send({ ok: true, token, expiresAt, otherSessionsRevoked: true });
  });
}

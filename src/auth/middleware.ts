/**
 * Request authentication and role gating.
 *
 * Two credential carriers, one session model:
 *   - browsers send the httpOnly `ch_session` cookie
 *   - scripts (chctl, CI) send `Authorization: Bearer <token>`
 * Both resolve through the same table, so revoking works for either.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { SESSION_COOKIE, resolveSession, type SessionUser } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

/** Higher number = more privilege. Unknown roles get nothing. */
const RANK: Record<string, number> = { readonly: 1, agent: 2, supervisor: 3, admin: 4 };

export type Role = 'readonly' | 'agent' | 'supervisor' | 'admin';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function tokenFrom(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[SESSION_COOKIE];
}

/** Populates req.user when a valid session is present. Never rejects. */
export async function loadUser(req: FastifyRequest): Promise<void> {
  req.user = (await resolveSession(tokenFrom(req))) ?? undefined;
}

/**
 * Gate a route at `min` role or above. 401 when unauthenticated (the client
 * should send you to /login), 403 when authenticated but under-privileged —
 * the distinction matters, because retrying login won't fix a 403.
 */
export function requireRole(min: Role) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) await loadUser(req);
    if (!req.user) {
      return reply.code(401).send({ error: 'unauthenticated' });
    }
    if ((RANK[req.user.role] ?? 0) < (RANK[min] ?? Infinity)) {
      return reply.code(403).send({ error: 'forbidden', need: min, have: req.user.role });
    }
  };
}

/** Read-only users may GET but not mutate. */
export function requireWrite() {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) await loadUser(req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
    if (req.method !== 'GET' && req.user.role === 'readonly') {
      return reply.code(403).send({ error: 'forbidden', reason: 'readonly' });
    }
  };
}

/**
 * Login throttling, in memory.
 *
 * Deliberately not in the database: this is per-process rate limiting, and the
 * moment there is more than one process this belongs in Redis alongside the
 * event bus (see domain/events.ts, which has the same note).
 */
const attempts = new Map<string, { n: number; until: number }>();
const MAX_ATTEMPTS = 8;
const LOCKOUT_MS = 10 * 60 * 1000;

export function throttleKey(email: string, ip: string): string {
  return `${email.toLowerCase()}|${ip}`;
}

export function isLockedOut(key: string): number {
  const rec = attempts.get(key);
  if (!rec) return 0;
  if (rec.until > Date.now()) return Math.ceil((rec.until - Date.now()) / 1000);
  if (rec.until) attempts.delete(key);
  return 0;
}

export function recordFailure(key: string): void {
  const rec = attempts.get(key) ?? { n: 0, until: 0 };
  rec.n += 1;
  if (rec.n >= MAX_ATTEMPTS) rec.until = Date.now() + LOCKOUT_MS;
  attempts.set(key, rec);
}

export function clearFailures(key: string): void {
  attempts.delete(key);
}

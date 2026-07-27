import type { SessionUser } from './sessions.js';

/** Admins operate the whole installation; every other staff role is tenant-bound. */
export function canAccessOrg(user: Pick<SessionUser, 'orgId' | 'role'>, orgId: string): boolean {
  return user.role === 'admin' || user.orgId === orgId;
}

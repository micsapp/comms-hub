import type { SessionUser } from './sessions.js';

/** Admins operate the whole installation; every other staff role is tenant-bound. */
export function canAccessOrg(user: Pick<SessionUser, 'orgId' | 'role'>, orgId: string): boolean {
  return user.role === 'admin' || user.orgId === orgId;
}

export type CredentialActor<TVisitor, TStaff> =
  | { kind: 'visitor'; visitor: TVisitor }
  | { kind: 'staff'; user: TStaff };

/**
 * An explicit visitor token wins over an ambient staff cookie.
 *
 * Admins commonly test the public widget while signed into the same origin. If
 * the cookie won, their visitor message would be stored as an agent reply and
 * echoed back by realtime instead of starting an AI turn.
 */
export function selectCredentialActor<TVisitor, TStaff>(
  visitor: TVisitor | null | undefined,
  user: TStaff | null | undefined,
): CredentialActor<TVisitor, TStaff> | null {
  if (visitor) return { kind: 'visitor', visitor };
  if (user) return { kind: 'staff', user };
  return null;
}

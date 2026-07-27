/**
 * Bootstrap / rescue: create or update a staff user directly against the DB.
 *
 * Exists because every admin route now requires an admin session, and a fresh
 * install has no user with a password — you cannot log in to create the account
 * that lets you log in. This runs with filesystem access to the database
 * instead, which is the correct trust boundary for a bootstrap tool.
 *
 * Also the way back in when the last admin password is lost.
 *
 *   npm run auth:admin -- --email you@example.com --name "You" --password 'secret...'
 *   npm run auth:admin -- --email you@example.com --password 'new one'   # reset
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db, schema } from './client.js';
import { hashPassword } from '../auth/passwords.js';
import { config } from '../config.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i];
  if (k?.startsWith('--')) args.set(k.slice(2), process.argv[i + 1] ?? '');
}

const email = args.get('email')?.toLowerCase().trim();
const password = args.get('password');
const name = args.get('name');
const role = args.get('role') ?? 'admin';
const orgId = args.get('org') ?? 'org_micstec';

if (!email || !password) {
  console.error('usage: npm run auth:admin -- --email <email> --password <password> [--name <name>] [--role admin] [--org <orgId>]');
  process.exit(2);
}

const org = await db.select().from(schema.orgs).where(eq(schema.orgs.id, orgId)).limit(1);
if (!org.length) {
  console.error(`org "${orgId}" does not exist — run npm run db:seed first, or pass --org`);
  process.exit(2);
}

const hash = await hashPassword(password);
const now = Date.now();

const existing = await db
  .select()
  .from(schema.users)
  .where(and(eq(schema.users.orgId, orgId), eq(schema.users.email, email)))
  .limit(1);

if (existing.length) {
  const user = existing[0]!;
  await db
    .update(schema.users)
    .set({
      passwordHash: hash,
      passwordSetAt: now,
      // Log out everywhere: a password reset must not leave old sessions alive.
      sessionsValidFrom: now,
      isActive: 1,
      ...(args.has('role') ? { role } : {}),
      ...(name ? { name } : {}),
    })
    .where(eq(schema.users.id, user.id));
  await db.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
  console.log(`updated ${email} (${args.has('role') ? role : user.role}) — id ${user.id}`);
} else {
  const id = randomUUID();
  await db.insert(schema.users).values({
    id,
    orgId,
    email,
    name: name ?? email.split('@')[0]!,
    role,
    isOnline: 0,
    isActive: 1,
    passwordHash: hash,
    passwordSetAt: now,
    sessionsValidFrom: 0,
    lastLoginAt: null,
    createdAt: now,
  });
  console.log(`created ${email} (${role}) — id ${id}`);
}

console.log(`sign in at http://localhost:${config.port}/login`);
process.exit(0);

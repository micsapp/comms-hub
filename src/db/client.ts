import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../config.js';
import * as schema from './schema.js';

mkdirSync(dirname(config.dbPath), { recursive: true });

/**
 * libsql rather than better-sqlite3: it ships prebuilt binaries, and this box has
 * gcc 9, which cannot compile better-sqlite3's C++20 sources. Same SQLite file
 * format either way, so the portability rules in ARCHITECTURE.md §4.1 still hold
 * and swapping drivers later is a one-file change.
 *
 * Consequence: the client is async. All repository functions return promises.
 */
export const client = createClient({ url: `file:${config.dbPath}` });

await client.execute('PRAGMA journal_mode = WAL');
await client.execute('PRAGMA foreign_keys = ON');
await client.execute('PRAGMA busy_timeout = 5000');

export const db = drizzle(client, { schema });
export { schema };

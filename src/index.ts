import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { config } from './config.js';
import { adminRoutes } from './routes/admin.js';
import { apiRoutes } from './routes/api.js';
import { authRoutes } from './routes/auth.js';
import { loadUser } from './auth/middleware.js';
import { purgeExpired } from './auth/sessions.js';
import { purgeExpiredVisitorTokens } from './auth/visitor.js';
import { attachRealtime } from './realtime/gateway.js';
import './db/client.js';

const here = dirname(fileURLToPath(import.meta.url));

const app = Fastify({ logger: { transport: undefined, level: 'info' } });

/**
 * Credentials are cookies, so the browser attaches them to cross-origin requests
 * only when the origin is explicitly allowed — `origin: true` reflects the
 * caller's origin, which with credentials enabled would let any site call the
 * API as the logged-in user. Same-origin needs no CORS at all; widget embedding
 * on other domains uses the visitor routes, which take no cookie.
 */
await app.register(cors, { origin: false });
await app.register(multipart, {
  // Knowledge remains one file, while issue reports may include several pieces
  // of evidence. Individual issue routes apply their tighter 10 MiB limit.
  limits: {
    files: config.issueUploads.maxFiles,
    fields: 2,
    parts: config.issueUploads.maxFiles + 2,
    fileSize: config.knowledge.maxFileBytes,
  },
});

// Staff pages are protected before the static handler can serve them. The HTML
// itself is not secret, but serving a login-less workspace shell invites
// confusion, and the redirect is what makes the login flow feel like a flow.
const PROTECTED_PAGES = new Set(['/agent.html', '/agent.js', '/admin.html', '/admin.js', '/admin']);

app.addHook('onRequest', async (req, reply) => {
  const path = req.url.split('?')[0] ?? '';
  if (!PROTECTED_PAGES.has(path)) return;

  await loadUser(req);
  if (req.user) return;

  // Assets get a bare 401; documents get sent to the login page with a
  // ?next= so the user lands where they were going.
  if (path.endsWith('.js')) return reply.code(401).send({ error: 'unauthenticated' });
  return reply.redirect(`/login?next=${encodeURIComponent(path)}`, 302);
});

await app.register(fastifyStatic, { root: join(here, '..', 'public'), prefix: '/' });
await app.register(authRoutes);
await app.register(apiRoutes);
await app.register(adminRoutes);

// Guided walkthrough of the whole slice — widget and agent side by side.
app.get('/example', (_req, reply) => reply.sendFile('example.html'));
app.get('/admin', (_req, reply) => reply.sendFile('admin.html'));
app.get('/login', (_req, reply) => reply.sendFile('login.html'));

await app.listen({ port: config.port, host: config.host });
attachRealtime(app.server);

// Expired rows would otherwise accumulate forever; hourly is plenty.
const purgeTimer = setInterval(() => {
  purgeExpired().catch((err) => app.log.warn({ err }, 'session purge failed'));
  purgeExpiredVisitorTokens().catch((err) => app.log.warn({ err }, 'visitor token purge failed'));
}, 60 * 60 * 1000);
purgeTimer.unref();

app.log.info(
  `comms-hub up — widget http://localhost:${config.port}/widget.html · agent http://localhost:${config.port}/agent.html`,
);

import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { subscribeAll } from '../domain/events.js';
import { parseCookies } from '../auth/middleware.js';
import { SESSION_COOKIE, resolveSession } from '../auth/sessions.js';
import { resolveVisitorToken } from '../auth/visitor.js';

/**
 * Does this contact own this conversation?
 *
 * One indexed read. Called on `join`, which is the only place a socket can
 * widen what it receives.
 */
async function contactOwns(conversationId: string, contactId: string): Promise<boolean> {
  const [conv] = await db
    .select({ contactId: schema.conversations.contactId })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, conversationId))
    .limit(1);

  return conv?.contactId === contactId;
}

/**
 * Two namespaces, as in ARCHITECTURE.md §5.
 *   /widget — one visitor, scoped to a single conversation
 *   /agent  — an agent, subscribed to org-wide activity
 *
 * Both are fed by the same domain event stream, so an agent in copilot mode sees
 * exactly the token stream the end user sees.
 *
 * Both namespaces are authenticated at the handshake, and `join` is checked
 * again against the credential. That second check is the important one: without
 * it a socket could subscribe to any room and receive messages the REST routes
 * would have refused, which made realtime a way around the whole gate.
 */
export function attachRealtime(httpServer: HttpServer): Server {
  const io = new Server(httpServer, { cors: { origin: '*' } });

  const widget = io.of('/widget');

  // The widget passes its contact token in the handshake: io('/widget', { auth: { token } }).
  widget.use(async (socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    const visitor = await resolveVisitorToken(typeof token === 'string' ? token : undefined);
    if (!visitor) return next(new Error('unauthorized'));

    socket.data.contactId = visitor.contactId;
    next();
  });

  widget.on('connection', (socket) => {
    socket.on('join', async ({ conversationId }: { conversationId: string }) => {
      if (typeof conversationId !== 'string') return;
      if (!(await contactOwns(conversationId, socket.data.contactId))) return;
      socket.join(`conv:${conversationId}`);
    });

    socket.on('typing', async ({ conversationId }: { conversationId: string }) => {
      if (typeof conversationId !== 'string') return;
      if (!(await contactOwns(conversationId, socket.data.contactId))) return;
      agent.to(`conv:${conversationId}`).emit('typing', { conversationId, who: 'contact' });
    });
  });

  const agent = io.of('/agent');

  // Staff arrive from a browser that already holds the session cookie.
  agent.use(async (socket, next) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const bearer = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    const token = cookies[SESSION_COOKIE] ?? (typeof bearer === 'string' ? bearer : undefined);

    const user = await resolveSession(token);
    if (!user || user.role === 'readonly') return next(new Error('unauthorized'));

    socket.data.user = user;
    next();
  });

  agent.on('connection', (socket) => {
    socket.on('join', async ({ orgId, conversationId }: { orgId?: string; conversationId?: string }) => {
      const user = socket.data.user as { orgId: string; role: string };
      const crossOrg = user.role === 'admin';

      // Same org rule the REST routes apply, for the same reason: the org queue
      // carries every conversation in it.
      if (orgId && (crossOrg || orgId === user.orgId)) socket.join(`org:${orgId}`);

      if (conversationId) {
        const [conv] = await db
          .select({ orgId: schema.conversations.orgId })
          .from(schema.conversations)
          .where(eq(schema.conversations.id, conversationId))
          .limit(1);
        if (conv && (crossOrg || conv.orgId === user.orgId)) socket.join(`conv:${conversationId}`);
      }
    });

    socket.on('leave', ({ conversationId }: { conversationId: string }) => {
      if (conversationId) socket.leave(`conv:${conversationId}`);
    });
  });

  subscribeAll((event) => {
    widget.to(`conv:${event.conversationId}`).emit('event', event);

    if (event.type === 'message.delta') {
      // Deltas are per-conversation only — never fanned out to the org queue.
      agent.to(`conv:${event.conversationId}`).emit('event', event);
      return;
    }

    // Queue-level updates go to the whole org AND to whoever has the thread
    // open. Chained in ONE emit on purpose: an agent viewing a conversation is
    // in both rooms, and two separate .to().emit() calls would deliver the
    // event to them twice, which the UI renders as a duplicate message.
    agent.to(`conv:${event.conversationId}`).to(`org:${event.orgId}`).emit('event', event);
  });

  return io;
}

import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { subscribeAll } from '../domain/events.js';

/**
 * Two namespaces, as in ARCHITECTURE.md §5.
 *   /widget — one visitor, scoped to a single conversation
 *   /agent  — an agent, subscribed to org-wide activity
 *
 * Both are fed by the same domain event stream, so an agent in copilot mode sees
 * exactly the token stream the end user sees.
 *
 * Auth is intentionally absent in this slice: visitor JWTs and agent sessions are
 * the first thing to add before this is exposed beyond localhost.
 */
export function attachRealtime(httpServer: HttpServer): Server {
  const io = new Server(httpServer, { cors: { origin: '*' } });

  const widget = io.of('/widget');
  widget.on('connection', (socket) => {
    socket.on('join', ({ conversationId }: { conversationId: string }) => {
      if (typeof conversationId === 'string') socket.join(`conv:${conversationId}`);
    });
    socket.on('typing', ({ conversationId }: { conversationId: string }) => {
      agent.to(`conv:${conversationId}`).emit('typing', { conversationId, who: 'contact' });
    });
  });

  const agent = io.of('/agent');
  agent.on('connection', (socket) => {
    socket.on('join', ({ orgId, conversationId }: { orgId?: string; conversationId?: string }) => {
      if (orgId) socket.join(`org:${orgId}`);
      if (conversationId) socket.join(`conv:${conversationId}`);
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

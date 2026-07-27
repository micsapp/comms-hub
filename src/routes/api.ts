import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole, requireWrite } from '../auth/middleware.js';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { runAssistantTurn } from '../ai/orchestrator.js';
import { listProviders } from '../ai/registry.js';
import {
  appendMessage,
  assign,
  createConversation,
  getConversation,
  listConversations,
  listConversationsForContact,
  listEventsSince,
  listMessages,
  setState,
} from '../domain/conversations.js';

const StateEnum = z.enum(['open', 'ai_active', 'agent_active', 'snoozed', 'resolved']);

export async function apiRoutes(app: FastifyInstance) {
  /** Staff gate, applied per route so no agent route can silently be public. */
  const staff = { preHandler: [requireRole('agent'), requireWrite()] };

  // --- widget / end-user -------------------------------------------------

  app.post('/api/conversations', async (req, reply) => {
    const body = z
      .object({
        orgId: z.string(),
        inboxId: z.string(),
        contactId: z.string().optional(),
        subject: z.string().optional(),
        message: z.string().optional(),
      })
      .parse(req.body);

    const conv = await createConversation(body);

    if (body.message) {
      await appendMessage({
        conversationId: conv.id,
        authorType: 'contact',
        authorId: conv.contactId,
        body: body.message,
      });
      // Fire-and-forget: the reply arrives over the websocket, not this response.
      void runAssistantTurn(conv.id);
    }

    return reply.code(201).send(conv);
  });

  app.get('/api/conversations/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const conv = await getConversation(id);
    if (!conv) return reply.code(404).send({ error: 'not_found' });
    return { ...conv, messages: await listMessages(id) };
  });

  /** Resume: every conversation this contact has had. */
  app.get('/api/contacts/:id/conversations', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return listConversationsForContact(id);
  });

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({
        body: z.string().min(1),
        authorType: z.enum(['contact', 'agent', 'system']).default('contact'),
        authorId: z.string().optional(),
        isPrivate: z.boolean().optional(),
      })
      .parse(req.body);

    const conv = await getConversation(id);
    if (!conv) return reply.code(404).send({ error: 'not_found' });

    const message = await appendMessage({ conversationId: id, ...body });

    // The AI answers only while it owns the conversation. Once a human takes
    // over (agent_active), it stays quiet — that's the whole handoff contract.
    const aiShouldReply =
      body.authorType === 'contact' &&
      !body.isPrivate &&
      (conv.state === 'open' || conv.state === 'ai_active');

    if (aiShouldReply) void runAssistantTurn(id);

    return reply.code(201).send(message);
  });

  /** Reconnect replay — everything after the client's last seen seq. */
  app.get('/api/conversations/:id/events', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { after } = z.object({ after: z.coerce.number().default(0) }).parse(req.query);
    return listEventsSince(id, after);
  });

  // --- agent / backoffice ------------------------------------------------
  //
  // Everything below needs a staff session. The visitor routes above stay open
  // by design — that is the anonymous widget path. Per-visitor scoping (so a
  // conversation id alone is not enough to read a thread) is still outstanding.

  app.get('/api/agent/conversations', staff, async (req) => {
    const q = z
      .object({ orgId: z.string(), state: StateEnum.optional(), limit: z.coerce.number().optional() })
      .parse(req.query);

    const convs = await listConversations(q.orgId, q);
    return Promise.all(convs.map(async (c) => {
      const msgs = await listMessages(c.id, true);
      return {
        ...c,
        messageCount: msgs.length,
        lastMessage: msgs.at(-1)?.body?.slice(0, 120) ?? null,
      };
    }));
  });

  /** Human takeover — the button that has to always work. */
  app.post('/api/agent/conversations/:id/assign', staff, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { userId } = z.object({ userId: z.string().nullable() }).parse(req.body);
    if (!(await getConversation(id))) return reply.code(404).send({ error: 'not_found' });
    return assign(id, userId);
  });

  app.post('/api/agent/conversations/:id/state', staff, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { state } = z.object({ state: StateEnum }).parse(req.body);
    if (!(await getConversation(id))) return reply.code(404).send({ error: 'not_found' });
    return setState(id, state);
  });

  app.get('/api/agent/users', staff, async (req) => {
    const { orgId } = z.object({ orgId: z.string() }).parse(req.query);
    return db.select().from(schema.users).where(eq(schema.users.orgId, orgId));
  });

  app.get('/api/inboxes', async (req) => {
    const { orgId } = z.object({ orgId: z.string() }).parse(req.query);
    return db.select().from(schema.inboxes).where(eq(schema.inboxes.orgId, orgId));
  });

  // --- ops ---------------------------------------------------------------

  app.get('/api/health', async () => {
    const providers = await Promise.all(
      listProviders().map(async (p) => ({ id: p.id, healthy: await p.healthy() })),
    );
    return { ok: true, providers };
  });
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { canAccessOrg, selectCredentialActor, type CredentialActor } from '../auth/authorization.js';
import { loadUser, requireRole, requireWrite } from '../auth/middleware.js';
import { consume } from '../auth/ratelimit.js';
import {
  VISITOR_HEADER,
  issueVisitorToken,
  resolveVisitorToken,
  type Visitor,
} from '../auth/visitor.js';
import type { SessionUser } from '../auth/sessions.js';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { runAssistantTurn } from '../ai/orchestrator.js';
import { runCopilot } from '../ai/copilot.js';
import { listProviders } from '../ai/registry.js';
import { configuredSources } from '../ai/content/sources.js';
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

const StateEnum = z.enum(['open', 'ai_active', 'agent_active', 'awaiting_agent', 'snoozed', 'resolved']);

/**
 * Who is making a request on a conversation.
 *
 * Two credential kinds meet on these routes: staff hold a session, visitors
 * hold a contact token. Both are legitimate on the shared routes (the agent
 * workspace reads and posts through the same endpoints the widget uses), so
 * they resolve into one type rather than duplicating every route.
 */
type Actor = CredentialActor<Visitor, SessionUser>;

/** Per-IP bounds on the anonymous surface. Staff sessions are exempt. */
const LIMITS = {
  /** New conversations per hour. A real visitor opens one, maybe two. */
  create: { limit: 10, windowMs: 60 * 60 * 1000 },
  /** Messages per hour. Well above a real conversation, well below a script. */
  message: { limit: 120, windowMs: 60 * 60 * 1000 },
};

export async function apiRoutes(app: FastifyInstance) {
  /** Staff gate, applied per route so no agent route can silently be public. */
  const staff = { preHandler: [requireRole('agent'), requireWrite()] };

  const visitorTokenFrom = (req: FastifyRequest): string | undefined => {
    const raw = req.headers[VISITOR_HEADER];
    return typeof raw === 'string' && raw !== '' ? raw : undefined;
  };

  const actorFor = async (req: FastifyRequest): Promise<Actor | null> => {
    const visitor = await resolveVisitorToken(visitorTokenFrom(req));
    if (visitor) return selectCredentialActor<Visitor, SessionUser>(visitor, null);

    await loadUser(req);
    return selectCredentialActor<Visitor, SessionUser>(null, req.user);
  };

  /** Hide other tenants' identifiers instead of confirming that they exist. */
  const staffCanAccessOrg = (req: FastifyRequest, reply: FastifyReply, orgId: string): boolean => {
    if (req.user && canAccessOrg(req.user, orgId)) return true;
    reply.code(404).send({ error: 'not_found' });
    return false;
  };

  /**
   * Resolves a conversation the actor is allowed to touch, or sends the refusal.
   *
   * Not-found and not-yours answer identically. Distinguishing them would turn
   * the route into an oracle for which conversation ids exist, which is most of
   * what was wrong with holding a UUID being sufficient in the first place.
   *
   * Staff are scoped to their own org — an agent in one org has no business
   * reading another's threads, which is the same unscoped-request problem seen
   * from the other side. Admins are exempt because `/api/admin` already grants
   * them everything across orgs; blocking them here would only be theatre.
   */
  const conversationFor = async (req: FastifyRequest, reply: FastifyReply, id: string) => {
    const actor = await actorFor(req);
    if (!actor) {
      reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }

    const conv = await getConversation(id);
    if (!conv) {
      reply.code(404).send({ error: 'not_found' });
      return null;
    }

    const allowed = actor.kind === 'visitor'
      ? conv.contactId === actor.visitor.contactId
      : canAccessOrg(actor.user, conv.orgId);

    if (!allowed) {
      reply.code(404).send({ error: 'not_found' });
      return null;
    }

    return { actor, conv };
  };

  // --- widget / end-user -------------------------------------------------

  app.post('/api/conversations', async (req, reply) => {
    const body = z
      .object({
        orgId: z.string(),
        inboxId: z.string(),
        subject: z.string().optional(),
        message: z.string().optional(),
      })
      .parse(req.body);

    // `contactId` used to be accepted from the client, which meant anyone could
    // claim any visitor's identity. It now comes from the token or not at all.
    const existing = await resolveVisitorToken(visitorTokenFrom(req));

    await loadUser(req);
    // A widget request may carry an ambient staff cookie from an admin testing
    // the public page. Its explicit visitor token defines the actor.
    if (req.user && !existing && !staffCanAccessOrg(req, reply, body.orgId)) return reply;
    if (!req.user || existing) {
      const gate = consume('conversations', req.ip, LIMITS.create.limit, LIMITS.create.windowMs);
      if (!gate.ok) {
        return reply.code(429).send({ error: 'rate_limited', retryAfterSeconds: gate.retryAfterSeconds });
      }
    }

    // The inbox has to belong to the org being claimed, or a visitor could file
    // into another tenant's queue by naming its inbox.
    const [inbox] = await db
      .select()
      .from(schema.inboxes)
      .where(and(eq(schema.inboxes.id, body.inboxId), eq(schema.inboxes.orgId, body.orgId)));
    if (!inbox) return reply.code(400).send({ error: 'unknown_inbox' });

    // A token from a different org identifies a different visitor here; it gets
    // a fresh contact rather than leaking one contact across tenants.
    const reuse = existing && existing.orgId === body.orgId ? existing.contactId : undefined;

    const conv = await createConversation({ ...body, contactId: reuse });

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

    // Issued once per contact. A client that already holds a valid token keeps
    // using it rather than accumulating one per conversation.
    const visitorToken = reuse ? undefined : (await issueVisitorToken(conv.contactId)).token;

    return reply.code(201).send({ ...conv, ...(visitorToken ? { visitorToken } : {}) });
  });

  app.get('/api/conversations/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const found = await conversationFor(req, reply, id);
    if (!found) return reply;

    // Internal notes are staff-only; the widget must never receive them.
    const includePrivate = found.actor.kind === 'staff';
    return { ...found.conv, messages: await listMessages(id, includePrivate) };
  });

  /** Resume: every conversation this contact has had. */
  app.get('/api/contacts/:id/conversations', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);

    const actor = await actorFor(req);
    if (!actor) return reply.code(401).send({ error: 'unauthenticated' });
    if (actor.kind === 'visitor' && actor.visitor.contactId !== id) {
      return reply.code(404).send({ error: 'not_found' });
    }
    if (actor.kind === 'staff') {
      const [contact] = await db
        .select({ orgId: schema.contacts.orgId })
        .from(schema.contacts)
        .where(eq(schema.contacts.id, id))
        .limit(1);
      if (!contact || !canAccessOrg(actor.user, contact.orgId)) {
        return reply.code(404).send({ error: 'not_found' });
      }
    }

    return listConversationsForContact(id);
  });

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({
        body: z.string().min(1).max(4000),
        authorType: z.enum(['contact', 'agent', 'system']).default('contact'),
        authorId: z.string().optional(),
        isPrivate: z.boolean().optional(),
      })
      .parse(req.body);

    const found = await conversationFor(req, reply, id);
    if (!found) return reply;
    const { actor, conv } = found;

    if (actor.kind === 'visitor') {
      const gate = consume('messages', req.ip, LIMITS.message.limit, LIMITS.message.windowMs);
      if (!gate.ok) {
        return reply.code(429).send({ error: 'rate_limited', retryAfterSeconds: gate.retryAfterSeconds });
      }
    }

    // Authorship is assigned from the credential, never from the request body.
    // A visitor could previously post as `agent` — a forged staff reply in a
    // thread the visitor is reading, which is about as bad as it sounds.
    const authored = actor.kind === 'staff'
      ? { authorType: 'agent' as const, authorId: actor.user.id, isPrivate: body.isPrivate }
      : { authorType: 'contact' as const, authorId: actor.visitor.contactId, isPrivate: false };

    const message = await appendMessage({ conversationId: id, body: body.body, ...authored });

    // A human replying takes the conversation, without needing to press a
    // button first. In the transcript that motivated this, an agent typed
    // "hi", the visitor answered "ok", and the AI cheerfully replied over the
    // top of them — because sending a message did not change the state.
    if (actor.kind === 'staff' && !authored.isPrivate && conv.state !== 'agent_active') {
      await setState(id, 'agent_active');
    }

    // The AI answers only while it owns the conversation. Once a human takes
    // over — or once we have promised one — it stays quiet. That is the whole
    // handoff contract, and `awaiting_agent` is deliberately absent here.
    const aiShouldReply =
      authored.authorType === 'contact' &&
      !authored.isPrivate &&
      (conv.state === 'open' || conv.state === 'ai_active');

    if (aiShouldReply) void runAssistantTurn(id);

    return reply.code(201).send(message);
  });

  /** Reconnect replay — everything after the client's last seen seq. */
  app.get('/api/conversations/:id/events', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { after } = z.object({ after: z.coerce.number().default(0) }).parse(req.query);

    const found = await conversationFor(req, reply, id);
    if (!found) return reply;

    return listEventsSince(id, after);
  });

  // --- agent / backoffice ------------------------------------------------
  //
  // Everything below needs a staff session. The visitor routes above stay open
  // by design — that is the anonymous widget path. Per-visitor scoping (so a
  // conversation id alone is not enough to read a thread) is still outstanding.

  app.get('/api/agent/conversations', staff, async (req, reply) => {
    const q = z
      .object({ orgId: z.string(), state: StateEnum.optional(), limit: z.coerce.number().optional() })
      .parse(req.query);
    if (!staffCanAccessOrg(req, reply, q.orgId)) return reply;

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
    const found = await conversationFor(req, reply, id);
    if (!found) return reply;
    if (userId) {
      const [assignee] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
      // Admin accounts are installation-wide, so they may take a queue outside
      // their home org. Every other assignee must belong to the conversation's org.
      if (!assignee || !canAccessOrg(assignee, found.conv.orgId) || assignee.role === 'readonly' || !assignee.isActive) {
        return reply.code(400).send({ error: 'invalid_assignee' });
      }
    }
    return assign(id, userId);
  });

  app.post('/api/agent/conversations/:id/state', staff, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { state } = z.object({ state: StateEnum }).parse(req.body);
    if (!(await conversationFor(req, reply, id))) return reply;
    return setState(id, state);
  });

  /**
   * Agent copilot. Answers the agent, never the visitor.
   *
   * Deliberately not a message-producing endpoint: the result is returned to
   * the caller and nothing is appended to the conversation. If an agent wants
   * the draft sent, they edit it and post it themselves through the normal
   * message route, which keeps authorship honest — every message in a thread
   * was written or approved by whoever it is attributed to.
   */
  app.post('/api/agent/conversations/:id/copilot', staff, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { question } = z.object({ question: z.string().max(1000).default('') }).parse(req.body ?? {});

    if (!(await conversationFor(req, reply, id))) return reply;

    try {
      return await runCopilot(id, question);
    } catch (err) {
      req.log.warn({ err }, 'copilot failed');
      return reply.code(502).send({ error: 'copilot_failed' });
    }
  });

  app.get('/api/agent/users', staff, async (req, reply) => {
    const { orgId } = z.object({ orgId: z.string() }).parse(req.query);
    if (!staffCanAccessOrg(req, reply, orgId)) return reply;
    // Assignment pickers need identity and availability only. A bare select()
    // would expose password hashes and session-revocation metadata to agents.
    return db
      .select({
        id: schema.users.id,
        orgId: schema.users.orgId,
        name: schema.users.name,
        role: schema.users.role,
        isOnline: schema.users.isOnline,
        isActive: schema.users.isActive,
      })
      .from(schema.users)
      .where(eq(schema.users.orgId, orgId));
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
    // Reported separately from `ok`: an assistant with no grounding still
    // serves, it just serves badly, and that distinction is the thing worth
    // seeing at a glance. One entry per site the running assistants use.
    const content = await Promise.all(
      (await configuredSources()).map(async (s) => ({ site: s.label, ...(await s.health()) })),
    );
    return { ok: true, providers, content };
  });
}

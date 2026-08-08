/**
 * Admin/backoffice CRUD. Everything the agent API deliberately doesn't expose:
 * orgs, staff users, inboxes, assistants, and destructive conversation ops.
 *
 * Every route requires an authenticated **admin** session (see auth/middleware).
 * Readonly admins are blocked from mutating by requireWrite.
 *
 * Deletes refuse to orphan rows: anything still referenced returns 409 with the
 * referencing counts, so the caller can decide rather than discovering a broken
 * foreign key later. `conversations` is the one exception — it cascades, because
 * a conversation's messages/events/turns have no meaning without it.
 */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { hashPassword } from '../auth/passwords.js';
import { requireRole, requireWrite } from '../auth/middleware.js';
import { revokeAllForUser } from '../auth/sessions.js';
import { getProvider, listProviders } from '../ai/registry.js';
import { assistantLanguageFromParams, languageForConversation, languageInstruction } from '../ai/language.js';
import { linkFooter, retrieve, retrievalSourceFor, shouldUseRecent } from '../ai/retrieval.js';
import { retrieveKnowledge } from '../ai/knowledge/service.js';
import type { ChatMessage } from '../ai/provider.js';
import {
  deleteKnowledgeDocument,
  DuplicateKnowledgeDocumentError,
  ingestKnowledgeDocument,
  listKnowledgeDocuments,
  setKnowledgeDocumentAssistants,
} from '../ai/knowledge/service.js';
import { KnowledgeDocumentError } from '../ai/knowledge/text.js';
import { config } from '../config.js';

const Role = z.enum(['admin', 'supervisor', 'agent', 'readonly']);

/** JSON columns are TEXT — validate before storing so the UI can't wedge a row. */
const jsonText = z.string().refine((s) => {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}, 'must be valid JSON');

const idParam = z.object({ id: z.string().min(1) });
const orgQuery = z.object({ orgId: z.string().min(1) });

/** Admin may see whether a provider secret exists, never the secret itself. */
function safeAssistant(row: typeof schema.assistants.$inferSelect) {
  const { apiKey, ...assistant } = row;
  return { ...assistant, hasApiKey: !!apiKey };
}

export async function adminRoutes(app: FastifyInstance) {
  // One gate for the whole router — no route can forget to opt in.
  app.addHook('preHandler', requireRole('admin'));
  app.addHook('preHandler', requireWrite());

  // --- AI providers ------------------------------------------------------

  app.get('/api/admin/providers', async () => listProviders().map((provider) => ({
    id: provider.id,
    label: provider.id === 'openai' || provider.id === 'deepseek'
      ? provider.id === 'openai' ? 'OpenAI' : 'DeepSeek'
      : `${provider.id} — ${config.ai.ollamaEndpoints[provider.id as keyof typeof config.ai.ollamaEndpoints] ?? 'Ollama'}`,
  })));

  app.get('/api/admin/providers/:id/models', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    let provider;
    try {
      provider = getProvider(id);
    } catch {
      return reply.code(404).send({ error: 'unknown_provider' });
    }

    try {
      return { provider: id, models: await provider.listModels() };
    } catch (err) {
      req.log.warn({ err, provider: id }, 'could not list provider models');
      return reply.code(502).send({ error: 'provider_unavailable', provider: id });
    }
  });

  /**
   * Admin-only assistant smoke test. It exercises the configured provider,
   * prompt, language mode, site/document retrieval, and assigned knowledge
   * without creating a customer conversation or writing a transcript.
   */
  app.post('/api/admin/assistants/:id/test', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({
      messages: z.array(z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(4000),
      })).min(1).max(50),
      language: z.enum(['en', 'zh']).optional(),
    }).parse(req.body);

    const [assistant] = await db
      .select()
      .from(schema.assistants)
      .where(eq(schema.assistants.id, id))
      .limit(1);
    if (!assistant) return reply.code(404).send({ error: 'not_found' });

    const params = JSON.parse(assistant.params || '{}') as {
      temperature?: number;
      maxTokens?: number;
      think?: boolean;
      retrieval?: unknown;
      actions?: unknown;
      language?: unknown;
    };
    const { retrieval, actions: _actions, language: _language, ...generation } = params;
    const lastUser = [...body.messages].reverse().find((message) => message.role === 'user');
    const lastAssistant = [...body.messages].reverse().find((message) => message.role === 'assistant');
    const carryId = lastAssistant ? /\/node\/(\d+)/.exec(lastAssistant.content)?.[1] : undefined;
    const source = retrievalSourceFor(retrieval);
    const [grounding, knowledge] = await Promise.all([
      source && lastUser
        ? retrieve(source, lastUser.content, carryId, shouldUseRecent(lastUser.content, lastAssistant?.content))
        : Promise.resolve(null),
      lastUser ? retrieveKnowledge(assistant.id, lastUser.content).catch(() => null) : Promise.resolve(null),
    ]);
    const language = languageForConversation(assistantLanguageFromParams(assistant.params), body.language);
    const systemPrompt = [assistant.systemPrompt, grounding?.block, knowledge?.block, languageInstruction(language)]
      .filter(Boolean).join('\n\n');
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...body.messages,
    ];

    let text = '';
    let error: string | null = null;
    try {
      const provider = getProvider(assistant.provider);
      for await (const chunk of provider.chat({
        messages,
        model: assistant.model,
        apiKey: assistant.apiKey ?? undefined,
        ...generation,
      })) {
        if (chunk.type === 'delta') text += chunk.text;
        else if (chunk.type === 'error') error = chunk.message;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (error || !text.trim()) {
      req.log.warn({ err: error, assistantId: id }, 'assistant test failed');
      return reply.code(502).send({ error: 'assistant_test_failed', message: error ?? 'empty_response' });
    }
    const answer = text.trim();
    return { text: answer + (grounding ? linkFooter(grounding.source, grounding.results, answer) : ''), language };
  });

  // --- assistant knowledge ---------------------------------------------

  app.get('/api/admin/knowledge', async (req) => {
    const q = z.object({
      orgId: z.string().min(1),
      assistantId: z.string().min(1).optional(),
    }).parse(req.query);
    return listKnowledgeDocuments(q.orgId, q.assistantId);
  });

  app.post('/api/admin/knowledge', async (req, reply) => {
    const q = z.object({
      orgId: z.string().min(1),
      assistantId: z.string().min(1).optional(),
      title: z.string().trim().max(240).optional(),
    }).parse(req.query);

    if (q.assistantId) {
      const [assistant] = await db
        .select({ id: schema.assistants.id })
        .from(schema.assistants)
        .where(and(eq(schema.assistants.id, q.assistantId), eq(schema.assistants.orgId, q.orgId)))
        .limit(1);
      if (!assistant) return reply.code(400).send({ error: 'unknown_assistant' });
    }

    try {
      const upload = await req.file();
      if (!upload) return reply.code(400).send({ error: 'file_required' });
      const data = await upload.toBuffer();
      if (data.length === 0) return reply.code(400).send({ error: 'empty_file' });
      const document = await ingestKnowledgeDocument({
        orgId: q.orgId,
        assistantId: q.assistantId,
        title: q.title,
        filename: upload.filename,
        mediaType: upload.mimetype,
        data,
      });
      return reply.code(201).send(document);
    } catch (error: any) {
      if (error?.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: 'file_too_large' });
      }
      if (error instanceof DuplicateKnowledgeDocumentError) {
        return reply.code(409).send({ error: 'duplicate_document', message: error.message });
      }
      if (error instanceof KnowledgeDocumentError) {
        const status = error.code === 'document_too_large' ? 413 : 400;
        return reply.code(status).send({ error: error.code, message: error.message });
      }
      req.log.warn({ err: error, assistantId: q.assistantId }, 'knowledge document ingestion failed');
      return reply.code(502).send({
        error: 'knowledge_ingestion_failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.patch('/api/admin/knowledge/:id/assistants', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { assistantIds } = z.object({
      assistantIds: z.array(z.string().min(1)).max(100),
    }).parse(req.body);
    const uniqueIds = [...new Set(assistantIds)];

    const [document] = await db
      .select({ orgId: schema.knowledgeDocuments.orgId })
      .from(schema.knowledgeDocuments)
      .where(eq(schema.knowledgeDocuments.id, id))
      .limit(1);
    if (!document) return reply.code(404).send({ error: 'not_found' });

    if (uniqueIds.length > 0) {
      const orgAssistants = await db
        .select({ id: schema.assistants.id })
        .from(schema.assistants)
        .where(eq(schema.assistants.orgId, document.orgId));
      const allowed = new Set(orgAssistants.map((assistant) => assistant.id));
      if (uniqueIds.some((assistantId) => !allowed.has(assistantId))) {
        return reply.code(400).send({ error: 'unknown_assistant' });
      }
    }

    return { documentId: id, assistantIds: await setKnowledgeDocumentAssistants(id, uniqueIds) };
  });

  app.delete('/api/admin/knowledge/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    if (!(await deleteKnowledgeDocument(id))) return reply.code(404).send({ error: 'not_found' });
    return { deleted: id };
  });

  // --- overview ----------------------------------------------------------

  app.get('/api/admin/stats', async (req) => {
    const { orgId } = orgQuery.parse(req.query);

    const one = async (table: any, where?: any) => {
      const rows = await db.select({ n: count() }).from(table).where(where);
      return rows[0]?.n ?? 0;
    };

    const [users, inboxes, assistants, contacts, convs, documents] = await Promise.all([
      one(schema.users, eq(schema.users.orgId, orgId)),
      one(schema.inboxes, eq(schema.inboxes.orgId, orgId)),
      one(schema.assistants, eq(schema.assistants.orgId, orgId)),
      one(schema.contacts, eq(schema.contacts.orgId, orgId)),
      one(schema.conversations, eq(schema.conversations.orgId, orgId)),
      one(schema.knowledgeDocuments, eq(schema.knowledgeDocuments.orgId, orgId)),
    ]);

    const byState = await db
      .select({ state: schema.conversations.state, n: count() })
      .from(schema.conversations)
      .where(eq(schema.conversations.orgId, orgId))
      .groupBy(schema.conversations.state);

    // Cheap health signal: escalations are the thing an operator actually
    // watches, so surface them next to the raw counts.
    const turns = await db
      .select({
        n: count(),
        escalated: sql<number>`sum(${schema.aiTurns.escalated})`,
        avgLatency: sql<number>`avg(${schema.aiTurns.latencyMs})`,
      })
      .from(schema.aiTurns);

    return {
      orgId,
      counts: { users, inboxes, assistants, contacts, conversations: convs, documents },
      conversationsByState: Object.fromEntries(byState.map((r) => [r.state, r.n])),
      ai: {
        turns: turns[0]?.n ?? 0,
        escalated: Number(turns[0]?.escalated ?? 0),
        avgLatencyMs: Math.round(Number(turns[0]?.avgLatency ?? 0)),
      },
    };
  });

  // --- orgs --------------------------------------------------------------

  app.get('/api/admin/orgs', async () => db.select().from(schema.orgs));

  app.post('/api/admin/orgs', async (req, reply) => {
    const body = z
      .object({ id: z.string().optional(), name: z.string().min(1), settings: jsonText.optional() })
      .parse(req.body);
    const row = {
      id: body.id ?? randomUUID(),
      name: body.name,
      settings: body.settings ?? '{}',
      createdAt: Date.now(),
    };
    await db.insert(schema.orgs).values(row);
    return reply.code(201).send(row);
  });

  app.patch('/api/admin/orgs/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ name: z.string().min(1).optional(), settings: jsonText.optional() }).parse(req.body);
    if (!Object.keys(body).length) return reply.code(400).send({ error: 'no_fields' });
    const [row] = await db.update(schema.orgs).set(body).where(eq(schema.orgs.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return row;
  });

  app.delete('/api/admin/orgs/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const blockers = await refCounts([
      ['users', schema.users, eq(schema.users.orgId, id)],
      ['inboxes', schema.inboxes, eq(schema.inboxes.orgId, id)],
      ['assistants', schema.assistants, eq(schema.assistants.orgId, id)],
      ['contacts', schema.contacts, eq(schema.contacts.orgId, id)],
      ['conversations', schema.conversations, eq(schema.conversations.orgId, id)],
      ['knowledgeDocuments', schema.knowledgeDocuments, eq(schema.knowledgeDocuments.orgId, id)],
    ]);
    if (blockers) return reply.code(409).send({ error: 'in_use', references: blockers });
    const [row] = await db.delete(schema.orgs).where(eq(schema.orgs.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { deleted: row.id };
  });

  // --- users (staff) -----------------------------------------------------

  /**
   * Explicit column list, not select(): a bare select() would ship
   * `password_hash` to the browser the moment the column was added.
   * `hasPassword` is the safe projection the UI actually needs.
   */
  app.get('/api/admin/users', async (req) => {
    const { orgId } = orgQuery.parse(req.query);
    const rows = await db
      .select({
        id: schema.users.id,
        orgId: schema.users.orgId,
        email: schema.users.email,
        name: schema.users.name,
        role: schema.users.role,
        isOnline: schema.users.isOnline,
        isActive: schema.users.isActive,
        lastLoginAt: schema.users.lastLoginAt,
        passwordSetAt: schema.users.passwordSetAt,
        passwordHash: schema.users.passwordHash,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(eq(schema.users.orgId, orgId));
    return rows.map(({ passwordHash, ...u }) => ({ ...u, hasPassword: !!passwordHash }));
  });

  app.post('/api/admin/users', async (req, reply) => {
    const body = z
      .object({
        orgId: z.string().min(1),
        email: z.string().email(),
        name: z.string().min(1),
        role: Role.default('agent'),
        isOnline: z.boolean().default(false),
        isActive: z.boolean().default(true),
        password: z.string().optional(),
      })
      .parse(req.body);

    if (!(await exists(schema.orgs, eq(schema.orgs.id, body.orgId)))) {
      return reply.code(400).send({ error: 'unknown_org' });
    }
    // (orgId, email) is uniquely indexed — answer clearly instead of leaking a
    // constraint violation.
    const dupe = await exists(
      schema.users,
      and(eq(schema.users.orgId, body.orgId), eq(schema.users.email, body.email)),
    );
    if (dupe) return reply.code(409).send({ error: 'email_taken' });

    let passwordHash: string | null = null;
    if (body.password) {
      try {
        passwordHash = await hashPassword(body.password);
      } catch (e: any) {
        return reply.code(400).send({ error: 'weak_password', message: e.message });
      }
    }

    const row = {
      id: randomUUID(),
      orgId: body.orgId,
      email: body.email.toLowerCase().trim(),
      name: body.name,
      role: body.role,
      isOnline: body.isOnline ? 1 : 0,
      isActive: body.isActive ? 1 : 0,
      passwordHash,
      passwordSetAt: passwordHash ? Date.now() : null,
      sessionsValidFrom: 0,
      lastLoginAt: null,
      createdAt: Date.now(),
    };
    await db.insert(schema.users).values(row);
    const { passwordHash: _omit, ...safe } = row;
    return reply.code(201).send({ ...safe, hasPassword: !!passwordHash });
  });

  app.patch('/api/admin/users/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        email: z.string().email().optional(),
        name: z.string().min(1).optional(),
        role: Role.optional(),
        isOnline: z.boolean().optional(),
        isActive: z.boolean().optional(),
      })
      .parse(req.body);
    if (!Object.keys(body).length) return reply.code(400).send({ error: 'no_fields' });

    const patch: Record<string, unknown> = { ...body };
    if (body.isOnline !== undefined) patch.isOnline = body.isOnline ? 1 : 0;
    if (body.isActive !== undefined) patch.isActive = body.isActive ? 1 : 0;
    if (body.email) patch.email = body.email.toLowerCase().trim();

    const [row] = await db.update(schema.users).set(patch).where(eq(schema.users.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });

    // A deactivated user must lose access now, not at session expiry.
    if (body.isActive === false) await revokeAllForUser(id);

    const { passwordHash, ...safe } = row;
    return { ...safe, hasPassword: !!passwordHash };
  });

  /** Admin sets or resets someone's password. No current password needed. */
  app.post('/api/admin/users/:id/password', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { password } = z.object({ password: z.string().min(1) }).parse(req.body);

    if (!(await exists(schema.users, eq(schema.users.id, id)))) {
      return reply.code(404).send({ error: 'not_found' });
    }

    let hash: string;
    try {
      hash = await hashPassword(password);
    } catch (e: any) {
      return reply.code(400).send({ error: 'weak_password', message: e.message });
    }

    const now = Date.now();
    await db
      .update(schema.users)
      // Bumping the watermark logs the user out everywhere, which is the point
      // of an admin reset: it's used when an account may be compromised.
      .set({ passwordHash: hash, passwordSetAt: now, sessionsValidFrom: now })
      .where(eq(schema.users.id, id));
    const revoked = await revokeAllForUser(id);

    return { ok: true, sessionsRevoked: revoked };
  });

  /** Kick a user out of every device without changing their password. */
  app.post('/api/admin/users/:id/revoke-sessions', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    if (!(await exists(schema.users, eq(schema.users.id, id)))) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return { ok: true, sessionsRevoked: await revokeAllForUser(id) };
  });

  app.delete('/api/admin/users/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { reassign } = z.object({ reassign: z.enum(['unassign']).optional() }).parse(req.query);

    const assigned = await countRows(schema.conversations, eq(schema.conversations.assigneeId, id));
    if (assigned > 0) {
      // Deleting an agent mid-shift would strand their conversations with a
      // dangling assignee. Force the caller to say what happens to them.
      if (reassign !== 'unassign') {
        return reply.code(409).send({ error: 'in_use', references: { conversations: assigned } });
      }
      await db
        .update(schema.conversations)
        .set({ assigneeId: null })
        .where(eq(schema.conversations.assigneeId, id));
    }

    const [row] = await db.delete(schema.users).where(eq(schema.users.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { deleted: row.id, unassignedConversations: assigned };
  });

  // --- inboxes -----------------------------------------------------------

  app.get('/api/admin/inboxes', async (req) => {
    const { orgId } = orgQuery.parse(req.query);
    return db.select().from(schema.inboxes).where(eq(schema.inboxes.orgId, orgId));
  });

  app.post('/api/admin/inboxes', async (req, reply) => {
    const body = z
      .object({
        id: z.string().optional(),
        orgId: z.string().min(1),
        name: z.string().min(1),
        assistantId: z.string().nullable().optional(),
      })
      .parse(req.body);

    if (!(await exists(schema.orgs, eq(schema.orgs.id, body.orgId)))) {
      return reply.code(400).send({ error: 'unknown_org' });
    }
    if (body.assistantId && !(await exists(
      schema.assistants,
      and(eq(schema.assistants.id, body.assistantId), eq(schema.assistants.orgId, body.orgId)),
    ))) {
      return reply.code(400).send({ error: 'unknown_assistant' });
    }

    const row = {
      id: body.id ?? randomUUID(),
      orgId: body.orgId,
      name: body.name,
      assistantId: body.assistantId ?? null,
      createdAt: Date.now(),
    };
    await db.insert(schema.inboxes).values(row);
    return reply.code(201).send(row);
  });

  app.patch('/api/admin/inboxes/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ name: z.string().min(1).optional(), assistantId: z.string().nullable().optional() })
      .parse(req.body);
    if (!Object.keys(body).length) return reply.code(400).send({ error: 'no_fields' });
    const [inbox] = await db.select().from(schema.inboxes).where(eq(schema.inboxes.id, id)).limit(1);
    if (!inbox) return reply.code(404).send({ error: 'not_found' });
    if (body.assistantId && !(await exists(
      schema.assistants,
      and(eq(schema.assistants.id, body.assistantId), eq(schema.assistants.orgId, inbox.orgId)),
    ))) {
      return reply.code(400).send({ error: 'unknown_assistant' });
    }
    const [row] = await db.update(schema.inboxes).set(body).where(eq(schema.inboxes.id, id)).returning();
    return row;
  });

  app.delete('/api/admin/inboxes/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const convs = await countRows(schema.conversations, eq(schema.conversations.inboxId, id));
    if (convs > 0) return reply.code(409).send({ error: 'in_use', references: { conversations: convs } });
    const [row] = await db.delete(schema.inboxes).where(eq(schema.inboxes.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { deleted: row.id };
  });

  // --- assistants --------------------------------------------------------

  app.get('/api/admin/assistants', async (req) => {
    const { orgId } = orgQuery.parse(req.query);
    const rows = await db.select().from(schema.assistants).where(eq(schema.assistants.orgId, orgId));
    return rows.map(safeAssistant);
  });

  app.post('/api/admin/assistants', async (req, reply) => {
    const body = z
      .object({
        id: z.string().optional(),
        orgId: z.string().min(1),
        name: z.string().min(1),
        provider: z.string().min(1).default('ollama'),
        model: z.string().min(1),
        systemPrompt: z.string().default(''),
        params: jsonText.default('{}'),
        apiKey: z.string().trim().min(1).optional(),
        enabled: z.boolean().default(true),
      })
      .parse(req.body);

    try {
      getProvider(body.provider);
    } catch {
      return reply.code(400).send({ error: 'unknown_provider' });
    }

    if (!(await exists(schema.orgs, eq(schema.orgs.id, body.orgId)))) {
      return reply.code(400).send({ error: 'unknown_org' });
    }

    const row = {
      id: body.id ?? randomUUID(),
      orgId: body.orgId,
      name: body.name,
      provider: body.provider,
      model: body.model,
      systemPrompt: body.systemPrompt,
      params: body.params,
      apiKey: body.apiKey ?? null,
      enabled: body.enabled ? 1 : 0,
      createdAt: Date.now(),
    };
    await db.insert(schema.assistants).values(row);
    return reply.code(201).send(safeAssistant(row));
  });

  app.patch('/api/admin/assistants/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        name: z.string().min(1).optional(),
        provider: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        systemPrompt: z.string().optional(),
        params: jsonText.optional(),
        apiKey: z.string().trim().min(1).optional(),
        clearApiKey: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
      .parse(req.body);
    if (body.provider) {
      try {
        getProvider(body.provider);
      } catch {
        return reply.code(400).send({ error: 'unknown_provider' });
      }
    }
    if (!Object.keys(body).length) return reply.code(400).send({ error: 'no_fields' });

    const { apiKey, clearApiKey, ...assistantFields } = body;
    const patch: Record<string, unknown> = { ...assistantFields };
    if (apiKey !== undefined) patch.apiKey = apiKey;
    else if (clearApiKey) patch.apiKey = null;
    if (body.enabled !== undefined) patch.enabled = body.enabled ? 1 : 0;
    if (!Object.keys(patch).length) return reply.code(400).send({ error: 'no_fields' });

    const [row] = await db.update(schema.assistants).set(patch).where(eq(schema.assistants.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return safeAssistant(row);
  });

  app.delete('/api/admin/assistants/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const inboxes = await countRows(schema.inboxes, eq(schema.inboxes.assistantId, id));
    if (inboxes > 0) return reply.code(409).send({ error: 'in_use', references: { inboxes } });
    const documents = await countRows(
      schema.knowledgeDocumentAssistants,
      eq(schema.knowledgeDocumentAssistants.assistantId, id),
    );
    if (documents > 0) return reply.code(409).send({ error: 'in_use', references: { knowledgeDocuments: documents } });
    const [row] = await db.delete(schema.assistants).where(eq(schema.assistants.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { deleted: row.id };
  });

  // --- conversations (destructive ops the agent API won't do) ------------

  app.get('/api/admin/conversations', async (req) => {
    const q = z
      .object({ orgId: z.string().min(1), limit: z.coerce.number().min(1).max(500).default(50) })
      .parse(req.query);
    return db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.orgId, q.orgId))
      .orderBy(desc(schema.conversations.lastActivityAt))
      .limit(q.limit);
  });

  /** Hard delete. Cascades, because the children are meaningless on their own. */
  app.delete('/api/admin/conversations/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    if (!(await exists(schema.conversations, eq(schema.conversations.id, id)))) {
      return reply.code(404).send({ error: 'not_found' });
    }
    // ai_turns references messages, so it has to go before them.
    const turns = await db.delete(schema.aiTurns).where(eq(schema.aiTurns.conversationId, id)).returning();
    const events = await db
      .delete(schema.conversationEvents)
      .where(eq(schema.conversationEvents.conversationId, id))
      .returning();
    await db.delete(schema.conversationTags).where(eq(schema.conversationTags.conversationId, id));
    const msgs = await db.delete(schema.messages).where(eq(schema.messages.conversationId, id)).returning();
    await db.delete(schema.conversations).where(eq(schema.conversations.id, id));

    return { deleted: id, messages: msgs.length, events: events.length, aiTurns: turns.length };
  });

  // --- helpers -----------------------------------------------------------

  async function countRows(table: any, where: any): Promise<number> {
    const rows = await db.select({ n: count() }).from(table).where(where);
    return rows[0]?.n ?? 0;
  }

  async function exists(table: any, where: any): Promise<boolean> {
    return (await countRows(table, where)) > 0;
  }

  /** Returns null when nothing references the row, else the non-zero counts. */
  async function refCounts(
    checks: Array<[string, any, any]>,
  ): Promise<Record<string, number> | null> {
    const out: Record<string, number> = {};
    for (const [label, table, where] of checks) {
      const n = await countRows(table, where);
      if (n > 0) out[label] = n;
    }
    return Object.keys(out).length ? out : null;
  }
}

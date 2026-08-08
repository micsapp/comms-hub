/**
 * Schema — SQLite dialect.
 *
 * Follows the portability rules in docs/ARCHITECTURE.md §4.1. In short:
 *   ids = TEXT uuid, timestamps = INTEGER epoch ms, booleans = INTEGER 0/1,
 *   json = TEXT, no arrays (use junction tables), no DB-level enums.
 *
 * Keep it that way — the Postgres port is a near-mechanical translation only as
 * long as nothing here reaches for a SQLite- or PG-specific feature.
 */
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const id = () => text('id').primaryKey();
const now = () => integer('created_at').notNull().default(sql`(unixepoch() * 1000)`);

export const orgs = sqliteTable('orgs', {
  id: id(),
  name: text('name').notNull(),
  settings: text('settings').notNull().default('{}'), // json
  createdAt: now(),
});

/** Agents, supervisors, admins. Not end users — those are `contacts`. */
export const users = sqliteTable(
  'users',
  {
    id: id(),
    orgId: text('org_id').notNull().references(() => orgs.id),
    email: text('email').notNull(),
    name: text('name').notNull(),
    role: text('role').notNull().default('agent'), // admin | supervisor | agent | readonly
    isOnline: integer('is_online').notNull().default(0),
    /**
     * scrypt, self-describing: `scrypt$N$r$p$salt$hash` (all base64url).
     * Null means "cannot log in yet" — a user record can exist before anyone
     * gives it a password. Never leaves the server: no route selects it.
     */
    passwordHash: text('password_hash'),
    passwordSetAt: integer('password_set_at'),
    /** Sessions issued before this are rejected. Set on password change. */
    sessionsValidFrom: integer('sessions_valid_from').notNull().default(0),
    lastLoginAt: integer('last_login_at'),
    /** Deactivate instead of deleting, so message attribution survives. */
    isActive: integer('is_active').notNull().default(1),
    createdAt: now(),
  },
  (t) => [uniqueIndex('users_org_email_idx').on(t.orgId, t.email)],
);

/**
 * Opaque server-side sessions. The cookie carries a random token; only its
 * SHA-256 is stored, so a database leak does not hand over live sessions.
 *
 * Deliberately not JWT: revoking a session must be a DELETE, not a wait.
 */
export const sessions = sqliteTable(
  'sessions',
  {
    id: id(),
    userId: text('user_id').notNull().references(() => users.id),
    tokenHash: text('token_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull().default(sql`(unixepoch() * 1000)`),
    userAgent: text('user_agent'),
    ip: text('ip'),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex('sessions_token_idx').on(t.tokenHash),
    index('sessions_user_idx').on(t.userId),
  ],
);

/** An end user. Starts anonymous; may be identified later without losing history. */
export const contacts = sqliteTable(
  'contacts',
  {
    id: id(),
    orgId: text('org_id').notNull().references(() => orgs.id),
    externalId: text('external_id'),
    name: text('name'),
    email: text('email'),
    phone: text('phone'),
    attributes: text('attributes').notNull().default('{}'), // json
    createdAt: now(),
  },
  (t) => [index('contacts_org_idx').on(t.orgId)],
);

/**
 * A visitor's credential.
 *
 * Deliberately bound to the *contact*, not to a conversation: the widget's
 * "resume an earlier conversation" feature needs one credential to cover every
 * thread a visitor has had, and scoping per conversation would hand out a
 * growing pile of tokens for no gain.
 *
 * Same shape and same rules as `sessions` — the client holds a random token,
 * the database holds only its SHA-256, so a dump yields nothing usable. Long
 * TTL because a support visitor legitimately returns weeks later, and the
 * credential is a convenience for them rather than a key to anything privileged.
 */
export const contactTokens = sqliteTable(
  'contact_tokens',
  {
    id: id(),
    contactId: text('contact_id').notNull().references(() => contacts.id),
    tokenHash: text('token_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull().default(sql`(unixepoch() * 1000)`),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex('contact_tokens_hash_idx').on(t.tokenHash),
    index('contact_tokens_contact_idx').on(t.contactId),
  ],
);

export const inboxes = sqliteTable(
  'inboxes',
  {
    id: id(),
    orgId: text('org_id').notNull().references(() => orgs.id),
    name: text('name').notNull(),
    assistantId: text('assistant_id'),
    createdAt: now(),
  },
  (t) => [index('inboxes_org_idx').on(t.orgId)],
);

/** A configured AI persona: provider + model + prompt. */
export const assistants = sqliteTable('assistants', {
  id: id(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  name: text('name').notNull(),
  provider: text('provider').notNull().default('ollama'),
  model: text('model').notNull(),
  systemPrompt: text('system_prompt').notNull().default(''),
  params: text('params').notNull().default('{}'), // json: temperature, maxTokens...
  /** Provider secret; never returned by admin list/read routes. */
  apiKey: text('api_key'),
  enabled: integer('enabled').notNull().default(1),
  createdAt: now(),
});

/** An admin-uploaded source owned by an organization. Assignments are separate. */
export const knowledgeDocuments = sqliteTable(
  'knowledge_documents',
  {
    id: id(),
    orgId: text('org_id').notNull().references(() => orgs.id),
    title: text('title').notNull(),
    filename: text('filename').notNull(),
    mediaType: text('media_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    charCount: integer('char_count').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    embeddingModel: text('embedding_model').notNull(),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex('knowledge_docs_org_hash_idx').on(t.orgId, t.sha256),
    index('knowledge_docs_org_idx').on(t.orgId),
  ],
);

/** A document can be staged unassigned or shared by any number of assistants. */
export const knowledgeDocumentAssistants = sqliteTable(
  'knowledge_document_assistants',
  {
    documentId: text('document_id').notNull().references(() => knowledgeDocuments.id),
    assistantId: text('assistant_id').notNull().references(() => assistants.id),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex('knowledge_doc_assistants_idx').on(t.documentId, t.assistantId),
    index('knowledge_assistant_docs_idx').on(t.assistantId),
  ],
);

/** Portable v1 vector store: JSON vectors and brute-force cosine search. */
export const knowledgeChunks = sqliteTable(
  'knowledge_chunks',
  {
    id: id(),
    documentId: text('document_id').notNull().references(() => knowledgeDocuments.id),
    ord: integer('ord').notNull(),
    text: text('text').notNull(),
    embedding: text('embedding').notNull(), // JSON number[]
    embeddingModel: text('embedding_model').notNull(),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex('knowledge_chunks_doc_ord_idx').on(t.documentId, t.ord),
    index('knowledge_chunks_model_idx').on(t.embeddingModel),
  ],
);

/**
 * State: open | ai_active | agent_active | snoozed | resolved
 * (validated in zod, not by a DB constraint — see §4.1)
 */
export const conversations = sqliteTable(
  'conversations',
  {
    id: id(),
    orgId: text('org_id').notNull().references(() => orgs.id),
    inboxId: text('inbox_id').notNull().references(() => inboxes.id),
    contactId: text('contact_id').notNull().references(() => contacts.id),
    channel: text('channel').notNull().default('web'), // web | voice | email | api
    /** Visitor-selected language for this conversation: en | zh. */
    language: text('language'),
    state: text('state').notNull().default('open'),
    assigneeId: text('assignee_id').references(() => users.id),
    subject: text('subject'),
    priority: integer('priority').notNull().default(0),
    lastActivityAt: integer('last_activity_at').notNull().default(sql`(unixepoch() * 1000)`),
    firstResponseAt: integer('first_response_at'),
    resolvedAt: integer('resolved_at'),
    createdAt: now(),
  },
  (t) => [
    index('conv_org_state_activity_idx').on(t.orgId, t.state, t.lastActivityAt),
    index('conv_contact_idx').on(t.contactId),
  ],
);

/** Append-only. Edits/deletes are new rows referencing the original. */
export const messages = sqliteTable(
  'messages',
  {
    id: id(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    authorType: text('author_type').notNull(), // contact | ai | agent | system
    authorId: text('author_id'),
    body: text('body').notNull(),
    contentParts: text('content_parts'), // json — attachments, citations, tool calls
    isPrivate: integer('is_private').notNull().default(0), // internal note
    createdAt: now(),
  },
  (t) => [index('messages_conv_created_idx').on(t.conversationId, t.createdAt)],
);

/** Domain event log. Drives realtime replay, webhooks, and the audit trail. */
export const conversationEvents = sqliteTable(
  'conversation_events',
  {
    id: id(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    seq: integer('seq').notNull(), // monotonic per conversation; clients replay from last seen
    type: text('type').notNull(),
    actorType: text('actor_type'),
    actorId: text('actor_id'),
    payload: text('payload').notNull().default('{}'), // json
    createdAt: now(),
  },
  (t) => [uniqueIndex('conv_events_conv_seq_idx').on(t.conversationId, t.seq)],
);

/** One AI turn. Powers cost/latency dashboards and lets you replay any answer. */
export const aiTurns = sqliteTable(
  'ai_turns',
  {
    id: id(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    messageId: text('message_id').references(() => messages.id),
    assistantId: text('assistant_id').references(() => assistants.id),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    costUsd: integer('cost_usd'), // micro-USD to stay integer & portable
    latencyMs: integer('latency_ms'),
    toolCalls: text('tool_calls'), // json
    escalated: integer('escalated').notNull().default(0),
    reason: text('reason'),
    error: text('error'),
    createdAt: now(),
  },
  (t) => [index('ai_turns_conv_idx').on(t.conversationId)],
);

/** Junction table instead of a PG text[] — see §4.1. */
export const conversationTags = sqliteTable(
  'conversation_tags',
  {
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    tag: text('tag').notNull(),
  },
  (t) => [uniqueIndex('conv_tags_idx').on(t.conversationId, t.tag)],
);

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, max } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { publish } from './events.js';

const { conversations, conversationEvents, contacts, messages } = schema;

export type AuthorType = 'contact' | 'ai' | 'agent' | 'system';
/**
 * `awaiting_agent` exists because `open` did two jobs and one of them was wrong:
 * it meant both "new, nobody has looked at this" and "escalated, waiting for a
 * human" — and the AI answers in `open`. So a visitor was told "connecting you
 * with a member of our team" and then kept talking to the bot.
 */
export type ConversationState =
  | 'open'
  | 'ai_active'
  | 'agent_active'
  | 'awaiting_agent'
  | 'snoozed'
  | 'resolved';

type DomainEventType =
  | 'message.created'
  | 'conversation.created'
  | 'conversation.state_changed'
  | 'conversation.assigned';

/**
 * Per-conversation monotonic sequence. Clients hold `last_event_id` and replay
 * from it on reconnect, which is how we get correctness without a durable broker.
 *
 * Read-then-write, so it relies on SQLite's single writer. On Postgres this
 * becomes a sequence or an `ON CONFLICT` retry.
 */
async function nextSeq(conversationId: string): Promise<number> {
  const [row] = await db
    .select({ v: max(conversationEvents.seq) })
    .from(conversationEvents)
    .where(eq(conversationEvents.conversationId, conversationId));
  return (row?.v ?? 0) + 1;
}

async function recordEvent(args: {
  conversationId: string;
  orgId: string;
  type: DomainEventType;
  actorType?: string;
  actorId?: string;
  payload?: Record<string, unknown>;
}): Promise<number> {
  const seq = await nextSeq(args.conversationId);
  const at = Date.now();

  await db.insert(conversationEvents).values({
    id: randomUUID(),
    conversationId: args.conversationId,
    seq,
    type: args.type,
    actorType: args.actorType ?? null,
    actorId: args.actorId ?? null,
    payload: JSON.stringify(args.payload ?? {}),
    createdAt: at,
  });

  publish({
    conversationId: args.conversationId,
    orgId: args.orgId,
    seq,
    type: args.type,
    payload: args.payload ?? {},
    at,
  });
  return seq;
}

export async function createConversation(args: {
  orgId: string;
  inboxId: string;
  contactId?: string;
  channel?: string;
  language?: 'en' | 'zh';
  subject?: string;
}) {
  let contactId = args.contactId;

  // Anonymous start is the default path — a visitor gets a contact row immediately
  // so the conversation has a stable owner, and can be identified later (M1 merge).
  if (!contactId) {
    contactId = randomUUID();
    await db.insert(contacts).values({ id: contactId, orgId: args.orgId, createdAt: Date.now() });
  }

  const id = randomUUID();
  const at = Date.now();
  await db.insert(conversations).values({
    id,
    orgId: args.orgId,
    inboxId: args.inboxId,
    contactId,
    channel: args.channel ?? 'web',
    language: args.language ?? null,
    state: 'open',
    subject: args.subject ?? null,
    lastActivityAt: at,
    createdAt: at,
  });

  await recordEvent({
    conversationId: id,
    orgId: args.orgId,
    type: 'conversation.created',
    payload: { inboxId: args.inboxId, contactId },
  });

  return (await getConversation(id))!;
}

/** Persist a visitor's language choice without adding a visible transcript message. */
export async function setLanguage(conversationId: string, language: 'en' | 'zh') {
  await db
    .update(conversations)
    .set({ language })
    .where(eq(conversations.id, conversationId));
}

export async function getConversation(id: string) {
  const [row] = await db.select().from(conversations).where(eq(conversations.id, id));
  return row;
}

export async function listConversations(
  orgId: string,
  opts: { state?: string; limit?: number } = {},
) {
  const where = opts.state
    ? and(eq(conversations.orgId, orgId), eq(conversations.state, opts.state))
    : eq(conversations.orgId, orgId);

  return db
    .select()
    .from(conversations)
    .where(where)
    .orderBy(desc(conversations.lastActivityAt))
    .limit(opts.limit ?? 50);
}

export async function listConversationsForContact(contactId: string) {
  return db
    .select()
    .from(conversations)
    .where(eq(conversations.contactId, contactId))
    .orderBy(desc(conversations.lastActivityAt));
}

export async function listMessages(conversationId: string, includePrivate = false) {
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt));
  return includePrivate ? rows : rows.filter((m) => !m.isPrivate);
}

/** Events after `afterSeq` — the reconnect replay path. */
export async function listEventsSince(conversationId: string, afterSeq: number) {
  return db
    .select()
    .from(conversationEvents)
    .where(
      and(
        eq(conversationEvents.conversationId, conversationId),
        gt(conversationEvents.seq, afterSeq),
      ),
    )
    .orderBy(asc(conversationEvents.seq));
}

export async function appendMessage(args: {
  conversationId: string;
  authorType: AuthorType;
  authorId?: string;
  body: string;
  isPrivate?: boolean;
  contentParts?: unknown;
}) {
  const conv = await getConversation(args.conversationId);
  if (!conv) throw new Error(`no such conversation: ${args.conversationId}`);

  const id = randomUUID();
  const at = Date.now();
  await db.insert(messages).values({
    id,
    conversationId: args.conversationId,
    authorType: args.authorType,
    authorId: args.authorId ?? null,
    body: args.body,
    contentParts: args.contentParts ? JSON.stringify(args.contentParts) : null,
    isPrivate: args.isPrivate ? 1 : 0,
    createdAt: at,
  });

  // First response clock stops on the first non-contact, non-private reply.
  const isReply = args.authorType === 'agent' || args.authorType === 'ai';
  await db
    .update(conversations)
    .set({
      lastActivityAt: at,
      ...(isReply && !conv.firstResponseAt && !args.isPrivate ? { firstResponseAt: at } : {}),
    })
    .where(eq(conversations.id, args.conversationId));

  const [message] = await db.select().from(messages).where(eq(messages.id, id));

  await recordEvent({
    conversationId: args.conversationId,
    orgId: conv.orgId,
    type: 'message.created',
    actorType: args.authorType,
    actorId: args.authorId,
    payload: { message },
  });

  return message!;
}

export interface IssueAttachment {
  id: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  url: string;
}

/**
 * A structured visitor issue is a normal contact message plus a high-priority
 * handoff. Keeping it in the existing transcript means agents see the title,
 * details, and attachments without a second ticket queue to reconcile.
 */
export async function reportIssue(args: {
  conversationId: string;
  contactId: string;
  title: string;
  details: string;
  attachments: IssueAttachment[];
}) {
  const body = [`Issue report: ${args.title}`, args.details].filter(Boolean).join('\n\n');
  const message = await appendMessage({
    conversationId: args.conversationId,
    authorType: 'contact',
    authorId: args.contactId,
    body,
    contentParts: args.attachments.length ? { attachments: args.attachments } : undefined,
  });

  await db
    .update(conversations)
    .set({ subject: args.title, priority: 1 })
    .where(eq(conversations.id, args.conversationId));
  await setState(args.conversationId, 'awaiting_agent');
  return message;
}

export async function setState(
  conversationId: string,
  state: ConversationState,
  actorId?: string,
) {
  const conv = await getConversation(conversationId);
  if (!conv) throw new Error(`no such conversation: ${conversationId}`);
  if (conv.state === state) return conv;

  await db
    .update(conversations)
    .set({
      state,
      ...(state === 'resolved' ? { resolvedAt: Date.now() } : { resolvedAt: null }),
    })
    .where(eq(conversations.id, conversationId));

  await recordEvent({
    conversationId,
    orgId: conv.orgId,
    type: 'conversation.state_changed',
    actorId,
    payload: { from: conv.state, to: state },
  });

  return (await getConversation(conversationId))!;
}

/** Human takeover. The AI stops; the thread and its history stay exactly as-is. */
export async function assign(conversationId: string, userId: string | null) {
  const conv = await getConversation(conversationId);
  if (!conv) throw new Error(`no such conversation: ${conversationId}`);

  await db
    .update(conversations)
    .set({ assigneeId: userId, state: userId ? 'agent_active' : 'open' })
    .where(eq(conversations.id, conversationId));

  await recordEvent({
    conversationId,
    orgId: conv.orgId,
    type: 'conversation.assigned',
    actorId: userId ?? undefined,
    payload: { assigneeId: userId, state: userId ? 'agent_active' : 'open' },
  });

  return (await getConversation(conversationId))!;
}

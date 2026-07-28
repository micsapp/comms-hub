import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { config } from '../config.js';
import { appendMessage, getConversation, listMessages, setState } from '../domain/conversations.js';
import { publish } from '../domain/events.js';
import { getProvider } from './registry.js';
import { linkFooter, retrieve, retrievalSourceFor } from './retrieval.js';
import type { ChatMessage } from './provider.js';

const { assistants, inboxes, aiTurns } = schema;

/**
 * One AI turn, as an explicit sequence rather than an agent framework — so every
 * step is inspectable and every turn is replayable from the `ai_turns` row.
 *
 * M1 inserts retrieval, guardrails, and the tool loop between context-build and
 * the provider call. The shape below is deliberately the skeleton of that.
 */
export async function runAssistantTurn(conversationId: string): Promise<void> {
  const conv = await getConversation(conversationId);
  if (!conv) return;

  const assistant = await resolveAssistant(conv.inboxId, conv.orgId);
  if (!assistant) return; // inbox has no assistant — stays in the human queue

  const history = await listMessages(conversationId);

  // --- escalation triggers (M1: confidence, sentiment, turn count, tool failure)
  const lastUser = [...history].reverse().find((m) => m.authorType === 'contact');
  if (lastUser && wantsHuman(lastUser.body)) {
    await escalate(conv.id, conv.orgId, assistant.id, 'user_requested_human');
    return;
  }

  await setState(conversationId, 'ai_active');

  // `params` carries both generation settings and orchestration settings. Pull
  // them apart here rather than spreading the whole object into the provider
  // call, or `retrieval` ends up in the Ollama request body.
  const { retrieval, ...generation } = JSON.parse(assistant.params || '{}') as {
    temperature?: number;
    maxTokens?: number;
    think?: boolean;
    retrieval?: unknown;
  };

  // Retrieval is opt-in per assistant, so an assistant without a `retrieval`
  // key follows exactly the path it did before this existed. Which site it
  // reaches is that assistant's configuration, not this file's business.
  const source = retrievalSourceFor(retrieval);
  // The node id the previous answer pointed at, so "read it and tell me" has
  // something to be about.
  const lastAi = [...history].reverse().find((m) => m.authorType === 'ai');
  const carryId = lastAi ? /\/node\/(\d+)/.exec(lastAi.body)?.[1] : undefined;

  const grounding = source && lastUser
    ? await retrieve(source, lastUser.body, carryId)
    : null;

  // Appended to the system prompt rather than pushed as a late message: every
  // chat template renders the leading system turn, while a system message in
  // the middle of a conversation is template-dependent and silently dropped by
  // some of them.
  const systemPrompt = grounding
    ? `${assistant.systemPrompt}\n\n${grounding.block}`
    : assistant.systemPrompt;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-config.ai.historyLimit).map(toChatMessage),
  ];

  const provider = getProvider(assistant.provider);
  const streamId = randomUUID();
  const started = Date.now();
  let text = '';
  let usage = {};
  let error: string | null = null;

  // Stream deltas straight to subscribers. The persisted message lands at the end;
  // a client that reconnects mid-stream replays it from the event log instead.
  publish({
    conversationId,
    orgId: conv.orgId,
    seq: -1, // deltas are ephemeral — not part of the durable sequence
    type: 'message.delta',
    payload: { streamId, phase: 'start' },
    at: Date.now(),
  });

  try {
    for await (const chunk of provider.chat({
      messages,
      model: assistant.model,
      ...generation,
    })) {
      if (chunk.type === 'delta') {
        text += chunk.text;
        publish({
          conversationId,
          orgId: conv.orgId,
          seq: -1,
          type: 'message.delta',
          payload: { streamId, phase: 'delta', text: chunk.text },
          at: Date.now(),
        });
      } else if (chunk.type === 'done') {
        usage = chunk.usage ?? {};
      } else if (chunk.type === 'error') {
        error = chunk.message;
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  publish({
    conversationId,
    orgId: conv.orgId,
    seq: -1,
    type: 'message.delta',
    payload: { streamId, phase: 'end' },
    at: Date.now(),
  });

  // Provider failure must never strand the user — hand off to a human.
  if (error || !text.trim()) {
    await recordTurn({ conv, assistant, provider: provider.id, started, usage, error, escalated: true });
    await escalate(conv.id, conv.orgId, assistant.id, error ? 'provider_error' : 'empty_response');
    return;
  }

  // Guarantee something clickable when the turn was grounded.
  const body = text.trim() + (grounding ? linkFooter(grounding.source, grounding.results, text) : '');

  const message = await appendMessage({
    conversationId,
    authorType: 'ai',
    authorId: assistant.id,
    body,
  });

  await recordTurn({
    conv,
    assistant,
    provider: provider.id,
    started,
    usage,
    error: null,
    escalated: false,
    messageId: message.id,
  });
}

function toChatMessage(m: { authorType: string; body: string }): ChatMessage {
  // Agent and AI replies are both "assistant" from the model's point of view —
  // the user experienced them as one voice, so the model should see them that way.
  return {
    role: m.authorType === 'contact' ? 'user' : 'assistant',
    content: m.body,
  };
}

function wantsHuman(body: string): boolean {
  const t = body.toLowerCase();
  return config.escalationPhrases.some((p) => p.trim() && t.includes(p.trim().toLowerCase()));
}

async function escalate(
  conversationId: string,
  _orgId: string,
  _assistantId: string,
  reason: string,
): Promise<void> {
  await appendMessage({
    conversationId,
    authorType: 'system',
    body: "Connecting you with a member of our team — they'll have the full conversation.",
  });
  // Not 'open': the AI replies in 'open', which turned the handoff promise into
  // a lie the moment the visitor said anything else.
  await setState(conversationId, 'awaiting_agent');
  await db
    .update(schema.conversations)
    .set({ priority: 1 })
    .where(eq(schema.conversations.id, conversationId));
  void reason;
}

async function recordTurn(a: {
  conv: { id: string };
  assistant: { id: string; model: string };
  provider: string;
  started: number;
  usage: { promptTokens?: number; completionTokens?: number };
  error: string | null;
  escalated: boolean;
  messageId?: string;
}) {
  await db.insert(aiTurns).values({
      id: randomUUID(),
      conversationId: a.conv.id,
      messageId: a.messageId ?? null,
      assistantId: a.assistant.id,
      provider: a.provider,
      model: a.assistant.model,
      promptTokens: a.usage.promptTokens ?? null,
      completionTokens: a.usage.completionTokens ?? null,
      costUsd: 0,
      latencyMs: Date.now() - a.started,
      escalated: a.escalated ? 1 : 0,
      error: a.error,
      createdAt: Date.now(),
  });
}

export async function resolveAssistant(inboxId: string, orgId: string) {
  const [inbox] = await db.select().from(inboxes).where(eq(inboxes.id, inboxId));
  if (!inbox?.assistantId) return null;
  const [assistant] = await db
    .select()
    .from(assistants)
    .where(eq(assistants.id, inbox.assistantId));
  if (!assistant || !assistant.enabled || assistant.orgId !== orgId) return null;
  return assistant;
}

import { config } from '../config.js';
import { getConversation, listMessages } from '../domain/conversations.js';
import { getProvider } from './registry.js';
import { runTool, toolsFor } from './tools.js';
import { retrievalSourceFor } from './retrieval.js';
import { resolveAssistant } from './orchestrator.js';
import type { ContentSource } from './content/types.js';
import type { ChatMessage, ToolCall } from './provider.js';

/**
 * The agent copilot: an assistant for the human, not for the visitor.
 *
 * Nothing this returns reaches the conversation. It answers the agent, who
 * edits and sends — or ignores it. That is the whole reason tool calling is
 * acceptable here and not on the visitor path: a missed or wrong tool call
 * costs a human three seconds, rather than telling a visitor to run
 * `search_posts` themselves.
 *
 * Bounded on purpose. Two rounds of tools, a hard cap on calls, and the same
 * timeout the visitor path uses. A copilot that can loop is a copilot that can
 * pin the ollama box while an agent watches a spinner.
 */

const MAX_ROUNDS = 2;
const MAX_CALLS = 4;
/** Conversation turns shown when drafting a reply. Enough for context, not the novel. */
const HISTORY_LIMIT = 12;

/** Turns shown when the agent asked a question — background only. */
const QUESTION_HISTORY_LIMIT = 3;

export interface CopilotResult {
  answer: string;
  /** Every tool the model ran, so the agent can judge the answer's basis. */
  toolCalls: { name: string; arguments: Record<string, unknown>; ok: boolean }[];
  /** True when the model produced nothing usable. */
  empty: boolean;
}

const systemPromptFor = (siteLabel: string): string => [
  `You are a copilot for a human support agent handling a conversation for ${siteLabel}.`,
  'You are talking to the agent, not to the visitor.',
  'Use the search tools for anything about site content — never guess whether a post exists.',
  // Twice now this model has answered a lookup by telling a human to run the
  // search themselves — once to a visitor naming the tool, once to an agent.
  // It needs to be told not to, in as few words as possible.
  'You run the tools yourself. Never reply by telling the agent to search, and never mention tool names.',
  // Agents type in either language; the corpus is almost entirely Chinese, and
  // searching "photography" returned an unrelated post while 摄影 returns the
  // photography forum. Translate the search term, not the answer.
  "The site's content may not be in English. Pass keywords in the site's own language even when the agent writes English — for a Chinese site, search 摄影 rather than \"photography\".",
  'Only cite posts and links that appear in tool results, copied verbatim.',
  'Results marked (论坛版块) are forum sections — whole categories, better than a single post when the agent asks where something lives.',
  'If the tools find nothing relevant, say so plainly rather than offering the closest unrelated result.',
  'When drafting a reply for the visitor: write it in the visitor\'s language, keep it under four sentences, include the full URL for anything you point them to, and return only the reply text.',
  // The visitor cannot see the search results, so a draft that refers to them
  // reads as nonsense — the same leak the visitor-facing assistant had to be
  // told about.
  'A draft is read by the visitor, who cannot see the search results. Never mention searching, results, or where the information came from.',
  // The transcript is long and on one topic; without this the model answers
  // about the conversation instead of about the question it was asked.
  'Answer the agent\'s question itself, using the tool results, even when the conversation is about something else.',
  'Answer the agent in the language the agent used. Be terse — they are reading you mid-conversation.',
].join(' ');

/**
 * @param conversationId
 *   Conversation the agent is looking at; supplies the transcript.
 * @param question
 *   What the agent asked. Empty means "draft a reply to the latest message".
 */
export async function runCopilot(conversationId: string, question: string): Promise<CopilotResult> {
  const conv = await getConversation(conversationId);
  if (!conv) throw new Error('conversation not found');

  // The copilot reads whatever site its conversation's assistant is configured
  // for. Without an assistant, or without retrieval on it, there is nothing to
  // look things up in and the copilot is a plain drafting aid.
  const assistant = await resolveAssistant(conv.inboxId, conv.orgId);
  const source = assistant
    ? retrievalSourceFor((JSON.parse(assistant.params || '{}') as { retrieval?: unknown }).retrieval)
    : null;

  // Internal notes are included: they are what the agent already knows, and the
  // copilot is on the agent's side of that line.
  const history = await listMessages(conversationId, true);

  // A draft is *about* the conversation, so it gets the full window. A question
  // usually is not — "what's new on the site" has nothing to do with the thread
  // — and a long on-topic transcript reliably drowns it: asked what was new,
  // the model called recent_posts correctly and then answered about photography
  // because that was what the visitor had been discussing. Less background is
  // the fix that prompt wording would not buy.
  const isDraft = question.trim() === '';
  const transcript = history
    .slice(isDraft ? -HISTORY_LIMIT : -QUESTION_HISTORY_LIMIT)
    .map((m) => `${speaker(m.authorType, m.isPrivate)}: ${m.body}`)
    .join('\n');

  const ask = question.trim() || 'Draft a reply to the visitor\'s most recent message.';

  const provider = getProvider();
  const executed: CopilotResult['toolCalls'] = [];
  let answer = '';
  /** Payload of the last successful tool call, for the empty-answer fallback. */
  let lastResults: string | null = null;

  // The draft path gets one search up front; the question path does not.
  //
  // Asked to *write*, gemma4 skips the lookup — it asserted a 摄影 section
  // exists without checking, true as it happens, which is the dangerous version
  // of that failure. Framing a turn as a writing task is enough to stop an 8B
  // model searching, so the facts go in its hands before it starts.
  //
  // Asked a *question* it routes well — measured picking search_posts, and
  // recent_posts for "what's new", across three of three. Seeding those turned
  // out to be actively harmful: a blind search_posts on "what is new this week"
  // filled the context with irrelevant hits and displaced the recent_posts call
  // the model would have made on its own. So the seed is scoped to the case
  // that needs it.
  const grounding = source && question.trim() === ''
    ? await seedSearch(source, lastVisitorMessage(history), executed)
    : '';

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPromptFor(source?.label ?? 'this site') },
    {
      role: 'user',
      content: [
        `${isDraft ? 'Conversation so far' : 'Background, may be unrelated to the question'}:\n${transcript || '(no messages yet)'}`,
        grounding,
        `Agent asks: ${ask}`,
      ].filter(Boolean).join('\n\n'),
    },
  ];

  for (let round = 0; round <= MAX_ROUNDS; round++) {
    const { text, calls, error } = await collect(
      provider,
      messages,
      source && round < MAX_ROUNDS ? source : null,
      assistant?.apiKey ?? undefined,
    );

    if (error) {
      return { answer: `Copilot unavailable: ${error}`, toolCalls: executed, empty: true };
    }

    answer = text.trim();

    // No tools requested means the model is done talking.
    if (calls.length === 0) break;

    messages.push({ role: 'assistant', content: text, toolCalls: calls });

    for (const call of calls.slice(0, MAX_CALLS - executed.length)) {
      if (!source) break;
      const result = await runTool(source, call.name, call.arguments);
      executed.push({ name: result.name, arguments: result.arguments, ok: result.ok });
      messages.push({ role: 'tool', content: result.content });
      if (result.ok) lastResults = result.content;
    }

    if (executed.length >= MAX_CALLS) break;
  }

  // A turn that runs a tool and then says nothing is a real outcome with this
  // model — it happened here on "what is new this week", where recent_posts ran
  // and the follow-up turn came back blank. The agent asked a question and the
  // answer exists; showing them an empty panel because the model would not
  // write a sentence is the wrong failure. Hand over what the tool found.
  if (answer === '' && lastResults) {
    const listed = formatResults(lastResults);
    if (listed) return { answer: listed, toolCalls: executed, empty: false };
  }

  return { answer, toolCalls: executed, empty: answer === '' };
}

/**
 * Turns a raw tool payload into a plain list, for the fallback above.
 *
 * Deliberately unglamorous: titles and links, nothing inferred.
 */
function formatResults(json: string): string {
  try {
    const body = JSON.parse(json) as { results?: { title?: string; url?: string }[] };
    const rows = (body.results ?? [])
      .filter((r) => r.title && r.url)
      .map((r) => `• ${r.title} — ${r.url}`);
    return rows.length ? `Found (no summary — raw results):\n${rows.join('\n')}` : '';
  } catch {
    return '';
  }
}

/** The visitor's most recent message — what a "suggest a reply" is replying to. */
function lastVisitorMessage(history: { authorType: string; body: string }[]): string {
  return [...history].reverse().find((m) => m.authorType === 'contact')?.body ?? '';
}

/**
 * Runs the up-front search and formats it for the prompt.
 *
 * Failures are swallowed into an empty string: an unreachable site should make
 * the copilot less useful, not broken.
 */
async function seedSearch(source: ContentSource, query: string, executed: CopilotResult['toolCalls']): Promise<string> {
  if (query.trim() === '') return '';

  const args = { query, limit: 5 };
  const result = await runTool(source, 'search_posts', args);
  executed.push({ name: result.name, arguments: args, ok: result.ok });

  if (!result.ok) return '';

  return `${source.label} search results for "${query}" (cite only these, verbatim):\n${result.content}`;
}

/**
 * Drains one provider turn into text plus any tool calls.
 *
 * The provider streams; the copilot does not — an agent gets one considered
 * answer, and streaming it would mean holding a socket open for a panel they
 * may have already clicked away from.
 */
async function collect(
  provider: ReturnType<typeof getProvider>,
  messages: ChatMessage[],
  source: ContentSource | null,
  apiKey?: string,
): Promise<{ text: string; calls: ToolCall[]; error: string | null }> {
  let text = '';
  const calls: ToolCall[] = [];
  let error: string | null = null;

  try {
    for await (const chunk of provider.chat({
      messages,
      apiKey,
      // Reasoning tokens count against the budget but never reach the agent;
      // the same trap the visitor assistant documents.
      think: false,
      // Enough for a full section listing: twelve bilingual names with URLs
      // overran 500 and the answer stopped mid-item.
      maxTokens: 800,
      temperature: 0.2,
      ...(source ? { tools: toolsFor(source) } : {}),
      signal: AbortSignal.timeout(config.copilot.timeoutMs),
    })) {
      if (chunk.type === 'delta') text += chunk.text;
      else if (chunk.type === 'tool_call') calls.push(chunk.call);
      else if (chunk.type === 'error') error = chunk.message;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return { text, calls, error };
}

function speaker(authorType: string, isPrivate: boolean | number): string {
  if (isPrivate) return 'Internal note';
  return { contact: 'Visitor', ai: 'Assistant', agent: 'Agent', system: 'System' }[authorType] ?? authorType;
}

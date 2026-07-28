import type { ToolDefinition } from './provider.js';
import type { ContentSource } from './content/types.js';

/**
 * The read tools, offered to the agent copilot only.
 *
 * The visitor path deliberately does not use these: gemma4 was measured
 * skipping the call on a question that plainly needed one, and telling the
 * visitor to run `search_posts` themselves. Behind a human those failures cost
 * nothing — the agent sees a useless suggestion and ignores it — so this is
 * where tool calling belongs.
 *
 * Built from a `ContentSource` rather than hardcoded, so the descriptions name
 * whichever site the assistant is configured for. A copilot cannot see more of
 * that site than a logged-out visitor can, which keeps an agent from pasting
 * restricted content into a public thread by accident.
 */

export function toolsFor(source: ContentSource): ToolDefinition[] {
  const site = source.label;

  return [
    {
      name: 'search_posts',
      description:
        `Search ${site} posts and sections by keyword. Use for any question about what is on the site. Returns titles and links.`,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: "Search keywords, in the site's own language." },
          author: { type: 'string', description: 'Restrict to posts written by this username.' },
          limit: { type: 'integer', description: 'Maximum results, 1-10. Default 5.' },
        },
        required: ['query'],
      },
    },
    {
      name: 'list_sections',
      description:
        `List every section on ${site}, in site order. Use when asked what the site covers, what sections exist, or where a topic belongs. Takes no arguments.`,
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'site_stats',
      description:
        `Facts about ${site} as a whole: how many posts, how many sections, when it started, the most prolific authors. Use for questions about the site rather than about a post. Takes no arguments.`,
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'recent_posts',
      description: `List recently published ${site} posts. Use for "what is new" questions.`,
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: 'Look back this many days, 1-90. Default 7.' },
          limit: { type: 'integer', description: 'Maximum results, 1-10. Default 5.' },
        },
        required: [],
      },
    },
    {
      name: 'get_post',
      description: `Fetch one ${site} post by its id, with a longer excerpt.`,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Post id, as it appears in a post URL.' },
        },
        required: ['id'],
      },
    },
  ];
}

export interface ToolResult {
  name: string;
  arguments: Record<string, unknown>;
  /** JSON handed back to the model. */
  content: string;
  ok: boolean;
}

/**
 * Runs one tool call against a source.
 *
 * The arguments come from a language model, which means they are neither typed
 * nor trustworthy: every one is clamped or coerced here rather than forwarded.
 * A failure is returned to the model as text, not thrown — a broken tool call
 * should make the copilot say it could not look something up, not kill the turn.
 */
export async function runTool(
  source: ContentSource,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const fail = (message: string): ToolResult => ({
    name,
    arguments: args,
    content: JSON.stringify({ error: message }),
    ok: false,
  });
  const ok = (payload: unknown): ToolResult => ({
    name,
    arguments: args,
    content: JSON.stringify(payload),
    ok: true,
  });
  const unreachable = () => fail(`${source.label} is unreachable`);

  switch (name) {
    case 'search_posts': {
      const query = String(args.query ?? '').trim();
      if (!query) return fail('search_posts needs a query');
      const author = String(args.author ?? '').trim();
      const results = await source.search(query, {
        limit: clamp(args.limit, 1, 10, 5),
        ...(author ? { author } : {}),
      });
      return results === null ? unreachable() : ok({ results: label(results) });
    }
    case 'list_sections': {
      const results = await source.sections();
      return results === null ? unreachable() : ok({ results: label(results) });
    }
    case 'site_stats': {
      const stats = await source.stats();
      return stats === null ? unreachable() : ok({ result: stats });
    }
    case 'recent_posts': {
      const results = await source.recent(clamp(args.days, 1, 90, 7), clamp(args.limit, 1, 10, 5));
      return results === null ? unreachable() : ok({ results: label(results) });
    }
    case 'get_post': {
      const id = String(args.id ?? args.nid ?? '').trim();
      if (!id) return fail('get_post needs an id');
      const result = await source.get(id, 1200);
      return result === null ? fail('not found') : ok({ result: label([result])[0] });
    }
    default:
      return fail(`unknown tool: ${name}`);
  }
}

/**
 * Spells out what each row is before the model sees it.
 *
 * A bare `kind` value reads as a flavour rather than a distinction, and gemma4
 * duly described two ordinary posts to an agent as sections. One is a page to
 * link and the other a whole category, so it is spelled out rather than encoded.
 */
function label<T extends { kind: string }>(results: T[]): Record<string, unknown>[] {
  return results.map((r) => ({
    ...r,
    kind: r.kind === 'section' ? 'section (a whole category page)' : 'post (a single page)',
  }));
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

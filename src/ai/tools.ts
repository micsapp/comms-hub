import { config } from '../config.js';
import type { ToolDefinition } from './provider.js';

/**
 * The FGOA read tools, offered to the agent copilot only.
 *
 * The visitor path deliberately does not use these: gemma4 was measured
 * skipping the call on a question that plainly needed one, and telling the
 * visitor to run `search_posts` themselves. Behind a human those failures cost
 * nothing — the agent sees a useless suggestion and ignores it — so this is
 * where tool calling belongs.
 *
 * Same three read operations the retrieval path uses, same authenticated
 * endpoint, same anonymous-visibility filtering on the FGOA side. A copilot
 * cannot see more of FGOA than a logged-out visitor can, which keeps an agent
 * from pasting restricted content into a public thread by accident.
 */

export const FGOA_TOOLS: ToolDefinition[] = [
  {
    name: 'search_posts',
    description:
      'Search FGOA site posts and forum sections by keyword. Use for any question about what is on the site. Returns titles and links.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords. Chinese works as-is.' },
        author: { type: 'string', description: 'Restrict to posts written by this username, e.g. mic.' },
        limit: { type: 'integer', description: 'Maximum results, 1-10. Default 5.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_sections',
    description:
      'List every forum section on the site, in site order. Use when asked what the site covers, what sections or boards exist, or where a topic belongs. Takes no arguments.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'site_stats',
    description:
      'Facts about the site as a whole: how many posts, how many sections, when it started, the most prolific authors. Use for questions about the site rather than about a post. Takes no arguments.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'recent_posts',
    description: 'List recently published FGOA posts. Use for "what is new" questions.',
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
    description: 'Fetch one FGOA post by its numeric node id, with a longer excerpt.',
    parameters: {
      type: 'object',
      properties: {
        nid: { type: 'integer', description: 'Node id, as it appears in a post URL.' },
      },
      required: ['nid'],
    },
  },
];

export interface ToolResult {
  name: string;
  arguments: Record<string, unknown>;
  /** JSON handed back to the model. */
  content: string;
  ok: boolean;
}

/**
 * Runs one tool call.
 *
 * The arguments come from a language model, which means they are neither typed
 * nor trustworthy: every one is clamped or coerced here rather than forwarded.
 * A failure is returned to the model as text, not thrown — a broken tool call
 * should make the copilot say it could not look something up, not kill the turn.
 */
export async function runTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const fail = (message: string): ToolResult => ({
    name,
    arguments: args,
    content: JSON.stringify({ error: message }),
    ok: false,
  });

  if (!config.fgoa.apiKey) return fail('FGOA lookup is not configured');

  const base = new URL(config.fgoa.searchUrl);
  let url: URL;

  switch (name) {
    case 'search_posts': {
      const query = String(args.query ?? '').trim();
      if (!query) return fail('search_posts needs a query');
      url = new URL(base);
      url.searchParams.set('q', query);
      url.searchParams.set('limit', String(clamp(args.limit, 1, 10, 5)));
      const author = String(args.author ?? '').trim();
      if (author !== '') url.searchParams.set('author', author.slice(0, 60));
      break;
    }
    case 'site_stats': {
      url = new URL(base.toString().replace(/\/search$/, '/stats'));
      break;
    }
    case 'list_sections': {
      url = new URL(base.toString().replace(/\/search$/, '/sections'));
      break;
    }
    case 'recent_posts': {
      url = new URL(base.toString().replace(/\/search$/, '/recent'));
      url.searchParams.set('days', String(clamp(args.days, 1, 90, 7)));
      url.searchParams.set('limit', String(clamp(args.limit, 1, 10, 5)));
      break;
    }
    case 'get_post': {
      const nid = clamp(args.nid, 1, Number.MAX_SAFE_INTEGER, 0);
      if (!nid) return fail('get_post needs a numeric nid');
      url = new URL(base.toString().replace(/\/search$/, `/post/${nid}`));
      break;
    }
    default:
      return fail(`unknown tool: ${name}`);
  }

  try {
    const res = await fetch(url, {
      headers: { 'X-FGOA-AI-Key': config.fgoa.apiKey },
      signal: AbortSignal.timeout(config.fgoa.timeoutMs),
    });
    if (!res.ok) return fail(`FGOA returned ${res.status}`);
    return { name, arguments: args, content: relabel(await res.text()), ok: true };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Rewrites `type` into something a model cannot misread.
 *
 * FGOA calls a forum *topic* node `forum` and a forum *section* `forum_section`.
 * Handed that raw, gemma4 described two ordinary posts to an agent as 版块 —
 * an understandable misreading of two values that both say "forum". The
 * distinction matters, because one is a page to link and the other is a whole
 * category, so it is spelled out rather than encoded.
 *
 * Left as text-in/text-out: if the payload is not what we expect, it goes to
 * the model untouched rather than being dropped.
 */
function relabel(json: string): string {
  try {
    const body = JSON.parse(json) as Record<string, unknown>;
    const fix = (r: Record<string, unknown>) => ({
      ...r,
      type: r.type === 'forum_section' ? 'forum section (a whole category page)' : `post (${String(r.type)})`,
    });

    if (Array.isArray(body.results)) {
      body.results = (body.results as Record<string, unknown>[]).map(fix);
    }
    if (body.result && typeof body.result === 'object') {
      body.result = fix(body.result as Record<string, unknown>);
    }
    return JSON.stringify(body);
  } catch {
    return json;
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

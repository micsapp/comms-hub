import { config } from '../config.js';

/**
 * Grounding an answer in site content, without asking the model to decide.
 *
 * The alternative — giving the model a search tool and letting it call when it
 * judges the question needs one — was measured against gemma4 and rejected: it
 * skipped the call on a question that plainly needed it and told the visitor to
 * use the tool themselves, naming the internal function. An 8B model at Q4 is
 * not a reliable router. So retrieval runs unconditionally for a configured
 * assistant and the model only renders what it is handed.
 *
 * Failure is never fatal. A timeout, a 5xx, a missing key — all return null and
 * the turn proceeds ungrounded, which degrades to the previous behaviour rather
 * than stranding the visitor.
 */

/** Per-assistant, from `assistants.params.retrieval`. */
export interface RetrievalConfig {
  provider: string;
  limit?: number;
  /** Skip retrieval for messages too short to be a real query ("好", "ok"). */
  minChars?: number;
}

interface FgoaResult {
  nid: number;
  type: string;
  title: string;
  url: string;
  excerpt: string;
}

/** Bound on the injected block, so grounding cannot crowd out the conversation. */
const MAX_BLOCK_CHARS = 1800;

export function parseRetrievalConfig(value: unknown): RetrievalConfig | null {
  if (!value || typeof value !== 'object') return null;
  const provider = (value as RetrievalConfig).provider;
  if (typeof provider !== 'string' || provider === '') return null;
  return value as RetrievalConfig;
}

export interface Grounding {
  /** Text appended to the system prompt. */
  block: string;
  /** The same results, kept structured so the caller can guarantee links. */
  results: FgoaResult[];
}

/**
 * Returns grounding for the turn, or null when there is nothing to add.
 */
export async function retrieve(cfg: RetrievalConfig, query: string): Promise<Grounding | null> {
  if (cfg.provider !== 'fgoa') return null;

  const trimmed = query.trim();
  if (trimmed.length < (cfg.minChars ?? 2)) return null;

  if (!config.fgoa.apiKey) {
    // Loud enough to find in the journal, quiet enough not to kill the turn.
    console.warn('retrieval: FGOA_AI_KEY is unset; skipping');
    return null;
  }

  const results = await fetchFgoa(trimmed, cfg.limit ?? 5);
  if (results === null) return null;

  return { block: formatBlock(trimmed, results), results };
}

/**
 * A trailing link list, for when the model named sources but printed no URLs.
 *
 * Asked to always cite links the model mostly does, and then drops the one for
 * a forum section, or writes "点击查看" with nothing to click. Whether the
 * visitor gets something clickable should not be a property of the model's mood.
 * Only fires when the answer contains no URL at all, so it never duplicates
 * links the model did include.
 */
export function linkFooter(results: FgoaResult[], answer: string): string {
  if (results.length === 0 || /https?:\/\//.test(answer)) return '';

  const lines = results.slice(0, 3).map((r) => `• ${r.title} — ${r.url}`);
  return `\n\n相关链接：\n${lines.join('\n')}`;
}

async function fetchFgoa(query: string, limit: number): Promise<FgoaResult[] | null> {
  const url = new URL(config.fgoa.searchUrl);
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(Math.max(1, Math.min(10, limit))));

  try {
    const res = await fetch(url, {
      headers: { 'X-FGOA-AI-Key': config.fgoa.apiKey },
      signal: AbortSignal.timeout(config.fgoa.timeoutMs),
    });

    if (!res.ok) {
      console.warn(`retrieval: fgoa ${res.status}`);
      return null;
    }

    const body = (await res.json()) as { results?: FgoaResult[]; searchable?: boolean };

    // "你好" is not a failed search, it is not a search. Injecting the
    // empty-results block would have the assistant apologise for finding no
    // posts about a greeting, so the turn goes ungrounded instead.
    if (body.searchable === false) return null;

    return Array.isArray(body.results) ? body.results : [];
  } catch (err) {
    console.warn(`retrieval: fgoa unreachable — ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * The block is written in Chinese because FGOA's default language is zh-hans
 * and the instruction has to be in the language the answer should come back in
 * — an English instruction measurably pulled gemma4's reply into English.
 */
function formatBlock(query: string, results: FgoaResult[]): string {
  if (results.length === 0) {
    return [
      `FGOA 站内搜索结果（关键词：「${query}」）：没有找到匹配的帖子。`,
      '规则：不要编造帖子标题或链接。请直接说明站内没有找到相关内容，并主动提出转接人工。',
    ].join('\n');
  }

  // A forum section is a place, not a post. Marking it lets the model say
  // "that's in the 摄影 forum" instead of recommending it as something to read,
  // which is the natural answer to a "where do I find…" question.
  //
  // The marker is a trailing "（论坛版块）" rather than a bracketed prefix
  // because the model copies these labels verbatim into its reply. A prefix
  // marker reached visitors as "您可以在【版块】母校最新动态…"; a suffix reads
  // as ordinary Chinese if echoed, so there is nothing to leak.
  const lines = results.map((r, i) => {
    const label = r.type === 'forum_section' ? '（论坛版块）' : '';
    const excerpt = r.excerpt ? `\n   ${r.excerpt}` : '';
    return `${i + 1}. ${r.title}${label} — ${r.url}${excerpt}`;
  });

  const block = [
    `FGOA 站内搜索结果（关键词：「${query}」）：`,
    ...lines,
    '',
    '规则：只能引用上面列出的标题和链接，逐字使用，不要改写链接。',
    '标注「论坛版块」的是分类页面，请说明相关内容都在该版块里，不要当作单篇帖子推荐。',
    '不要编造上面没有出现的帖子或版块。如果这些结果和用户的问题无关，就说明没有找到，并主动提出转接人工。',
  ].join('\n');

  return block.length > MAX_BLOCK_CHARS ? `${block.slice(0, MAX_BLOCK_CHARS)}…` : block;
}

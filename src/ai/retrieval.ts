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
  /** Username of the post's author, so "anything by mic?" is answerable. */
  author?: string;
  /** Site metadata: view count, comment count, and the forum it lives in. */
  views?: number;
  comments?: number;
  section?: string;
}

/** Bound on the injected block, so grounding cannot crowd out the conversation. */
const MAX_BLOCK_CHARS = 3400;

/**
 * How much of the single best-matching post to pull in full.
 *
 * A visitor asked the assistant to read 福高海外校友群准则 and summarise it, and
 * it could not: search results carry a teaser, so it had a title, a link and
 * two lines. Pointing at a link you have not read is not an answer. The top
 * post is therefore fetched properly, once per grounded turn.
 */
const DETAIL_CHARS = 1400;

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
export async function retrieve(
  cfg: RetrievalConfig,
  query: string,
  /** Node id the previous answer pointed at, so a follow-up can be about it. */
  carryNid?: number,
): Promise<Grounding | null> {
  if (cfg.provider !== 'fgoa') return null;

  const trimmed = query.trim();
  if (trimmed.length < (cfg.minChars ?? 2)) return null;

  if (!config.fgoa.apiKey) {
    // Loud enough to find in the journal, quiet enough not to kill the turn.
    console.warn('retrieval: FGOA_AI_KEY is unset; skipping');
    return null;
  }

  // Questions about the site itself have no post to find. The visitor path has
  // no tools, so unless the numbers are injected the assistant answers "how
  // many posts are there" with three posts, which is what it did.
  if (isSiteQuestion(trimmed)) {
    const stats = await fetchStats();
    if (stats) return { block: formatStats(trimmed, stats), results: [] };
  }

  const results = await fetchFgoa(trimmed, cfg.limit ?? 5);
  if (results === null) return null;

  await expandTopPost(results);

  // "你读一下准则告诉我" is a follow-up, not a search. Searched literally it
  // matched 媒体不会告诉我们什么 on the word 告诉 and lost the post it was
  // plainly about. Carrying the previously cited post forward is what makes a
  // second turn possible at all.
  const carried = carryNid ? await fetchPost(carryNid, DETAIL_CHARS) : null;

  return { block: formatBlock(trimmed, results, carried), results };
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

/**
 * Reports whether grounding actually works, for /api/health.
 *
 * This exists because a deploy silently dropped FGOA_AI_KEY from the systemd
 * unit and retrieval degraded to nothing: the assistant kept answering, just
 * with no knowledge of the site, and the only trace was one warning per turn in
 * the journal. A degraded assistant should be visible from outside, not
 * inferred from bad answers.
 *
 * Cached, because health endpoints get polled and each probe is a real request.
 */
let healthCache: { at: number; value: RetrievalHealth } | null = null;
const HEALTH_TTL_MS = 60_000;

export interface RetrievalHealth {
  configured: boolean;
  healthy: boolean;
  detail?: string;
}

export async function retrievalHealth(): Promise<RetrievalHealth> {
  if (healthCache && Date.now() - healthCache.at < HEALTH_TTL_MS) return healthCache.value;

  let value: RetrievalHealth;
  if (!config.fgoa.apiKey) {
    value = { configured: false, healthy: false, detail: 'FGOA_AI_KEY is unset' };
  } else {
    const probe = await fetchFgoa('健康检查', 1);
    value = probe === null
      ? { configured: true, healthy: false, detail: 'FGOA search unreachable' }
      : { configured: true, healthy: true };
  }

  healthCache = { at: Date.now(), value };
  return value;
}

/**
 * Replaces the leading post's teaser with a real excerpt, in place.
 *
 * Only the first *post* — a forum section has no body worth reading, and
 * expanding every result would spend the context window on things the visitor
 * did not ask about. Failure is silent: the teaser it already has is a fine
 * fallback.
 */
async function expandTopPost(results: FgoaResult[]): Promise<void> {
  const top = results.find((r) => r.type !== 'forum_section');
  if (!top) return;

  const full = await fetchPost(top.nid, DETAIL_CHARS);
  if (full && full.excerpt.length > top.excerpt.length) top.excerpt = full.excerpt;
}

/** One post at a given length, or null. Never throws — the caller degrades. */
async function fetchPost(nid: number, chars: number): Promise<FgoaResult | null> {
  if (!config.fgoa.apiKey) return null;

  const url = new URL(config.fgoa.searchUrl.replace(/\/search$/, `/post/${nid}`));
  url.searchParams.set('chars', String(chars));

  try {
    const res = await fetch(url, {
      headers: { 'X-FGOA-AI-Key': config.fgoa.apiKey },
      signal: AbortSignal.timeout(config.fgoa.timeoutMs),
    });
    if (!res.ok) return null;

    const body = (await res.json()) as { result?: FgoaResult };
    return body.result ?? null;
  } catch {
    return null;
  }
}

/** Is this about the site rather than about something on it? */
function isSiteQuestion(query: string): boolean {
  return /多少(篇|个|条)?(帖子|文章|内容|会员|用户|人)|网站.*(多大|多少|规模)|什么时候(建立|成立|开始|创建)|建立多久|成立多久/u.test(query)
    || /\bhow (many|much) (posts|articles|members|users)\b|\bhow big\b|\bwhen (was|did) .*(start|found|creat)/iu.test(query);
}

interface SiteStats {
  posts: number;
  by_type?: Record<string, number>;
  sections?: number;
  first_post?: string;
  latest_post?: string;
  top_authors?: { author: string; posts: number }[];
}

async function fetchStats(): Promise<SiteStats | null> {
  if (!config.fgoa.apiKey) return null;
  const url = new URL(config.fgoa.searchUrl.replace(/\/search$/, '/stats'));
  try {
    const res = await fetch(url, {
      headers: { 'X-FGOA-AI-Key': config.fgoa.apiKey },
      signal: AbortSignal.timeout(config.fgoa.timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: SiteStats };
    return body.result ?? null;
  } catch {
    return null;
  }
}

function formatStats(query: string, s: SiteStats): string {
  const types = Object.entries(s.by_type ?? {}).map(([t, n]) => `${t} ${n}`).join('，');
  const authors = (s.top_authors ?? []).slice(0, 3).map((a) => `${a.author}（${a.posts}）`).join('，');

  return [
    `FGOA 站点信息（关键词：「${query}」）：`,
    `公开帖子总数：${s.posts}`,
    types ? `按类型：${types}` : '',
    s.sections ? `论坛版块：${s.sections} 个` : '',
    s.first_post ? `最早的帖子：${s.first_post}` : '',
    s.latest_post ? `最新的帖子：${s.latest_post}` : '',
    authors ? `发帖最多的作者：${authors}` : '',
    '',
    '规则：这些是站点的真实统计数字，直接用它们回答，不要列举具体帖子，也不要编造其他数字。',
  ].filter(Boolean).join('\n');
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
function formatBlock(query: string, results: FgoaResult[], carried: FgoaResult | null = null): string {
  const carry = carried
    ? `上一条回答提到的帖子（全文摘录，可直接据此回答）：\n${carried.title} — ${carried.url}\n${carried.excerpt}\n\n`
    : '';

  if (results.length === 0) {
    return carry + [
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
    const by = r.author ? `（作者：${r.author}）` : '';
    // Views and section are stated only when present, so a result set without
    // them reads exactly as it did before.
    const meta = [
      r.section ? `版块：${r.section}` : '',
      r.views ? `浏览 ${r.views}` : '',
      r.comments ? `评论 ${r.comments}` : '',
    ].filter(Boolean).join('，');
    const metaText = meta ? `（${meta}）` : '';
    const excerpt = r.excerpt ? `\n   ${r.excerpt}` : '';
    return `${i + 1}. ${r.title}${label}${by}${metaText} — ${r.url}${excerpt}`;
  });

  const block = [
    carry + `FGOA 站内搜索结果（关键词：「${query}」）：`,
    ...lines,
    '',
    '规则：只能引用上面列出的标题和链接，逐字使用，不要改写链接。',
    '标注「论坛版块」的是分类页面，请说明相关内容都在该版块里，不要当作单篇帖子推荐。',
    '不要编造上面没有出现的帖子或版块。如果这些结果和用户的问题无关，就说明没有找到，并主动提出转接人工。',
    // Pointing at a link you have been handed the text of is not an answer.
    '如果上面的摘录已经包含用户要的答案，就直接把答案讲出来，再附上链接，不要只叫用户自己去看。',
  ].join('\n');

  return block.length > MAX_BLOCK_CHARS ? `${block.slice(0, MAX_BLOCK_CHARS)}…` : block;
}

import { parseSourceConfig, sourceFor } from './content/sources.js';
import type { ContentResult, ContentSource, ContentStats } from './content/types.js';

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
 *
 * Nothing here names a site. Which content source answers is decided by the
 * assistant's own configuration — see ai/content/types.ts.
 */

/** Bound on the injected block, so grounding cannot crowd out the conversation. */
const MAX_BLOCK_CHARS = 3400;

export interface Grounding {
  /** Text appended to the system prompt. */
  block: string;
  /** The same results, kept structured so the caller can guarantee links. */
  results: ContentResult[];
  /** The source that produced them, for the link footer's wording. */
  source: ContentSource;
}

/** Resolves an assistant's `params.retrieval` into a usable source, or null. */
export function retrievalSourceFor(value: unknown): ContentSource | null {
  const cfg = parseSourceConfig(value);
  return cfg ? sourceFor(cfg) : null;
}

/**
 * @param carryId
 *   Post the previous answer pointed at, so a follow-up can be about it.
 */
export async function retrieve(
  source: ContentSource,
  query: string,
  carryId?: string,
  forceRecent = false,
): Promise<Grounding | null> {
  const trimmed = query.trim();
  if (trimmed.length < (source.config.minChars ?? 2)) return null;

  // Questions about the site itself have no post to find. The visitor path has
  // no tools, so unless the numbers are injected the assistant answers "how
  // many posts are there" with three posts, which is what it did.
  if (isSiteQuestion(trimmed)) {
    const stats = await source.stats();
    if (stats) return { block: formatStats(source, trimmed, stats), results: [], source };
  }

  // Search relevance is not publication order. A request for the newest posts
  // must use the site's chronological endpoint, otherwise an old high-ranking
  // hit can be presented as "latest". When a topic is included (for example
  // "latest movie"), first keep matching fresh posts; if none are fresh, fall
  // back to a topic search rather than pretending an unrelated post is a match.
  const wantsRecent = forceRecent || shouldUseRecent(trimmed);
  let results: ContentResult[] | null;
  if (wantsRecent) {
    const recent = await source.recent();
    if (recent === null) return null;
    const topic = recentTopic(trimmed);
    const matching = topic ? recent.filter((result) => matchesTopic(result, topic)) : recent;
    results = matching.length || !topic ? matching : await source.search(topic);
  } else {
    results = await source.search(trimmed);
  }
  if (results === null) return null;

  await expandTopPost(source, results);

  // "你读一下准则告诉我" is a follow-up, not a search. Searched literally it
  // matched a post on the word 告诉 and lost the one it was plainly about.
  // Carrying the previously cited post forward is what makes a second turn work.
  const carried = carryId ? await source.get(carryId, source.config.detailChars ?? 1400) : null;

  return { block: formatBlock(source, trimmed, results, carried), results, source };
}

const RECENT_WORDS = /最新|最近|近期|新发|新帖|新内容|\b(latest|newest|recent|new)\b/iu;
const AFFIRMATIVE = /^(?:yes|yeah|yep|sure|ok|okay|好的|好|是|要|可以|行)[!.！。]?$/iu;

/**
 * "yes" only means "show recent posts" when it follows an assistant turn
 * about recent content. The caller has the history, so it provides that turn.
 */
export function shouldUseRecent(query: string, previousAssistantText = ''): boolean {
  return RECENT_WORDS.test(query)
    || (AFFIRMATIVE.test(query.trim()) && RECENT_WORDS.test(previousAssistantText));
}

function recentTopic(query: string): string {
  return query
    .replace(RECENT_WORDS, ' ')
    .replace(/\b(show|me|the|a|an|post|posts|article|articles|content|please|can|could|you|give|list|what'?s)\b/giu, ' ')
    .replace(/(给我|显示|看(?:看|一下)?|帖子|文章|内容|请|推荐|列出)/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesTopic(result: ContentResult, topic: string): boolean {
  const haystack = `${result.title}\n${result.excerpt}\n${result.section ?? ''}`.toLowerCase();
  const terms = new Set([topic.toLowerCase()]);
  // FGOA's corpus is Chinese while visitors often ask in English. This small
  // alias keeps the common "latest movie" request chronological and grounded.
  if (/movie|film|电影/iu.test(topic)) ['movie', 'film', '电影'].forEach((term) => terms.add(term));
  return [...terms].some((term) => term.length >= 2 && haystack.includes(term));
}

/**
 * A trailing link list, for when the model named sources but printed no URLs.
 *
 * Asked to always cite links the model mostly does, and then drops the one for
 * a section, or writes "click here" with nothing to click. Whether the visitor
 * gets something clickable should not be a property of the model's mood. Only
 * fires when the answer contains no URL at all, so it never duplicates links
 * the model did include.
 */
export function linkFooter(source: ContentSource, results: ContentResult[], answer: string): string {
  if (results.length === 0 || /https?:\/\//.test(answer)) return '';

  const lines = results.slice(0, 3).map((r) => `• ${r.title} — ${r.url}`);
  return `\n\n${source.phrases.links}\n${lines.join('\n')}`;
}

/**
 * Replaces the leading post's teaser with a real excerpt, in place.
 *
 * Only the first *post* — a section has no body worth reading, and expanding
 * every result would spend the context window on things the visitor did not ask
 * about. Failure is silent: the teaser it already has is a fine fallback.
 */
async function expandTopPost(source: ContentSource, results: ContentResult[]): Promise<void> {
  const top = results.find((r) => r.kind === 'post');
  if (!top) return;

  const full = await source.get(top.id, source.config.detailChars ?? 1400);
  if (full && full.excerpt.length > top.excerpt.length) top.excerpt = full.excerpt;
}

/** Is this about the site rather than about something on it? */
function isSiteQuestion(query: string): boolean {
  return /多少(篇|个|条)?(帖子|文章|内容|会员|用户|人)|网站.*(多大|多少|规模)|什么时候(建立|成立|开始|创建)|建立多久|成立多久/u.test(query)
    || /\bhow (many|much) (posts|articles|members|users)\b|\bhow big\b|\bwhen (was|did) .*(start|found|creat)/iu.test(query);
}

function formatStats(source: ContentSource, query: string, s: ContentStats): string {
  const p = source.phrases;
  const types = Object.entries(s.byType ?? {}).map(([t, n]) => `${t} ${n}`).join('，');
  const authors = (s.topAuthors ?? []).slice(0, 3).map((a) => `${a.author}（${a.posts}）`).join('，');

  return [
    p.statsHeading.replace('{query}', query),
    `公开帖子总数：${s.posts}`,
    types ? `按类型：${types}` : '',
    s.sections ? `论坛版块：${s.sections} 个` : '',
    s.firstPost ? `最早的帖子：${s.firstPost}` : '',
    s.latestPost ? `最新的帖子：${s.latestPost}` : '',
    authors ? `发帖最多的作者：${authors}` : '',
    '',
    '规则：这些是站点的真实统计数字，直接用它们回答，不要列举具体帖子，也不要编造其他数字。',
  ].filter(Boolean).join('\n');
}

/**
 * The block is written in the site's language, not the platform's: an English
 * instruction measurably pulled gemma4's reply into English against a Chinese
 * corpus. Wording comes from the source, so a second site sets its own.
 */
function formatBlock(
  source: ContentSource,
  query: string,
  results: ContentResult[],
  carried: ContentResult | null = null,
): string {
  const p = source.phrases;

  const carry = carried
    ? `${p.carried}\n${carried.title} — ${carried.url}\n${carried.excerpt}\n\n`
    : '';

  if (results.length === 0) {
    return carry + p.empty.replace('{query}', query);
  }

  const lines = results.map((r, i) => {
    const label = r.kind === 'section' ? p.sectionLabel : '';
    const by = r.author ? `（作者：${r.author}）` : '';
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
    carry + p.heading.replace('{query}', query),
    ...lines,
    '',
    ...p.rules,
  ].join('\n');

  return block.length > MAX_BLOCK_CHARS ? `${block.slice(0, MAX_BLOCK_CHARS)}…` : block;
}

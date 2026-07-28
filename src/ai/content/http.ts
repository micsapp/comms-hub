import type {
  ContentHealth,
  ContentPhrases,
  ContentResult,
  ContentSource,
  ContentSourceConfig,
  ContentStats,
} from './types.js';

/**
 * Adapter for a site that speaks the HTTP contract in docs/CONTENT-SOURCE.md.
 *
 * One shared secret in a header, five read endpoints, JSON in, JSON out. The
 * FGOA Drupal module is the reference implementation; nothing here knows that.
 *
 * Every failure path returns null. A site that is down, slow, misconfigured or
 * returning nonsense makes the assistant less useful for that turn — it never
 * makes it throw, because the caller is halfway through answering a visitor.
 */
export class HttpContentSource implements ContentSource {
  readonly id: string;
  readonly label: string;
  readonly phrases: ContentPhrases;

  constructor(readonly config: ContentSourceConfig) {
    this.id = config.source;
    this.label = config.label ?? new URL(config.baseUrl).hostname;
    this.phrases = { ...DEFAULT_PHRASES, ...(config.phrases ?? {}) };
  }

  private get key(): string {
    return process.env[this.config.keyEnv] ?? '';
  }

  async search(query: string, opts: { limit?: number; author?: string } = {}): Promise<ContentResult[] | null> {
    const params = new URLSearchParams({ q: query });
    params.set('limit', String(clamp(opts.limit ?? this.config.limit ?? 5, 1, 10)));
    if (opts.author) params.set('author', opts.author.slice(0, 60));
    if (this.config.language) params.set('lang', this.config.language);

    const body = await this.fetchJson<{ results?: unknown[]; searchable?: boolean }>('search', params);
    if (body === null) return null;

    // "hello" is not a failed search, it is not a search. A site that says so
    // lets the caller skip grounding entirely rather than reporting nothing found.
    if (body.searchable === false) return null;

    return Array.isArray(body.results) ? body.results.map(toResult) : [];
  }

  async get(id: string, chars?: number): Promise<ContentResult | null> {
    const params = new URLSearchParams();
    if (chars) params.set('chars', String(clamp(chars, 200, 5000)));
    if (this.config.language) params.set('lang', this.config.language);

    const body = await this.fetchJson<{ result?: unknown }>(`post/${encodeURIComponent(id)}`, params);
    return body?.result ? toResult(body.result) : null;
  }

  async sections(): Promise<ContentResult[] | null> {
    const params = new URLSearchParams();
    if (this.config.language) params.set('lang', this.config.language);

    const body = await this.fetchJson<{ results?: unknown[] }>('sections', params);
    if (body === null) return null;
    return Array.isArray(body.results) ? body.results.map(toResult) : [];
  }

  async recent(days = 7, limit?: number): Promise<ContentResult[] | null> {
    const params = new URLSearchParams({
      days: String(clamp(days, 1, 90)),
      limit: String(clamp(limit ?? this.config.limit ?? 5, 1, 10)),
    });
    if (this.config.language) params.set('lang', this.config.language);

    const body = await this.fetchJson<{ results?: unknown[] }>('recent', params);
    if (body === null) return null;
    return Array.isArray(body.results) ? body.results.map(toResult) : [];
  }

  async stats(): Promise<ContentStats | null> {
    const body = await this.fetchJson<{ result?: Record<string, unknown> }>('stats', new URLSearchParams());
    if (!body?.result) return null;

    const r = body.result;
    return {
      posts: Number(r.posts ?? 0),
      byType: (r.by_type ?? r.byType) as Record<string, number> | undefined,
      sections: r.sections as number | undefined,
      firstPost: (r.first_post ?? r.firstPost) as string | undefined,
      latestPost: (r.latest_post ?? r.latestPost) as string | undefined,
      topAuthors: (r.top_authors ?? r.topAuthors) as { author: string; posts: number }[] | undefined,
    };
  }

  /**
   * Cheap liveness probe, for /api/health.
   *
   * Exists because a deploy once dropped the shared secret and grounding
   * degraded to nothing in silence — the assistant kept answering, just with no
   * knowledge of the site.
   */
  async health(): Promise<ContentHealth> {
    if (!this.key) {
      return { configured: false, healthy: false, detail: `${this.config.keyEnv} is unset` };
    }
    const probe = await this.fetchJson('search', new URLSearchParams({ q: 'health', limit: '1' }));
    return probe === null
      ? { configured: true, healthy: false, detail: `${this.label} unreachable` }
      : { configured: true, healthy: true };
  }

  private async fetchJson<T>(path: string, params: URLSearchParams): Promise<T | null> {
    if (!this.key) {
      console.warn(`content(${this.label}): ${this.config.keyEnv} is unset; skipping`);
      return null;
    }

    const url = new URL(`${this.config.baseUrl.replace(/\/$/, '')}/${path}`);
    for (const [k, v] of params) url.searchParams.set(k, v);

    try {
      const res = await fetch(url, {
        headers: { 'X-Content-Key': this.key, 'X-FGOA-AI-Key': this.key },
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 4000),
      });
      if (!res.ok) {
        console.warn(`content(${this.label}): ${path} returned ${res.status}`);
        return null;
      }
      return (await res.json()) as T;
    } catch (err) {
      console.warn(`content(${this.label}): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}

/**
 * Normalises one row from the wire.
 *
 * `kind` is derived rather than trusted: a site may call a section anything,
 * but the distinction between "a page to read" and "a place containing pages"
 * changes how the model should talk about it.
 */
function toResult(raw: unknown): ContentResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const type = String(r.type ?? '');
  const isSection = r.kind === 'section' || /section/i.test(type);

  return {
    id: String(r.id ?? r.tid ?? r.nid ?? ''),
    kind: isSection ? 'section' : 'post',
    title: String(r.title ?? ''),
    url: String(r.url ?? ''),
    excerpt: String(r.excerpt ?? ''),
    ...(r.author ? { author: String(r.author) } : {}),
    ...(r.section ? { section: String(r.section) } : {}),
    ...(typeof r.views === 'number' ? { views: r.views } : {}),
    ...(typeof r.comments === 'number' ? { comments: r.comments } : {}),
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * Defaults are FGOA's, in Simplified Chinese, because that is the only site
 * running today and a wrong-language default is worse than an opinionated one.
 * Any site overrides them in `assistants.params.retrieval.phrases`.
 */
export const DEFAULT_PHRASES: ContentPhrases = {
  heading: '站内搜索结果（关键词：「{query}」）：',
  empty: '站内搜索结果（关键词：「{query}」）：没有找到匹配的帖子。\n规则：不要编造帖子标题或链接。请直接说明站内没有找到相关内容，并主动提出转接人工。',
  sectionLabel: '（论坛版块）',
  rules: [
    '规则：只能引用上面列出的标题和链接，逐字使用，不要改写链接。',
    '标注「论坛版块」的是分类页面，请说明相关内容都在该版块里，不要当作单篇帖子推荐。',
    '不要编造上面没有出现的帖子或版块。如果这些结果和用户的问题无关，就说明没有找到，并主动提出转接人工。',
    '如果上面的摘录已经包含用户要的答案，就直接把答案讲出来，再附上链接，不要只叫用户自己去看。',
  ],
  carried: '上一条回答提到的帖子（全文摘录，可直接据此回答）：',
  statsHeading: '站点信息（关键词：「{query}」）：',
  links: '相关链接：',
};

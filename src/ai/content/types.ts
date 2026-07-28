/**
 * The content seam.
 *
 * Comms Hub grounds answers in a site's own content. Which site is a matter of
 * configuration, not of code: everything here is site-agnostic, and an adapter
 * below this interface knows how to reach one particular installation.
 *
 * This mirrors the provider seam in `ai/provider.ts` — the platform never learns
 * which CMS it is talking to, the same way it never learns which model. Before
 * this existed the FGOA site was named in 48 places across four files and its
 * base URL and key were process-wide singletons, so a second site could not be
 * configured at all without editing the platform.
 *
 * The wire contract an adapter must satisfy is documented in
 * docs/CONTENT-SOURCE.md. Implementing it is the whole job of adding a site.
 */

/** One post, or one section/category listing page. */
export interface ContentResult {
  id: string;
  /** A page to read, or a place that contains pages. */
  kind: 'post' | 'section';
  title: string;
  url: string;
  excerpt: string;
  author?: string;
  section?: string;
  views?: number;
  comments?: number;
}

export interface ContentStats {
  posts: number;
  byType?: Record<string, number>;
  sections?: number;
  firstPost?: string;
  latestPost?: string;
  topAuthors?: { author: string; posts: number }[];
}

export interface ContentHealth {
  configured: boolean;
  healthy: boolean;
  detail?: string;
}

/**
 * Wording used when results are handed to a model.
 *
 * Site-specific because the assistant answers in the site's language: FGOA's
 * corpus is Simplified Chinese, and an English instruction measurably pulled
 * gemma4's replies into English. A second site overrides these rather than
 * editing the platform.
 */
export interface ContentPhrases {
  /** Heading above the results, `{query}` substituted. */
  heading: string;
  /** Shown instead of results when the search found nothing. */
  empty: string;
  /** Suffix marking a section result, e.g. "（论坛版块）". */
  sectionLabel: string;
  /** Rules appended under the results. */
  rules: string[];
  /** Heading for the post carried over from the previous answer. */
  carried: string;
  /** Heading for a site-statistics block, `{query}` substituted. */
  statsHeading: string;
  /** Heading for the deterministic link list. */
  links: string;
}

/** Per-assistant, parsed out of `assistants.params.retrieval`. */
export interface ContentSourceConfig {
  /** Adapter to build. Only `http` ships today. */
  source: string;
  /** Root of the read API, without a trailing slash. */
  baseUrl: string;
  /**
   * Name of the environment variable holding the shared secret.
   *
   * The key is named here, never stored here: `assistants.params` is ordinary
   * database content that admin routes return, and a credential does not belong
   * in it.
   */
  keyEnv: string;
  /** Results per search. */
  limit?: number;
  /** Skip retrieval for messages shorter than this. */
  minChars?: number;
  /** How much of the leading post to pull in full. */
  detailChars?: number;
  timeoutMs?: number;
  /** Language code passed through to the site. */
  language?: string;
  /** Human name for the site, used in tool descriptions. */
  label?: string;
  phrases?: Partial<ContentPhrases>;
}

/**
 * Read-only access to one site's content.
 *
 * Every method returns null on failure rather than throwing: a site being
 * unreachable must degrade an answer, never break a conversation.
 */
export interface ContentSource {
  readonly id: string;
  readonly label: string;
  readonly phrases: ContentPhrases;
  readonly config: ContentSourceConfig;

  search(query: string, opts?: { limit?: number; author?: string }): Promise<ContentResult[] | null>;
  get(id: string, chars?: number): Promise<ContentResult | null>;
  sections(): Promise<ContentResult[] | null>;
  recent(days?: number, limit?: number): Promise<ContentResult[] | null>;
  stats(): Promise<ContentStats | null>;
  health(): Promise<ContentHealth>;
}

import { eq } from 'drizzle-orm';
import { config } from '../../config.js';
import { db, schema } from '../../db/client.js';
import { HttpContentSource } from './http.js';
import type { ContentSource, ContentSourceConfig } from './types.js';

/**
 * Builds a content source from an assistant's stored configuration.
 *
 * The registry is the seam's other half: `sourceFor()` is the only place that
 * turns configuration into an adapter, so adding a CMS that does not speak HTTP
 * means one more branch here and nothing anywhere else.
 */

/** Cached per assistant — sources are stateless, and rebuilding one per turn is waste. */
const cache = new Map<string, ContentSource>();

/**
 * Parses `assistants.params.retrieval`, or null when the assistant is not
 * grounded.
 *
 * Accepts the pre-seam shape `{ provider: 'fgoa' }` and fills it from the
 * environment, so an assistant row written before this existed keeps working.
 * Migrate rows at leisure; do not leave a live assistant unable to answer
 * because its configuration is one release old.
 */
export function parseSourceConfig(value: unknown): ContentSourceConfig | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;

  if (typeof raw.baseUrl === 'string' && raw.baseUrl !== '') {
    return {
      source: typeof raw.source === 'string' ? raw.source : 'http',
      baseUrl: raw.baseUrl,
      keyEnv: typeof raw.keyEnv === 'string' ? raw.keyEnv : 'CONTENT_API_KEY',
      limit: numberOr(raw.limit, 5),
      minChars: numberOr(raw.minChars, 2),
      detailChars: numberOr(raw.detailChars, 1400),
      timeoutMs: numberOr(raw.timeoutMs, config.content.timeoutMs),
      language: typeof raw.language === 'string' ? raw.language : undefined,
      label: typeof raw.label === 'string' ? raw.label : undefined,
      phrases: (raw.phrases ?? undefined) as ContentSourceConfig['phrases'],
    };
  }

  // Legacy: { provider: 'fgoa', limit, minChars } with the site in the env.
  if (raw.provider === 'fgoa' && config.content.legacyFgoaBaseUrl) {
    return {
      source: 'http',
      baseUrl: config.content.legacyFgoaBaseUrl,
      keyEnv: 'FGOA_AI_KEY',
      limit: numberOr(raw.limit, 5),
      minChars: numberOr(raw.minChars, 2),
      detailChars: 1400,
      timeoutMs: config.content.timeoutMs,
      language: 'zh-hans',
      label: 'FGOA',
    };
  }

  return null;
}

export function sourceFor(cfg: ContentSourceConfig): ContentSource | null {
  const key = `${cfg.source}|${cfg.baseUrl}|${cfg.keyEnv}|${cfg.language ?? ''}`;
  const existing = cache.get(key);
  if (existing) return existing;

  if (cfg.source !== 'http') {
    console.warn(`content: unknown source "${cfg.source}"`);
    return null;
  }

  const source = new HttpContentSource(cfg);
  cache.set(key, source);
  return source;
}

/**
 * Every source the enabled assistants are configured to use.
 *
 * Read from the assistants table rather than from the cache above: the cache
 * fills lazily on first use, so a health endpoint backed by it would report
 * nothing until someone happened to chat — which is precisely the silence this
 * is meant to break.
 */
export async function configuredSources(): Promise<ContentSource[]> {
  const rows = await db
    .select({ params: schema.assistants.params })
    .from(schema.assistants)
    .where(eq(schema.assistants.enabled, 1));

  const found = new Map<string, ContentSource>();

  for (const row of rows) {
    let retrieval: unknown;
    try {
      retrieval = (JSON.parse(row.params || '{}') as { retrieval?: unknown }).retrieval;
    } catch {
      continue;
    }

    const cfg = parseSourceConfig(retrieval);
    const source = cfg ? sourceFor(cfg) : null;
    if (source) found.set(`${source.label}|${source.config.baseUrl}`, source);
  }

  return [...found.values()];
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

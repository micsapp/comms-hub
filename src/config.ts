import { resolve } from 'node:path';

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3210),
  host: env.HOST ?? '0.0.0.0',
  dbPath: resolve(env.DB_PATH ?? './data/comms-hub.db'),

  ai: {
    /** Which adapter to use: ollama | openai | anthropic (only ollama in the slice). */
    provider: env.AI_PROVIDER ?? 'ollama',
    ollamaBaseUrl: env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
    model: env.AI_MODEL ?? 'gemma4',
    /** Max turns of history sent to the model. Rolling summary replaces this at M1. */
    historyLimit: Number(env.AI_HISTORY_LIMIT ?? 20),
  },

  /**
   * Content retrieval defaults.
   *
   * Per-site details — base URL, language, wording — live on the assistant that
   * uses them, so a second site is a database row rather than a release. Only
   * the timeout and a legacy fallback are process-wide.
   */
  content: {
    timeoutMs: Number(env.CONTENT_TIMEOUT_MS ?? env.FGOA_TIMEOUT_MS ?? 4000),
    /**
     * Lets an assistant row still carrying the pre-seam `{provider:'fgoa'}`
     * shape resolve. Migrate the row and this can go.
     */
    legacyFgoaBaseUrl: (env.FGOA_SEARCH_URL ?? '').replace(/\/search$/, ''),
  },

  /**
   * Agent copilot. Slower budget than the visitor path on purpose: an agent
   * asked for this and is watching a spinner, where a visitor is waiting on a
   * reply that should already be streaming.
   */
  copilot: {
    timeoutMs: Number(env.COPILOT_TIMEOUT_MS ?? 30000),
  },

  /** Phrases that hand the conversation to a human. Real trigger engine lands in M1. */
  escalationPhrases: (
    env.ESCALATION_PHRASES ??
    'talk to a human,speak to a person,real person,agent please,human please'
  ).split(','),
} as const;

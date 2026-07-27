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
   * FGOA content retrieval.
   *
   * The assistant's only route into the FGOA site: one authenticated read
   * endpoint, never a shell and never that site's database. An empty key
   * disables retrieval rather than sending unauthenticated requests.
   */
  fgoa: {
    searchUrl: env.FGOA_SEARCH_URL ?? 'https://fgoa.micsapp.com/fgoa-ai/v1/search',
    apiKey: env.FGOA_AI_KEY ?? '',
    /** A visitor is waiting on this before the first token streams. */
    timeoutMs: Number(env.FGOA_TIMEOUT_MS ?? 4000),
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

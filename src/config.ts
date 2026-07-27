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

  /** Phrases that hand the conversation to a human. Real trigger engine lands in M1. */
  escalationPhrases: (
    env.ESCALATION_PHRASES ??
    'talk to a human,speak to a person,real person,agent please,human please'
  ).split(','),
} as const;

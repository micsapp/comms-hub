import { resolve } from 'node:path';

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3210),
  host: env.HOST ?? '0.0.0.0',
  dbPath: resolve(env.DB_PATH ?? './data/comms-hub.db'),

  ai: {
    /** Process defaults; assistant rows choose among registered Ollama endpoints or OpenAI. */
    provider: env.AI_PROVIDER ?? 'ollama',
    ollamaBaseUrl: env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
    ollamaEndpoints: {
      ollama: env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
      ollama2: env.OLLAMA2_BASE_URL ?? 'https://ollama2.micstec.com',
      ollama3: env.OLLAMA3_BASE_URL ?? 'https://ollama3.micstec.com',
      ollama4: env.OLLAMA4_BASE_URL ?? 'https://ollama4.micstec.com',
    },
    openaiBaseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    openaiApiKey: env.OPENAI_API_KEY ?? '',
    deepseekBaseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
    deepseekApiKey: env.DEEPSEEK_API_KEY ?? '',
    model: env.AI_MODEL ?? 'gemma4',
    /** Max turns of history sent to the model. Rolling summary replaces this at M1. */
    historyLimit: Number(env.AI_HISTORY_LIMIT ?? 20),
    /** Dedicated embedding model. Changing it requires re-uploading/re-indexing documents. */
    embeddingModel: env.OLLAMA_EMBED_MODEL ?? 'embeddinggemma',
  },

  knowledge: {
    /** Uploads stay in memory only; this is also the multipart hard limit. */
    maxFileBytes: Number(env.KNOWLEDGE_MAX_FILE_BYTES ?? 20 * 1024 * 1024),
    /** Bound parser expansion (especially compressed DOCX files). */
    maxExtractedChars: Number(env.KNOWLEDGE_MAX_EXTRACTED_CHARS ?? 1_000_000),
    chunkChars: Number(env.KNOWLEDGE_CHUNK_CHARS ?? 2000),
    chunkOverlapChars: Number(env.KNOWLEDGE_CHUNK_OVERLAP_CHARS ?? 300),
    embeddingBatchSize: Number(env.KNOWLEDGE_EMBED_BATCH_SIZE ?? 24),
    topK: Number(env.KNOWLEDGE_TOP_K ?? 5),
    minSimilarity: Number(env.KNOWLEDGE_MIN_SIMILARITY ?? 0.25),
    similarityWindow: Number(env.KNOWLEDGE_SIMILARITY_WINDOW ?? 0.15),
    maxPromptChars: Number(env.KNOWLEDGE_MAX_PROMPT_CHARS ?? 6500),
    ollamaTimeoutMs: Number(env.KNOWLEDGE_OLLAMA_TIMEOUT_MS ?? 120_000),
  },

  issueUploads: {
    /** Visitor issue evidence is retained for staff download, unlike knowledge source files. */
    dir: resolve(env.ISSUE_UPLOAD_DIR ?? './data/issue-uploads'),
    maxFileBytes: Number(env.ISSUE_UPLOAD_MAX_FILE_BYTES ?? 10 * 1024 * 1024),
    maxFiles: Number(env.ISSUE_UPLOAD_MAX_FILES ?? 5),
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

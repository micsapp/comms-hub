import { config } from '../../config.js';

interface EmbedResponse {
  embeddings?: unknown;
}

/** Dedicated Ollama embedding adapter; chat models and vector models stay separate. */
export async function embedTexts(texts: string[], model = config.ai.embeddingModel): Promise<number[][]> {
  if (texts.length === 0) return [];

  const vectors: number[][] = [];
  const batchSize = Math.max(1, config.knowledge.embeddingBatchSize);
  for (let i = 0; i < texts.length; i += batchSize) {
    const input = texts.slice(i, i + batchSize);
    const res = await fetch(`${config.ai.ollamaBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(config.knowledge.ollamaTimeoutMs),
      body: JSON.stringify({ model, input, truncate: false }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Ollama embedding failed (${res.status})${detail ? `: ${detail}` : ''}`);
    }

    const payload = await res.json() as EmbedResponse;
    if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== input.length) {
      throw new Error('Ollama returned an invalid embedding batch');
    }
    for (const value of payload.embeddings) {
      if (!Array.isArray(value) || value.length === 0 || value.some((n) => typeof n !== 'number')) {
        throw new Error('Ollama returned an invalid embedding vector');
      }
      vectors.push(value as number[]);
    }
  }
  return vectors;
}

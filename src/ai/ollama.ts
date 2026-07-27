import { config } from '../config.js';
import type { ChatChunk, ChatProvider, ChatRequest, Usage } from './provider.js';

/**
 * Ollama adapter — chosen as the first provider because it's free, local, and
 * proves the abstraction against something that is NOT the OpenAI wire format.
 * If the seam works for Ollama it will work for the cloud providers.
 */
export class OllamaProvider implements ChatProvider {
  readonly id = 'ollama';
  readonly capabilities = {
    tools: true, // model-dependent in practice; gate per-model at M1
    vision: false,
    json: true,
    maxContext: 8192,
  };

  constructor(
    private readonly baseUrl = config.ai.ollamaBaseUrl,
    private readonly defaultModel = config.ai.model,
  ) {}

  async *chat(req: ChatRequest): AsyncIterable<ChatChunk> {
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: req.signal,
      body: JSON.stringify({
        model: req.model ?? this.defaultModel,
        messages: req.messages,
        stream: true,
        // Omitted entirely when unset, so models with no thinking mode are unaffected.
        ...(req.think === undefined ? {} : { think: req.think }),
        options: {
          temperature: req.temperature ?? 0.3,
          ...(req.maxTokens ? { num_predict: req.maxTokens } : {}),
        },
      }),
    });

    if (!res.ok || !res.body) {
      yield { type: 'error', message: `ollama ${res.status}: ${await res.text().catch(() => '')}` };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usage: Usage = {};

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      // Ollama streams newline-delimited JSON; the last line may be partial.
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // tolerate a malformed frame rather than killing the turn
        }
        const text = parsed?.message?.content;
        if (text) yield { type: 'delta', text };
        if (parsed?.done) {
          usage = {
            promptTokens: parsed.prompt_eval_count,
            completionTokens: parsed.eval_count,
          };
        }
      }
    }

    yield { type: 'done', usage };
  }

  /** Local inference has no marginal cost. Cloud adapters override with real rates. */
  estimateCostMicroUsd(_usage: Usage): number {
    return 0;
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

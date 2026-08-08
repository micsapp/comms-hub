import { config } from '../config.js';
import type {
  AvailableModel,
  ChatChunk,
  ChatMessage,
  ChatProvider,
  ChatRequest,
  Usage,
} from './provider.js';

/** Current public DeepSeek model identifiers. */
const DEFAULT_MODELS: AvailableModel[] = [
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
];

function endpoint(baseUrl: string): string {
  return baseUrl.replace(/\/$/, '');
}

function message(m: ChatMessage): Record<string, unknown> {
  return { role: m.role, content: m.content };
}

/**
 * DeepSeek's Chat Completions API is OpenAI-compatible. Reasoning deltas are
 * deliberately not surfaced to the visitor: only the final content belongs in
 * the support transcript.
 */
export class DeepSeekProvider implements ChatProvider {
  readonly id = 'deepseek';
  readonly capabilities = { tools: false, vision: false, json: true, maxContext: 128000 };

  constructor(
    private readonly baseUrl = config.ai.deepseekBaseUrl,
    private readonly defaultApiKey = config.ai.deepseekApiKey,
  ) {}

  async *chat(req: ChatRequest): AsyncIterable<ChatChunk> {
    const apiKey = req.apiKey || this.defaultApiKey;
    if (!apiKey) {
      yield { type: 'error', message: 'DeepSeek API key is not configured for this assistant.' };
      return;
    }

    const res = await fetch(`${endpoint(req.baseUrl || this.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      signal: req.signal,
      body: JSON.stringify({
        model: req.model || DEFAULT_MODELS[0]?.id || 'deepseek-v4-flash',
        messages: req.messages.map(message),
        stream: true,
        stream_options: { include_usage: true },
        temperature: req.temperature ?? 0.3,
        ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
        // DeepSeek defaults to reasoning enabled. Support answers should stay
        // fast and concise unless an assistant explicitly opts in.
        ...(req.think === undefined ? {} : { thinking: { type: req.think ? 'enabled' : 'disabled' } }),
        ...(req.think ? { reasoning_effort: 'high' } : {}),
      }),
    });

    if (!res.ok || !res.body) {
      yield { type: 'error', message: `deepseek ${res.status}: ${await res.text().catch(() => '')}` };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const usage: Usage = {};

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const data = line.trim().replace(/^data:\s*/, '');
        if (!data || data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data) as any;
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) yield { type: 'delta', text: delta };
          const prompt = parsed?.usage?.prompt_tokens;
          const completion = parsed?.usage?.completion_tokens;
          if (typeof prompt === 'number') usage.promptTokens = prompt;
          if (typeof completion === 'number') usage.completionTokens = completion;
        } catch {
          // DeepSeek emits SSE keep-alive comments while a request is queued.
        }
      }
    }
    yield { type: 'done', usage };
  }

  async listModels(): Promise<AvailableModel[]> {
    // Keep the editor usable before a per-assistant key is entered.
    return DEFAULT_MODELS;
  }

  estimateCostMicroUsd(_usage: Usage): number { return 0; }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${endpoint(this.baseUrl)}/models`, {
        headers: this.defaultApiKey ? { authorization: `Bearer ${this.defaultApiKey}` } : {},
        signal: AbortSignal.timeout(2000),
      });
      // An unauthenticated response still proves the configured endpoint is up.
      return res.ok || res.status === 401;
    } catch {
      return false;
    }
  }
}

import { config } from '../config.js';
import type {
  AvailableModel,
  ChatChunk,
  ChatMessage,
  ChatProvider,
  ChatRequest,
  Usage,
} from './provider.js';

const DEFAULT_MODELS: AvailableModel[] = [
  { id: 'gpt-4o-mini', label: 'gpt-4o-mini' },
  { id: 'gpt-4o', label: 'gpt-4o' },
  { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
  { id: 'gpt-4.1', label: 'gpt-4.1' },
];

function endpoint(baseUrl: string): string {
  return baseUrl.replace(/\/$/, '');
}

function message(m: ChatMessage): Record<string, unknown> {
  return { role: m.role, content: m.content };
}

/** OpenAI Chat Completions adapter with the same streaming seam as Ollama. */
export class OpenAIProvider implements ChatProvider {
  readonly id = 'openai';
  readonly capabilities = { tools: false, vision: true, json: true, maxContext: 128000 };

  constructor(
    private readonly baseUrl = config.ai.openaiBaseUrl,
    private readonly defaultApiKey = config.ai.openaiApiKey,
  ) {}

  async *chat(req: ChatRequest): AsyncIterable<ChatChunk> {
    const apiKey = req.apiKey || this.defaultApiKey;
    if (!apiKey) {
      yield { type: 'error', message: 'OpenAI API key is not configured for this assistant.' };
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
        model: req.model || DEFAULT_MODELS[0]?.id || 'gpt-4o-mini',
        messages: req.messages.map(message),
        stream: true,
        temperature: req.temperature ?? 0.3,
        ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      }),
    });

    if (!res.ok || !res.body) {
      yield { type: 'error', message: `openai ${res.status}: ${await res.text().catch(() => '')}` };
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
          // Ignore keep-alives or a partial/malformed SSE frame.
        }
      }
    }
    yield { type: 'done', usage };
  }

  async listModels(): Promise<AvailableModel[]> {
    // Keep the editor useful even before an assistant key is entered. The
    // selected model remains editable and the API validates it at test time.
    return DEFAULT_MODELS;
  }

  estimateCostMicroUsd(_usage: Usage): number { return 0; }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${endpoint(this.baseUrl)}/models`, {
        headers: this.defaultApiKey ? { authorization: `Bearer ${this.defaultApiKey}` } : {},
        signal: AbortSignal.timeout(2000),
      });
      return res.ok || res.status === 401;
    } catch {
      return false;
    }
  }
}

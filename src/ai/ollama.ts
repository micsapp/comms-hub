import { config } from '../config.js';
import type {
  AvailableModel,
  ChatChunk,
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ToolCall,
  Usage,
} from './provider.js';

interface OllamaTag {
  name?: unknown;
  model?: unknown;
  details?: {
    parameter_size?: unknown;
    quantization_level?: unknown;
  };
}

/** Normalize `/api/tags` without trusting that every Ollama version fills every field. */
export function normalizeOllamaModels(value: unknown): AvailableModel[] {
  const rows = Array.isArray((value as { models?: unknown })?.models)
    ? ((value as { models: OllamaTag[] }).models)
    : [];

  const seen = new Set<string>();
  const models: AvailableModel[] = [];
  for (const row of rows) {
    const id = typeof row.model === 'string' && row.model
      ? row.model
      : typeof row.name === 'string' && row.name
        ? row.name
        : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const parameterSize = row.details?.parameter_size;
    const quantization = row.details?.quantization_level;
    const metadata = [parameterSize, quantization].filter((x): x is string => typeof x === 'string' && x !== '');
    models.push({ id, label: [id, ...metadata].join(' · ') });
  }
  return models;
}

/**
 * Ollama's wire format for an assistant turn that called tools, and for the
 * result fed back in. Kept here rather than in the interface: this shape is
 * Ollama's, and the seam exists so the orchestrator never learns it.
 */
function toOllamaMessage(m: ChatMessage): Record<string, unknown> {
  return {
    role: m.role,
    content: m.content,
    ...(m.toolCalls?.length
      ? {
          tool_calls: m.toolCalls.map((c) => ({
            function: { name: c.name, arguments: c.arguments },
          })),
        }
      : {}),
  };
}

/**
 * Arguments arrive as an object from Ollama, but some models emit a JSON string.
 * Accept both; a call we cannot parse is dropped rather than passed on as junk.
 */
function toToolCall(raw: unknown): ToolCall | null {
  const fn = (raw as { function?: { name?: unknown; arguments?: unknown }; id?: unknown })?.function;
  if (typeof fn?.name !== 'string' || fn.name === '') return null;

  let args: Record<string, unknown> = {};
  if (typeof fn.arguments === 'string') {
    try {
      args = JSON.parse(fn.arguments) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (fn.arguments && typeof fn.arguments === 'object') {
    args = fn.arguments as Record<string, unknown>;
  }

  const id = (raw as { id?: unknown }).id;
  return { name: fn.name, arguments: args, ...(typeof id === 'string' ? { id } : {}) };
}

/**
 * Ollama adapter — chosen as the first provider because it's free, local, and
 * proves the abstraction against something that is NOT the OpenAI wire format.
 * If the seam works for Ollama it will work for the cloud providers.
 */
export class OllamaProvider implements ChatProvider {
  readonly id: string;
  readonly capabilities = {
    tools: true, // model-dependent in practice; gate per-model at M1
    vision: false,
    json: true,
    maxContext: 8192,
  };

  constructor(
    id = 'ollama',
    private readonly baseUrl = config.ai.ollamaBaseUrl,
    private readonly defaultModel = config.ai.model,
  ) { this.id = id; }

  async *chat(req: ChatRequest): AsyncIterable<ChatChunk> {
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: req.signal,
      body: JSON.stringify({
        model: req.model ?? this.defaultModel,
        messages: req.messages.map(toOllamaMessage),
        stream: true,
        ...(req.tools?.length
          ? {
              tools: req.tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.parameters },
              })),
            }
          : {}),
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

        // Ollama emits tool calls in a single late frame — measured at frame 52
        // of 53, with `content` empty in every frame before it. Reading only
        // `content` is what made tool use look like an empty response.
        for (const raw of parsed?.message?.tool_calls ?? []) {
          const call = toToolCall(raw);
          if (call) yield { type: 'tool_call', call };
        }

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

  async listModels(): Promise<AvailableModel[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    return normalizeOllamaModels(await res.json());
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

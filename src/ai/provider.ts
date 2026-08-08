/**
 * The provider seam. Everything above this interface is provider-agnostic;
 * everything below is an adapter. Adding OpenAI/Anthropic/vLLM means writing
 * one file here, not touching the orchestrator.
 *
 * Streaming is not optional — a non-streaming provider must still yield chunks,
 * because the whole realtime path assumes token deltas.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Set on an assistant turn that asked for tools, so the model sees its own call. */
  toolCalls?: ToolCall[];
}

/** A function the model may ask to have run. JSON Schema, as every provider expects. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  /** Provider credential supplied by the assistant configuration. */
  apiKey?: string;
  /** Optional provider endpoint override for compatible adapters. */
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Let a reasoning model think before answering. Off is the safe default for
   * support replies: thinking tokens count against maxTokens but never reach the
   * user, so a capped budget gets spent reasoning and the answer comes back
   * empty. Adapters for models without a thinking mode ignore this.
   */
  think?: boolean;
  /**
   * Offered to the model, never forced. An adapter whose model has no tool
   * support must ignore this rather than fail — the caller decides what to do
   * when no call comes back.
   */
  tools?: ToolDefinition[];
  signal?: AbortSignal;
}

export type ChatChunk =
  | { type: 'delta'; text: string }
  /**
   * The model asked for a tool. Emitted as its own chunk rather than folded
   * into `delta` because a turn that calls a tool usually streams no text at
   * all — an earlier version of the Ollama adapter read only `message.content`
   * and silently dropped these, which made every tool-using turn look like an
   * empty response and escalate to a human.
   */
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; usage?: Usage }
  | { type: 'error'; message: string };

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
}

export interface ProviderCapabilities {
  tools: boolean;
  vision: boolean;
  json: boolean;
  maxContext: number;
}

/** One model the provider currently makes available for inference. */
export interface AvailableModel {
  /** Exact identifier sent back to the provider in a chat request. */
  id: string;
  /** Human-readable dropdown label; may include size/quantization metadata. */
  label: string;
}

export interface ChatProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  chat(req: ChatRequest): AsyncIterable<ChatChunk>;
  /** Live provider inventory for configuration UIs. */
  listModels(): Promise<AvailableModel[]>;
  /** Micro-USD, so it stays an integer all the way into the DB. */
  estimateCostMicroUsd(usage: Usage): number;
  healthy(): Promise<boolean>;
}

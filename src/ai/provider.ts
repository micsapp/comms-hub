/**
 * The provider seam. Everything above this interface is provider-agnostic;
 * everything below is an adapter. Adding OpenAI/Anthropic/vLLM means writing
 * one file here, not touching the orchestrator.
 *
 * Streaming is not optional — a non-streaming provider must still yield chunks,
 * because the whole realtime path assumes token deltas.
 */

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Let a reasoning model think before answering. Off is the safe default for
   * support replies: thinking tokens count against maxTokens but never reach the
   * user, so a capped budget gets spent reasoning and the answer comes back
   * empty. Adapters for models without a thinking mode ignore this.
   */
  think?: boolean;
  signal?: AbortSignal;
}

export type ChatChunk =
  | { type: 'delta'; text: string }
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

export interface ChatProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  chat(req: ChatRequest): AsyncIterable<ChatChunk>;
  /** Micro-USD, so it stays an integer all the way into the DB. */
  estimateCostMicroUsd(usage: Usage): number;
  healthy(): Promise<boolean>;
}

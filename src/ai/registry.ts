import { config } from '../config.js';
import { DeepSeekProvider } from './deepseek.js';
import { OllamaProvider } from './ollama.js';
import { OpenAIProvider } from './openai.js';
import type { ChatProvider } from './provider.js';

const providers = new Map<string, ChatProvider>();

export function registerProvider(p: ChatProvider): void {
  providers.set(p.id, p);
}

export function getProvider(id: string = config.ai.provider): ChatProvider {
  const p = providers.get(id);
  if (!p) throw new Error(`unknown AI provider: ${id} (registered: ${[...providers.keys()]})`);
  return p;
}

export function listProviders(): ChatProvider[] {
  return [...providers.values()];
}

for (const [id, baseUrl] of Object.entries(config.ai.ollamaEndpoints)) {
  registerProvider(new OllamaProvider(id, baseUrl));
}
registerProvider(new OpenAIProvider());
registerProvider(new DeepSeekProvider());

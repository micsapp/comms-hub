import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeOllamaModels } from '../src/ai/ollama.js';

test('normalizes Ollama tags for a model dropdown', () => {
  const models = normalizeOllamaModels({
    models: [
      {
        name: 'gemma4:latest',
        model: 'gemma4:latest',
        details: { parameter_size: '8.0B', quantization_level: 'Q4_K_M' },
      },
      { name: 'minimax-m3:cloud', model: 'minimax-m3:cloud', details: {} },
    ],
  });

  assert.deepEqual(models, [
    { id: 'gemma4:latest', label: 'gemma4:latest · 8.0B · Q4_K_M' },
    { id: 'minimax-m3:cloud', label: 'minimax-m3:cloud' },
  ]);
});

test('falls back to name and drops invalid or duplicate rows', () => {
  assert.deepEqual(normalizeOllamaModels({ models: [
    { name: 'llama3.2:latest' },
    { model: 'llama3.2:latest' },
    {},
  ] }), [
    { id: 'llama3.2:latest', label: 'llama3.2:latest' },
  ]);
});

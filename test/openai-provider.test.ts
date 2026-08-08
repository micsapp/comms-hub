import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAIProvider } from '../src/ai/openai.js';

test('OpenAI provider fails clearly when an assistant key is missing', async () => {
  const chunks = [];
  for await (const chunk of new OpenAIProvider('https://example.invalid/v1', '').chat({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'hello' }],
  })) chunks.push(chunk);
  assert.deepEqual(chunks, [{ type: 'error', message: 'OpenAI API key is not configured for this assistant.' }]);
});

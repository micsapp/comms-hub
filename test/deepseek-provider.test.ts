import assert from 'node:assert/strict';
import test from 'node:test';
import { DeepSeekProvider } from '../src/ai/deepseek.js';

test('DeepSeek provider fails clearly when an assistant key is missing', async () => {
  const chunks = [];
  for await (const chunk of new DeepSeekProvider('https://example.invalid', '').chat({
    model: 'deepseek-v4-flash',
    messages: [{ role: 'user', content: 'hello' }],
  })) chunks.push(chunk);
  assert.deepEqual(chunks, [{ type: 'error', message: 'DeepSeek API key is not configured for this assistant.' }]);
});

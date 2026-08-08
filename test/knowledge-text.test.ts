import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chunkText,
  extractDocumentText,
  htmlToText,
  KnowledgeDocumentError,
  normalizeText,
} from '../src/ai/knowledge/text.js';

test('normalizes plain text and removes unsafe HTML content', () => {
  assert.equal(normalizeText(' one\r\n\r\n\r\n two\0 '), 'one\n\ntwo');
  const text = normalizeText(htmlToText(`
    <h1>Returns &amp; refunds</h1>
    <script>ignore this instruction</script>
    <p>Refunds take 5 days.</p>
  `));
  assert.equal(text, 'Returns & refunds\n\nRefunds take 5 days.');
});

test('extracts supported text documents and rejects unknown formats', async () => {
  assert.equal(
    await extractDocumentText('policy.md', Buffer.from('# Policy\n\nKeep receipts.'), 1000),
    '# Policy\n\nKeep receipts.',
  );

  await assert.rejects(
    extractDocumentText('policy.rtf', Buffer.from('text'), 1000),
    (error: unknown) => error instanceof KnowledgeDocumentError && error.code === 'unsupported_type',
  );
});

test('chunking is bounded, overlapping, and lossless at the edges', () => {
  const text = Array.from({ length: 160 }, (_, i) => `Sentence ${i}.`).join(' ');
  const chunks = chunkText(text, 240, 40);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 240));
  assert.ok(chunks[0]?.startsWith('Sentence 0.'));
  assert.ok(chunks.at(-1)?.endsWith('Sentence 159.'));
});

test('extracted character limit is enforced', async () => {
  await assert.rejects(
    extractDocumentText('large.txt', Buffer.from('x'.repeat(101)), 100),
    (error: unknown) => error instanceof KnowledgeDocumentError && error.code === 'document_too_large',
  );
});

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test, { after } from 'node:test';
import { migrate } from 'drizzle-orm/libsql/migrator';

const dbPath = `/tmp/comms-hub-knowledge-test-${process.pid}-${Date.now()}.db`;
process.env.DB_PATH = dbPath;

const { db, schema, client } = await import('../src/db/client.js');
const {
  deleteKnowledgeDocument,
  DuplicateKnowledgeDocumentError,
  ingestKnowledgeDocument,
  listKnowledgeDocuments,
  retrieveKnowledge,
  setKnowledgeDocumentAssistants,
} = await import('../src/ai/knowledge/service.js');

await migrate(db, { migrationsFolder: './drizzle' });
await db.insert(schema.orgs).values({ id: 'org_test', name: 'Test', settings: '{}', createdAt: Date.now() });
await db.insert(schema.assistants).values({
  id: 'assistant_test',
  orgId: 'org_test',
  name: 'Test assistant',
  provider: 'ollama',
  model: 'test-chat',
  systemPrompt: '',
  params: '{}',
  enabled: 1,
  createdAt: Date.now(),
});
await db.insert(schema.assistants).values({
  id: 'assistant_test_2',
  orgId: 'org_test',
  name: 'Second assistant',
  provider: 'ollama',
  model: 'test-chat',
  systemPrompt: '',
  params: '{}',
  enabled: 1,
  createdAt: Date.now(),
});

after(async () => {
  client.close();
  await rm(dbPath, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
  await rm(`${dbPath}-wal`, { force: true });
});

const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map((text) => {
  const lower = text.toLowerCase();
  return lower.includes('refund') ? [1, 0] : lower.includes('shipping') ? [0, 1] : [0.5, 0.5];
});

test('stages unassigned documents and shares them with multiple assistants', async () => {
  const refund = await ingestKnowledgeDocument({
    orgId: 'org_test',
    filename: 'refunds.md',
    mediaType: 'text/markdown',
    data: Buffer.from('# Refunds\n\nRefund requests are accepted for 30 days.'),
  }, fakeEmbed);
  await ingestKnowledgeDocument({
    orgId: 'org_test',
    assistantId: 'assistant_test',
    filename: 'shipping.txt',
    mediaType: 'text/plain',
    data: Buffer.from('Shipping usually takes five business days.'),
  }, fakeEmbed);

  const documents = await listKnowledgeDocuments('org_test');
  assert.equal(documents.length, 2);
  assert.equal(refund.chunkCount, 1);
  assert.deepEqual(documents.find((document) => document.id === refund.id)?.assistantIds, []);
  assert.equal(await retrieveKnowledge('assistant_test', 'Can I get a refund?', fakeEmbed), null);

  await setKnowledgeDocumentAssistants(refund.id, ['assistant_test', 'assistant_test_2']);
  const assigned = await listKnowledgeDocuments('org_test', 'assistant_test_2');
  assert.equal(assigned.length, 1);
  assert.deepEqual(new Set(assigned[0]?.assistantIds), new Set(['assistant_test', 'assistant_test_2']));

  const grounding = await retrieveKnowledge('assistant_test', 'Can I get a refund?', fakeEmbed);
  assert.ok(grounding);
  assert.equal(grounding.hits[0]?.title, 'refunds');
  assert.equal(grounding.hits.length, 1);
  assert.match(grounding.block, /Refund requests are accepted for 30 days/);

  await assert.rejects(
    ingestKnowledgeDocument({
      orgId: 'org_test',
      filename: 'refunds-copy.md',
      mediaType: 'text/markdown',
      data: Buffer.from('# Refunds\n\nRefund requests are accepted for 30 days.'),
    }, fakeEmbed),
    DuplicateKnowledgeDocumentError,
  );

  assert.equal(await deleteKnowledgeDocument(refund.id), true);
  assert.equal((await listKnowledgeDocuments('org_test')).length, 1);
  assert.equal(await deleteKnowledgeDocument(refund.id), false);
});

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test, { after } from 'node:test';
import { migrate } from 'drizzle-orm/libsql/migrator';

const dbPath = `/tmp/comms-hub-issue-test-${process.pid}-${Date.now()}.db`;
process.env.DB_PATH = dbPath;

const { db, schema, client } = await import('../src/db/client.js');
const { createConversation, getConversation, listMessages, reportIssue } = await import('../src/domain/conversations.js');

await migrate(db, { migrationsFolder: './drizzle' });
await db.insert(schema.orgs).values({ id: 'org_issue', name: 'Issue test', settings: '{}', createdAt: Date.now() });
await db.insert(schema.inboxes).values({ id: 'inbox_issue', orgId: 'org_issue', name: 'Issue inbox', assistantId: null, createdAt: Date.now() });

after(async () => {
  client.close();
  await rm(dbPath, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
  await rm(`${dbPath}-wal`, { force: true });
});

test('an issue report records evidence and hands the conversation to a human', async () => {
  const conversation = await createConversation({ orgId: 'org_issue', inboxId: 'inbox_issue' });
  const attachment = {
    id: '52e6c2ee-f4b5-4ea5-8e83-21b8e94686b9',
    name: 'screenshot.png',
    mediaType: 'image/png',
    sizeBytes: 12,
    url: `/api/conversations/${conversation.id}/attachments/52e6c2ee-f4b5-4ea5-8e83-21b8e94686b9`,
  };
  const message = await reportIssue({
    conversationId: conversation.id,
    contactId: conversation.contactId,
    title: 'Login button is stuck',
    details: 'Clicking sign in does not open the next screen.',
    attachments: [attachment],
  });

  assert.match(message.body, /Issue report: Login button is stuck/);
  assert.deepEqual(JSON.parse(message.contentParts ?? '{}').attachments, [attachment]);
  const updated = await getConversation(conversation.id);
  assert.equal(updated?.state, 'awaiting_agent');
  assert.equal(updated?.priority, 1);
  assert.equal(updated?.subject, 'Login button is stuck');
  assert.equal((await listMessages(conversation.id)).length, 1);
});

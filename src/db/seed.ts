import { randomUUID } from 'node:crypto';
import { db, schema } from './client.js';
import { config } from '../config.js';

/** Deterministic IDs so the demo pages can hardcode them. */
const ORG_ID = 'org_micstec';
const INBOX_ID = 'inbox_support';
const ASSISTANT_ID = 'assistant_support';

const now = Date.now();

await db.insert(schema.orgs)
  .values({ id: ORG_ID, name: 'Micstec', settings: '{}', createdAt: now })
  .onConflictDoNothing();

await db.insert(schema.assistants)
  .values({
    id: ASSISTANT_ID,
    orgId: ORG_ID,
    name: 'Support Assistant',
    provider: config.ai.provider,
    model: config.ai.model,
    // Length is enforced twice on purpose: the prompt asks for brevity, and
    // maxTokens is the backstop for when the model ignores it. See §"Response
    // length" in the README before changing either number.
    systemPrompt: [
      'You are a helpful support assistant for Micstec.',
      'Answer in at most three sentences and under 60 words, even if asked for detail —',
      'offer to go deeper instead of pre-empting the follow-up.',
      'Plain sentences only: no bullet lists, headings, or sign-offs.',
      'Do not restate the question before answering it.',
      'If you do not know, say so and offer to connect the user with a human.',
      'Never invent account details, order numbers, or policies.',
    ].join(' '),
    params: JSON.stringify({ temperature: 0.3, maxTokens: 160, think: false }),
    enabled: 1,
    createdAt: now,
  })
  .onConflictDoNothing();

await db.insert(schema.inboxes)
  .values({ id: INBOX_ID, orgId: ORG_ID, name: 'Support', assistantId: ASSISTANT_ID, createdAt: now })
  .onConflictDoNothing();

await db.insert(schema.users)
  .values({
    id: randomUUID(),
    orgId: ORG_ID,
    email: 'agent@micstec.com',
    name: 'Demo Agent',
    role: 'agent',
    isOnline: 1,
    createdAt: now,
  })
  .onConflictDoNothing();

console.log(`seeded org=${ORG_ID} inbox=${INBOX_ID} assistant=${ASSISTANT_ID}`);

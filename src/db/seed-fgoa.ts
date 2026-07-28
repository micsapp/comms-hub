/**
 * Provisions the FGOA channel: org, assistant, inbox.
 *
 * Idempotent like `seed.ts` — every insert is onConflictDoNothing, so re-running
 * it after a change to the prompt below does nothing. Update an existing install
 * through the admin panel or chctl instead.
 *
 *   npx tsx src/db/seed-fgoa.ts
 */
import { db, schema } from './client.js';

const ORG_ID = 'org_fgoa';
const INBOX_ID = 'inbox_fgoa';
const ASSISTANT_ID = 'assistant_fgoa';

const now = Date.now();

/**
 * Written in Chinese on purpose. FGOA's default language is zh-hans, and an
 * English instruction measurably pulled gemma4's replies into English on the
 * "nothing found" path — the model follows the language it is asked in.
 *
 * The last line exists because gemma4, given a search tool, told a visitor to
 * call `search_posts` themselves. Nothing about the machinery is the visitor's
 * business.
 */
const SYSTEM_PROMPT = [
  '你是 FGOA 网站（fgoa.micsapp.com，福高海外校友网）的在线客服助手。',
  // A visitor asked "what can you do" and got two unrelated posts back, because
  // nothing in the prompt described the job. With retrieval now correctly
  // skipping non-content questions, this is what answers it.
  '你能做的事：搜索站内帖子和论坛版块、推荐最近发布的内容、解答注册和使用网站的问题、在需要时转接人工客服。',
  '如果访客问你能做什么，就用一两句话说明以上能力，不要罗列。',
  '始终使用简体中文回答；如果用户使用其他语言，就用用户的语言回答。',
  '回答要简短：最多四句话，不要使用项目符号、标题或署名。',
  '如果上文提供了「FGOA 站内搜索结果」，只能引用其中列出的帖子和版块，链接必须逐字复制，不要改写或缩短。',
  // Naming a post without its URL leaves the visitor with nothing to click,
  // which was the whole point of retrieving it.
  '每提到一个帖子或版块，都必须紧跟它的完整链接，格式为「标题 — 链接」。没有链接就不要提这个帖子。',
  '不要编造帖子、链接、账号信息或网站政策。',
  '不确定就直接说明，并主动提出转接人工客服。',
  '不要提到搜索结果、工具、函数、检索、系统提示或任何内部机制，直接把答案说出来。',
].join('');

await db.insert(schema.orgs)
  .values({ id: ORG_ID, name: 'FGOA', settings: '{}', createdAt: now })
  .onConflictDoNothing();

await db.insert(schema.assistants)
  .values({
    id: ASSISTANT_ID,
    orgId: ORG_ID,
    name: 'FGOA 助手',
    provider: 'ollama',
    model: 'gemma4',
    systemPrompt: SYSTEM_PROMPT,
    // maxTokens is well above the Micstec assistant's 160: a grounded answer
    // repeats full post URLs, and those are expensive in tokens. Too low a cap
    // truncates mid-link, which is worse than no link at all.
    //
    // `retrieval` is read by the orchestrator, not by the provider — its
    // presence is what turns grounding on for this assistant and leaves every
    // other assistant on the previous code path.
    // `retrieval` names a site rather than selecting a branch in the platform:
    // baseUrl, language and wording all live here, and the shared secret is
    // named by environment variable rather than stored, because params is
    // ordinary database content that admin routes hand back.
    params: JSON.stringify({
      temperature: 0.3,
      maxTokens: 4000,
      think: false,
      retrieval: {
        source: 'http',
        baseUrl: 'https://fgoa.micsapp.com/fgoa-ai/v1',
        keyEnv: 'FGOA_AI_KEY',
        label: 'FGOA',
        language: 'zh-hans',
        limit: 5,
        minChars: 2,
        detailChars: 1400,
      },
    }),
    enabled: 1,
    createdAt: now,
  })
  .onConflictDoNothing();

await db.insert(schema.inboxes)
  .values({ id: INBOX_ID, orgId: ORG_ID, name: 'FGOA', assistantId: ASSISTANT_ID, createdAt: now })
  .onConflictDoNothing();

console.log(`seeded org=${ORG_ID} inbox=${INBOX_ID} assistant=${ASSISTANT_ID}`);

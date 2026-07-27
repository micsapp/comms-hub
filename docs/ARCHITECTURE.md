# Architecture — Comms Hub

Companion to [PRD.md](./PRD.md). Draft v0.1.

Design constraints driving every choice below:
- Must run on one self-hosted box (`docker compose up`) **and** scale out later without a rewrite.
- No hard dependency on any cloud AI provider.
- Conversation is the single source of truth across chat, voice, and email.

---

## 1. System overview

```
   ┌─────────────┐  ┌──────────────┐  ┌─────────────┐  ┌──────────┐
   │ Web widget  │  │ Agent/Backof │  │ Phone / SIP │  │ Email    │
   │ (embed JS)  │  │ (Next.js)    │  │             │  │ inbound  │
   └──────┬──────┘  └──────┬───────┘  └──────┬──────┘  └────┬─────┘
          │ WS/HTTP        │ WS/HTTP         │ RTP           │ SMTP
          └────────┬───────┴─────────────────┴───────────────┘
                   v
          ┌────────────────────┐        ┌───────────────────────┐
          │   API Gateway      │        │  Realtime Gateway     │
          │  (REST + auth)     │<──────>│  (WS fanout, presence)│
          └─────────┬──────────┘        └───────────┬───────────┘
                    │                               │
                    v                               │
          ┌─────────────────────────────────────────┴──────────┐
          │                  Core Services                     │
          │  Conversation │ Routing │ Identity │ Knowledge      │
          │  Assistant Orchestrator │ Voice │ Analytics         │
          └───────┬──────────────┬──────────────┬──────────────┘
                  │              │              │
          ┌───────v────┐  ┌──────v─────┐  ┌─────v──────┐
          │ Postgres   │  │ Redis      │  │ Object     │
          │ +pgvector  │  │ (queue/pub)│  │ store (S3) │
          └────────────┘  └────────────┘  └────────────┘
                  │
          ┌───────v────────────────────────────────────┐
          │        AI Provider Abstraction              │
          │ OpenAI │ Anthropic │ Gemini │ Bedrock │     │
          │ vLLM   │ Ollama    │ LM Studio             │
          │ STT: whisper/deepgram  TTS: piper/eleven   │
          └─────────────────────────────────────────────┘
```

## 2. Stack recommendation

| Layer | Choice | Why |
|---|---|---|
| Language | **TypeScript** end-to-end | One language for widget, backoffice, API; shared types via zod |
| API | **NestJS** (or Fastify if you prefer thin) | Modules map cleanly to bounded contexts; DI helps the provider abstraction |
| Backoffice | **Next.js 15** + Tailwind + shadcn/ui + TanStack Query | Fast to build a dense agent UI |
| Widget | **Preact** + vanilla CSS, bundled to < 40KB gz | Must not bloat customer pages |
| DB | **SQLite** (v1) → Postgres 16 + `pgvector` later | Zero-ops start on your own box. See §4.1 for the portability rules that keep the migration cheap. |
| Cache/queue | **Redis** (BullMQ jobs + pub/sub) | Already needed for WS fanout |
| Realtime | **Socket.IO** in-process (v1) → **Centrifugo** when you outgrow it | Don't pay the ops cost early |
| Object store | **MinIO** local / S3 in cloud | Attachments, call recordings |
| Auth | **Better Auth** or Auth.js, OIDC-ready | Agents = sessions; contacts = signed JWT visitor tokens |
| Voice media | **LiveKit** (WebRTC) + **Jambonz** or FreeSWITCH for PSTN | LiveKit Agents framework gives you the STT↔LLM↔TTS loop |
| Observability | OpenTelemetry → Grafana/Tempo/Loki | Trace a conversation end-to-end including LLM spans |
| Deploy | Docker Compose (single box) → k8s manifests later | Matches your minipc/EC2 setup |

**Alternative worth considering:** Python (FastAPI) for the AI/voice services only, with TS for
everything else. The Python AI ecosystem (whisper, VAD, embeddings, LangGraph) is deeper. A
polyglot split at the "AI Worker" boundary is clean because it talks over Redis + HTTP anyway.
Recommendation: **start all-TS; carve out a Python AI worker only if you hit a real gap.**

## 3. Services (bounded contexts)

### 3.1 Conversation Service
Owns contacts, conversations, messages, events. Every mutation emits a domain event to Redis
(`conv.message.created`, `conv.state.changed`, `conv.assigned`). This event stream is what the
realtime gateway, analytics, and webhooks all consume — no service reads another's tables.

Messages are append-only. Edits/deletes are new events referencing the original. This gives you a
free audit log and makes voice/chat unification trivial.

### 3.2 Assistant Orchestrator
The heart. Per turn:

```
inbound message
  → build context (last N msgs + rolling summary + contact attributes)
  → retrieve (pgvector hybrid: cosine + trgm keyword, RRF merge)
  → guardrail: PII redact, topic check, cost check
  → provider.chat(stream, tools)
  → tool loop (max depth 5, per-tool timeout + auth)
  → post-process: citations, escalation-trigger eval, cost accounting
  → emit tokens over WS + persist final message
```

Implemented as a small explicit state machine, **not** a big agent framework. You want to inspect
and replay every turn. Persist a `turn` record with prompt hash, model, tokens, latency, cost,
retrieved chunk IDs, tool calls — that record is what powers the AI dashboard and debugging.

### 3.3 AI Provider Abstraction
One interface, many adapters:

```ts
interface ChatProvider {
  id: string;
  chat(req: ChatRequest): AsyncIterable<ChatChunk>;   // always streaming
  capabilities: { tools: boolean; vision: boolean; json: boolean; maxContext: number };
  countTokens(msgs: Message[]): Promise<number>;
  estimateCost(usage: Usage): number;
}
interface EmbeddingProvider { embed(texts: string[]): Promise<number[][]>; dims: number; }
interface SttProvider { transcribe(audio: AsyncIterable<Buffer>): AsyncIterable<Transcript>; }
interface TtsProvider  { synthesize(text: string, voice: string): AsyncIterable<Buffer>; }
```

Config-driven registry with **fallback chains** (`ollama:llama3 → anthropic:sonnet`) and circuit
breakers. Vercel AI SDK covers most cloud providers plus Ollama out of the box — wrap it rather
than write adapters by hand, but keep the interface yours so you can swap the SDK out.

Critical: pin the embedding provider per knowledge base. Changing embedding models invalidates the
index; store `embedding_model` on every chunk and refuse mixed reads.

### 3.4 Routing / Dispatcher Service
Rule evaluation on every `conversation.needs_assignment` event. Rules are ordered, declarative
(JSON), and previewable in the admin UI ("this rule would have matched 43 conversations yesterday").
Agent capacity tracked in Redis (sorted set by current load) so least-busy assignment is O(log n).
SLA timers are BullMQ delayed jobs, cancelled on response.

### 3.5 Knowledge Service
Sources (URL crawl, git repo of markdown, uploaded files, API) → normalize → chunk (semantic,
~500 tok, 15% overlap) → embed → store. Re-index on a schedule and on webhook.
Given your md-docs setup, a **markdown-git source** is the highest-value first connector.

### 3.6 Voice Service
LiveKit room per call. Pipeline: VAD → streaming STT (partials) → orchestrator (same one as chat,
with a `voice` prompt profile enforcing short answers) → streaming TTS → track publish. Barge-in =
cancel TTS on VAD speech-start. Transcript segments write into the same `messages` table with
`channel='voice'`, so the agent UI needs zero special-casing. Recording → MinIO, retention policy
per inbox.

## 4. Data model (core tables)

```sql
orgs(id, name, settings jsonb)
users(id, org_id, email, role, ...)                    -- agents/admins
contacts(id, org_id, external_id, email, phone, name, attributes jsonb, created_at)
contact_identities(id, contact_id, kind, value)         -- merge anonymous → identified

inboxes(id, org_id, name, channel_defaults jsonb, assistant_id, sla_policy_id)
assistants(id, org_id, name, provider, model, system_prompt, params jsonb,
           tool_allowlist text[], kb_ids uuid[], version int)

conversations(id, org_id, inbox_id, contact_id, channel, state, assignee_id,
              priority, tags text[], last_activity_at, first_response_at,
              resolved_at, csat_score, attributes jsonb)
messages(id, conversation_id, author_type, author_id, body, content_parts jsonb,
         is_private bool, created_at, provider_meta jsonb)
conversation_events(id, conversation_id, type, actor, payload jsonb, created_at)

ai_turns(id, conversation_id, message_id, assistant_id, provider, model,
         prompt_tokens, completion_tokens, cost_usd, latency_ms,
         retrieved_chunk_ids uuid[], tool_calls jsonb, escalated bool, reason text)

kb_sources(id, org_id, kind, config jsonb, last_synced_at)
kb_documents(id, source_id, uri, title, hash, updated_at)
kb_chunks(id, document_id, ord, text, embedding vector(1024), embedding_model, tsv tsvector)

routing_rules(id, inbox_id, ord, conditions jsonb, action jsonb, enabled)
canned_replies(id, org_id, shortcut, body, inbox_ids uuid[])
```

### 4.1 SQLite-first portability rules

v1 runs on SQLite. These rules keep a later move to Postgres (or MySQL) a migration rather than a
rewrite. **Every one of them is a deliberate trade — do not "improve" them back to native types.**

| Concern | Rule | Why |
|---|---|---|
| Primary keys | `TEXT` holding a UUIDv4 from `crypto.randomUUID()` | No `SERIAL`/`AUTOINCREMENT` divergence; IDs generated app-side stay stable across engines |
| Timestamps | `INTEGER` epoch milliseconds, UTC | SQLite has no date type; avoids timezone semantics differing per engine |
| Booleans | `INTEGER` 0/1 | SQLite has no boolean |
| JSON blobs | `TEXT`, parsed in app layer | `jsonb` is PG-only; keep queries out of JSON so you never depend on `->>` |
| Arrays (`tags text[]`) | Junction table (`conversation_tags`) | PG arrays have no portable equivalent. Also indexes better. |
| Enums | `TEXT` + validation in zod, not DB constraints | Enum types are PG-specific and painful to alter |
| Full-text search | Behind a `SearchPort` interface — FTS5 now, `tsvector` later | The two are irreconcilable; isolate at one seam |
| Vector search | Behind a `VectorPort` — brute-force cosine now, pgvector/HNSW later | KBs under ~20k chunks don't need an index. Defer until M1. |
| Tenancy | **App-layer** `org_id` guard in a repository base class | SQLite has no RLS. Every query goes through the guard; add PG RLS on migration as defence in depth. |
| Concurrency | WAL mode, single writer, short transactions | SQLite writer lock is the real scaling ceiling |
| Migrations | Drizzle Kit, schema authored once per dialect | Drizzle generates dialect-correct DDL from near-identical schema files |

**When to move to Postgres:** sustained write concurrency (multiple agents + AI turns writing at
once), KB beyond ~20k chunks, or the first read replica for analytics. Expect that around M2.
Realistically SQLite is fine for internal micstec/caat/wetigu volume for a long while.

Indexes that matter: `conversations(org_id, state, last_activity_at)`,
`messages(conversation_id, created_at)`, HNSW on `kb_chunks.embedding`, GIN on `tsv` and `tags`.

**Multi-tenancy:** carry `org_id` on every table from day one and enforce with Postgres RLS, even
if you only ever run one org. Retrofitting tenancy is the single most expensive mistake here.

## 5. Realtime design

Two WS namespaces:
- `/widget` — authed by short-lived visitor JWT, scoped to one conversation.
- `/agent` — authed by session, subscribes to inbox channels + assigned conversations.

Redis pub/sub fans out domain events; each gateway node filters by subscription. Client keeps a
`last_event_id`; on reconnect it replays missed events from `conversation_events` — so you get
correctness without needing a durable log broker.

AI token streaming rides the same channel as `message.delta` events, so an agent watching in
copilot mode sees the same stream the user does.

## 6. Security & privacy

- Visitor tokens: short TTL, HMAC-signed, bound to conversation + origin. Never expose contact IDs.
- Per-org encryption of provider credentials (envelope encryption, key in env/KMS).
- **PII pipeline**: detect (regex + NER) → redact/tokenize before provider call → rehydrate in
  storage only. Per-inbox policy: `off | redact | block`.
- Prompt-injection defense: retrieved KB content and tool output go in clearly delimited blocks
  with instructions to treat them as data; tools requiring side effects need explicit policy
  (`auto | confirm_agent | never_for_ai`).
- Rate limits per visitor IP and per contact; cost ceiling per conversation kills the AI and
  escalates rather than burning budget.
- Full audit log; conversation retention + right-to-delete jobs.

## 7. Deployment topology

**Single box (your minipc / EC2):**
```
caddy/cloudflared → api (2 replicas) → postgres, redis, minio
                  → web (next.js)
                  → worker (bullmq: indexing, sla, webhooks)
                  → [optional] livekit + ai-voice-worker (GPU box)
                  → [optional] ollama on the 5070/4060 machine
```
Fits your existing tunnel pattern — one hostname for the app, one for the widget CDN asset.

**Scale-out:** API and realtime are stateless (state in Redis/PG) so they scale horizontally.
Postgres read replica for analytics. Voice workers scale per concurrent call and want the GPU box.

## 8. Biggest risks

| Risk | Mitigation |
|---|---|
| Scope explosion — this is 4 products in one | Ship M0 chat-only; voice is a separate milestone, gated on chat working |
| Voice latency budget | Local STT/TTS on GPU, streaming everywhere, measure per-stage from day one |
| RAG quality plateau | Instrument retrieval hit-rate early; "top unanswered questions" report drives KB work |
| Provider abstraction leaks (tool calling differs per provider) | Normalize on one tool schema; adapters translate; capability flags gate features |
| Agent UI is deceptively hard | Copy proven UX (Front/Intercom keyboard model) rather than inventing |

## 9. Suggested first slice (2 weeks, proves the spine)

1. Postgres schema for contacts/conversations/messages + org RLS.
2. `POST /conversations`, `POST /messages`, `GET /conversations/:id` + WS stream.
3. Widget: new/resume conversation, streaming render.
4. One provider adapter (Ollama, since it's free and local) behind `ChatProvider`.
5. Minimal agent view: list conversations, open one, reply, take over from AI.

If that slice feels good, everything else in this doc is additive.

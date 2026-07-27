# PRD — Comms Hub

Working name: **Comms Hub**. An open, self-hostable conversational support platform:
end users talk to an AI assistant, human agents take over when needed, and the whole thing
runs on your own hardware with any AI provider behind it.

Status: draft v0.1 — for discussion, not yet committed.

---

## 1. Problem

Existing help-desk products (Intercom, Zendesk, Freshdesk, Crisp) are strong but:

- **Vendor-locked AI.** You get their model, their prompt, their pricing. No Ollama, no private model.
- **Data leaves your network.** A hard blocker for regulated / internal-only deployments.
- **Voice is a separate product.** TTS/STT and hotline are upsells bolted on, not first-class.
- **Cost scales with seats and conversations**, not with usage.

Meanwhile rolling your own means rebuilding the boring 80%: inboxes, routing, presence,
transcripts, SLA timers, canned replies.

## 2. Goals

**G1.** End user opens a chat and gets a useful AI answer in < 3s to first token.
**G2.** Handoff to a human is seamless — same thread, full context, no "please repeat your issue".
**G3.** Any AI provider is a config change, not a code change. OpenAI, Anthropic, Gemini,
Bedrock, vLLM, Ollama — same interface.
**G4.** Agents work one screen: queue, conversation, customer context, AI suggestions.
**G5.** Voice (hotline) reuses the exact same conversation model as chat.
**G6.** Deployable via `docker compose up` on a single box; scales horizontally when needed.

### Non-goals (v1)

- Full CRM. We store a light contact record and integrate outward.
- Marketing automation / campaigns / outbound sequences.
- Ticket-first workflows (Jira-style). We're conversation-first; tickets are a projection.
- Building our own ASR/TTS models. We orchestrate existing engines.

## 3. Personas

| Persona | Needs |
|---|---|
| **End user** (customer) | Ask a question, get an answer, not repeat themselves, resume later on another device |
| **Agent** | High-throughput queue, context at a glance, AI drafts, quick canned replies |
| **Dispatcher / supervisor** | See all queues live, reassign, break SLA jams, watch agent load |
| **Admin** | Configure providers, prompts, knowledge base, business hours, routing rules |
| **Developer** | Embed widget, call API, subscribe to webhooks, write custom tools for the assistant |

## 4. Core concepts

- **Contact** — a person. Identified by anonymous visitor ID, or verified via email/phone/SSO.
- **Conversation** — a durable thread with a contact. Has state, assignee, channel, tags.
- **Message** — one utterance. Author is contact | ai | agent | system. Immutable once sent.
- **Channel** — how it arrived: web widget, email, voice, WhatsApp, Slack, API.
- **Assistant** — a configured AI persona: model + prompt + tools + knowledge scope.
- **Inbox** — a routing bucket ("Billing", "Tier 2", "Hotline"). Conversations land here; agents subscribe.
- **Handoff** — a transition of control between AI and human, recorded as a first-class event.

### Conversation state machine

```
        ┌──────────────────────────────────────────────┐
        v                                              │
   [ open ] ──ai_handles──> [ ai_active ] ──escalate──>│
        │                        │                     │
        │                        └──resolve──> [ resolved ] ──reopen──┐
        │                                          ^                  │
        └──assign──> [ agent_active ] ──resolve────┘                  │
                          │  ^                                        │
                     snooze│  │wake                                   │
                          v  │                                        │
                       [ snoozed ] ────────────────────────────────────┘
```

`ai_active` and `agent_active` can coexist in **copilot mode** — AI drafts, human sends.

## 5. Feature requirements

### 5.1 End-user chat (P0)

- Embeddable widget (single `<script>` tag), plus standalone hosted page per inbox.
- Start new conversation; list and resume prior conversations.
- Anonymous start, upgrade to identified mid-conversation without losing history.
- Streaming AI responses (token-by-token), typing indicators, read receipts.
- File/image upload; AI sees images when the model is multimodal.
- Persistence across reload and across devices once identified.
- "Talk to a human" button — always visible, always works.
- i18n: user-language detection, agent sees original + translation (P1).

### 5.2 AI assistant (P0)

- Provider-agnostic: OpenAI, Anthropic, Google, Bedrock, Azure OpenAI, vLLM, Ollama, LM Studio.
- Per-inbox assistant config: model, temperature, system prompt, tool allowlist, fallback chain.
- **RAG** over a knowledge base: markdown/PDF/HTML/site crawl → chunk → embed → retrieve, with
  citations shown to agents (and optionally to end users).
- **Tools/function calling** — declarative registry (HTTP tool, SQL tool, internal tools like
  `escalate_to_human`, `collect_contact_info`, `search_orders`). Per-tool auth and confirmation policy.
- **Guardrails**: PII redaction before provider call, topic allow/deny, max cost per conversation,
  profanity/abuse handling, hallucination hedging when retrieval scores are low.
- **Auto-escalation triggers**: low retrieval confidence, user frustration signal, explicit request,
  N turns without resolution, tool failure, high-value contact.
- **Copilot mode** for agents: suggested reply, tone rewrite, summarize thread, translate,
  "what did we tell them last time".

### 5.3 Agent workspace (P0)

- Live queue with filters (inbox, state, SLA risk, tag, assignee) and saved views.
- Three-pane conversation view: queue | thread | context sidebar (contact, prior convos,
  AI summary, KB hits, custom attributes from your systems).
- Compose: canned replies with variables, markdown, attachments, internal notes (not visible to user).
- Actions: assign, transfer, snooze, tag, resolve, merge conversations, block contact.
- Real-time collision detection ("Ann is also viewing / typing").
- Keyboard-first (`j/k` queue nav, `⌘↵` send, `/` command palette).

### 5.4 Dispatcher / supervisor (P0)

- **Live board**: all inboxes, wait times, unassigned count, agents online + current load.
- Drag-to-assign, bulk reassign, force-close, priority bump.
- **Routing engine**: rules (round-robin, least-busy, skill-based, sticky-to-last-agent,
  language match, VIP lane), business hours + holiday calendar, overflow rules.
- SLA policies per inbox (first response, next response, resolution) with breach alerts.
- Alerting to Slack/webhook/push on queue depth, SLA breach, sentiment drop.

### 5.5 Analytics dashboard (P1)

- Volume by channel/inbox/hour; CSAT; FRT/ART/resolution time percentiles.
- **AI-specific**: deflection rate, escalation rate + reasons, cost per conversation per model,
  token usage, tool call success rate, retrieval hit rate, top unanswered questions.
- Agent performance: handled, response time, CSAT, concurrent load.
- Conversation search across transcripts (full-text + semantic).
- Exportable, and queryable via API for your own BI.

### 5.6 Voice / hotline (P1)

- Inbound PSTN or SIP → STT → assistant → TTS → caller, barge-in supported.
- Warm transfer to a human agent, who sees the live transcript before picking up.
- Voicemail → transcript → conversation in the same inbox.
- Outbound callback ("we'll call you back") from a chat conversation.
- STT engines: Whisper / faster-whisper (local), Deepgram, AssemblyAI, Google.
- TTS engines: Piper / Kokoro / XTTS (local), ElevenLabs, Azure, Cartesia.
- Voice notes in chat: user records → STT → thread; agent replies → TTS → user can listen.
- Target: < 800ms round-trip perceived latency with local engines on GPU.

### 5.7 Admin (P0)

- Org / team / role management (admin, supervisor, agent, read-only), SSO via OIDC (P1).
- Provider credential vault; per-provider health check and cost caps.
- Prompt editor with versioning and **A/B test** between assistant configs.
- KB management: sources, sync schedule, re-index, per-article enable/disable.
- Audit log of every config change and every AI/human action on a conversation.

### 5.8 Platform / developer (P1)

- REST + WebSocket API, OpenAPI spec, webhooks with retries and signing.
- Custom tool registration by URL + JSON schema.
- Data residency: everything on-prem; no telemetry unless explicitly enabled.
- Import from Intercom/Zendesk transcripts.

## 6. Key flows

**New conversation w/ AI → escalation**
1. Visitor opens widget → anonymous contact created → conversation `open` in inbox `Support`.
2. Router sees inbox has an assistant → state `ai_active`.
3. Assistant retrieves KB, streams answer, calls `search_orders` tool.
4. User types "this isn't helping, get me a person".
5. Escalation trigger fires → conversation `open`, routed by rules to agent Ann.
6. Ann's queue pops; sidebar already shows AI summary + what was tried.
7. Ann replies; state `agent_active`. Same thread, no gap for the user.

**Hotline**
1. Call arrives on SIP trunk → media server bridges audio.
2. Streaming STT emits partials → assistant (voice-tuned prompt, short answers).
3. TTS streams back; barge-in cancels playback on user speech.
4. Caller asks for human → warm transfer, transcript already on agent's screen.

## 7. Success metrics

| Metric | Target (6 mo post-launch) |
|---|---|
| AI deflection rate | ≥ 50% of conversations resolved without a human |
| Time to first token | p95 < 2.5s |
| Escalation with full context (no re-ask) | ≥ 95% |
| Agent concurrent conversations | 4+ comfortably |
| Self-host install → first message | < 15 min |
| Voice round-trip latency (local GPU) | p95 < 1.2s |

## 8. Open questions

1. **Multi-tenant or single-tenant?** Changes the data model everywhere — decide before schema.
2. **Who is this for first** — your own internal use (micstec/caat/wetigu), or a product others deploy?
3. **Email channel in v1?** It's a large surface (threading, bounces, DKIM) and can wait.
4. **Voice in v1 or v2?** Biggest complexity multiplier; chat-only v1 ships far sooner.
5. **License** — MIT/Apache (adoption) vs AGPL (protects against hosted clones)?

## 9. Phasing

- **M0 (4–6 wk)** — Widget + conversations + agent inbox + one provider. No AI routing, no voice.
- **M1 (4 wk)** — Assistant abstraction, RAG, escalation, copilot.
- **M2 (4 wk)** — Dispatcher board, routing rules, SLA, dashboard.
- **M3 (6 wk)** — Voice: STT/TTS in chat, then hotline.
- **M4** — Email/WhatsApp channels, SSO, marketplace of tools.

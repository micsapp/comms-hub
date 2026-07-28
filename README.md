# Comms Hub

Self-hostable conversational support platform — end users chat with an AI assistant, human agents
take over when needed, everything runs on your own hardware with any AI provider behind it.

**Status: M0 first slice.** The spine works end to end. Not production-ready — see [Not done yet](#not-done-yet).

- [docs/PRD.md](docs/PRD.md) — product requirements, personas, milestones
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — system design, schema, portability rules

## What works today

- **Staff login** — scrypt passwords, revocable server-side sessions, four roles, admin-managed
- Anonymous visitor starts a conversation; resumes it after reload; lists past conversations
- AI answers with **token-by-token streaming** over websocket
- **Escalation to a human** on request phrase, provider error, or empty response
- Agent takes over — AI goes silent, thread and history carry over intact
- Internal notes (agent-only, never shown to the end user)
- Append-only message log + replayable per-conversation event sequence
- Every AI turn recorded (`ai_turns`: provider, model, tokens, latency, escalation reason)

## Requirements

- Node 22+ (developed on 25.9)
- No compiler needed — uses `@libsql/client`, which ships prebuilt binaries
- Optional: [Ollama](https://ollama.com) for actual AI replies

## Run it

```bash
npm install
npm run db:generate     # only after changing src/db/schema.ts
npm run db:migrate
npm run db:seed
npm run auth:admin -- --email you@example.com --password 'at-least-10-chars'
npm start
```

Then open:

| | |
|---|---|
| **Guided example** | http://localhost:3210/example |
| **Sign in** | http://localhost:3210/login |
| **Admin panel** | http://localhost:3210/admin |
| End-user chat | http://localhost:3210/widget.html |
| Agent workspace | http://localhost:3210/agent.html |
| Health + provider status | http://localhost:3210/api/health |

`/example` is the fastest way in — it puts the widget and the agent workspace side by side with a
six-step script (canned customer lines are one click each) and a live provider-health readout. Or open
the two pages yourself: type in the widget, watch it appear in the agent queue, hit **Take over from
AI**, and reply as a human.

Port 3210 rather than 3000 because this box already runs Rocket.Chat on 3000. Override with `PORT`.

### Pointing at a model

```bash
ollama serve && ollama pull gemma4        # local, free — 9.6GB, wants ~10GB VRAM
npm start
```

Or against a machine on your network — or the shared 4060 Ti box, which already has `gemma4`
and `llama3.2` pulled and is reachable over a Cloudflare tunnel:

```bash
OLLAMA_BASE_URL=https://ollama.micstec.com npm start
OLLAMA_BASE_URL=http://mics5070wsl:11434 AI_MODEL=qwen2.5 npm start
```

With no provider reachable the app still works — every AI turn escalates to the human queue
instead, which is the intended failure mode.

### Config

| Env | Default | |
|---|---|---|
| `PORT` | `3210` | |
| `DB_PATH` | `./data/comms-hub.db` | SQLite file |
| `AI_PROVIDER` | `ollama` | only adapter in this slice |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | |
| `AI_MODEL` | `gemma4` | seeds new assistants only — see below |
| `AI_HISTORY_LIMIT` | `20` | messages sent to the model |
| `ESCALATION_PHRASES` | see `src/config.ts` | comma-separated |

### Which model actually answers

`AI_MODEL` is **not** read at request time. It only supplies the default when `db:seed` creates an
assistant row. After that the model lives in `assistants.model`, per assistant, and that is what the
orchestrator uses (`src/ai/orchestrator.ts`). Changing the env var on an existing database does
nothing, and re-running `db:seed` won't fix it either — the insert is `onConflictDoNothing`.

To repoint an existing install:

```sql
UPDATE assistants SET model = 'gemma4' WHERE id = 'assistant_support';
```

Per-assistant generation settings live in `assistants.params` (JSON), spread straight into the
provider request:

| Key | Seeded | |
|---|---|---|
| `temperature` | `0.3` | |
| `maxTokens` | `160` | backstop only — see below |
| `think` | `false` | reasoning models: think before answering |

### Response length

Support replies are held to **three sentences / under 60 words**, enforced in two places: the system
prompt asks for it, and `maxTokens` is the backstop for when the model ignores the prompt. Both are
seeded in `src/db/seed.ts`. In practice replies land at 28–45 words and 31–48 completion tokens, so
the cap is not truncating — it exists to bound the damage from a runaway generation.

**Setting `maxTokens` alone does not work on a reasoning model, and fails destructively.** Models
like `gemma4` emit a `thinking` block before `content`, and `num_predict` caps the two combined. With
`maxTokens: 160` and thinking on, gemma4 spent the entire budget reasoning, returned `content: ""`
with `done_reason: "length"`, and every turn escalated to the human queue as `empty_response` — a
capped answer is not a short answer, it's *no* answer. Hence `think: false`, which routes the whole
budget to visible output. It is omitted from the request when unset, so models with no thinking mode
are unaffected (verified against `llama3.2`).

If you swap in a different model, re-check length: the numbers above are gemma4's. Watch for
`escalated = 1` rows in `ai_turns` with no `error` and no `reason` — that is the empty-response
signature, and it usually means the token budget is being eaten before the answer starts.

## Deploying

```bash
./deploy.sh com-hub.example.com --admin you@example.com
```

One idempotent script — re-running it is the supported way to roll out a change. It installs
**production dependencies only** (`npm ci --omit=dev`), so running it on a development checkout
removes your dev tooling; `npm install` puts it back. It renders the
systemd unit and nginx vhost from `deploy/*.template`, migrates the database (seeding only when
empty), sorts out DNS and TLS, and bootstraps the first admin if nobody can sign in.
`--dry-run` prints every action and changes nothing.

| Option | |
|---|---|
| `--port N` | app port, loopback only (default 3210) |
| `--ollama URL` | provider URL for the service; **inherited from the installed unit when omitted** |
| `--admin EMAIL` | create this admin if no account can log in; generates a password unless `--admin-password` |
| `--le-email` | Let's Encrypt account address |
| `--skip-tls`, `--skip-dns`, `--dry-run` | |

### DNS

Three cases, in order:

1. **The name already points here** — nothing to do.
2. **`~/.cloudflared/cert.pem` exists** — its `ARGO TUNNEL TOKEN` block decodes to a zone-scoped
   API token, which is enough to create an ordinary A record. The script checks the name is
   actually inside that token's zone before touching anything, creates it **grey-cloud**
   (`proxied: false`, required for HTTP-01), then waits for it to resolve.
3. **Neither** — it prints the exact record to add and carries on. The site works over HTTP
   immediately; re-run the script once DNS resolves and it picks up the certificate.

### TLS

`certbot --nginx --no-redirect`, so HTTP keeps working alongside HTTPS, plus the renewal timer.
Skipped automatically when DNS isn't ready yet, because HTTP-01 would only fail.

### Things it deliberately refuses to do

- **Won't overwrite a certbot-managed vhost.** Once certbot adds its TLS block, re-rendering the
  template would take the site down over HTTPS. The script warns and leaves the file alone; delete
  it by hand to regenerate.
- **Won't re-seed a database that already has data.**
- **Won't repoint a working install at `localhost:11434`.** `OLLAMA_BASE_URL` is read back from the
  installed unit unless `--ollama` is passed, so a bare re-run can't silently break AI replies.
- **Won't deploy onto a port another service holds.**

## Authentication

Staff (agents, supervisors, admins) sign in at **`/login`**. Visitors do not — the widget stays
anonymous, which is the point of the product.

### First login

Every route under `/api/admin` requires an admin session, so a fresh install has a
chicken-and-egg problem: no account has a password, and you can't create one without logging in.
The bootstrap tool talks to the database directly instead, which is the right trust boundary —
filesystem access to the DB *is* the credential:

```bash
npm run auth:admin -- --email you@example.com --name "You" --password 'at-least-10-chars'
```

Run it again for the same email to reset a lost password. It also revokes every session for that
user, so it doubles as the break-glass path.

### How it works

| | |
|---|---|
| Hashing | **scrypt** (`node:crypto`) — no native module, so the "no compiler needed" property survives |
| Stored as | `scrypt$N$r$p$salt$hash`, self-describing, so cost can be raised later without invalidating old hashes |
| Sessions | opaque 32-byte token; only its SHA-256 is stored, so a DB dump yields no usable sessions |
| Carried by | `ch_session` cookie (HttpOnly, SameSite=Lax, Secure over TLS) or `Authorization: Bearer` for scripts |
| Lifetime | 12h, sliding — renewed on use, written at most once a minute to spare SQLite's single writer |
| Revocation | server-side DELETE; a password change bumps `users.sessions_valid_from`, invalidating every older session |
| Brute force | 8 failed attempts per email+IP, then a 10-minute lockout |

Login is deliberately uninformative: unknown email, wrong password, no password set and
deactivated account all answer `invalid_credentials`, so the endpoint can't enumerate staff.

### Roles

`admin` > `supervisor` > `agent` > `readonly`. Agent APIs need `agent` or above; everything under
`/api/admin` needs `admin`. `readonly` may GET but not mutate. Deactivating a user (`isActive`)
blocks login *and* revokes their live sessions immediately.

### Managing passwords

In the admin panel: **Users → Password**. From the CLI:

```bash
./bin/chctl login you@example.com          # stores a token in ~/.config/comms-hub/token (600)
./bin/chctl users set-password <id>        # prompts twice, revokes their sessions
./bin/chctl users revoke-sessions <id>     # sign someone out everywhere
./bin/chctl logout                         # revokes server-side, not just locally
```

Users change their own password from the admin header (*change password*), which requires the
current one and signs out their other devices.

### Porting to Postgres

Auth was written to move. `sessions` and the new `users` columns use only the §4.1 portable types
(TEXT ids, INTEGER epoch-ms, INTEGER booleans), the queries are plain SELECT/INSERT/DELETE with no
SQLite-specific SQL, and scrypt hashes are portable strings. Two things are *not* database state
and will need attention when you run more than one process:

- **Login throttling** is an in-process `Map` (`src/auth/middleware.ts`) — move it to Redis
  alongside the event bus, which carries the same caveat.
- **Session purge** runs on an hourly `setInterval` per process; harmless but redundant when
  replicated, and better as a scheduled job.

## Administration

Two front ends over the same `/api/admin` routes — the panel for browsing, the CLI for
scripting. Both require an **admin** session (see [Authentication](#authentication)).

### Admin panel — `/admin`

Org switcher plus five tabs: **Users** (staff CRUD, roles admin/supervisor/agent/readonly),
**Assistants** (provider, model, system prompt, params JSON, enable/disable), **Inboxes**
(name + which assistant answers), **Conversations** (recent activity, hard delete), **Orgs**.
Overview shows counts, conversations by state, and AI turn/escalation/latency totals.

Deletes refuse to orphan rows. Removing an assistant still wired to an inbox returns
`409 still referenced by 1 inboxes` rather than breaking the foreign key. The one exception is
deleting a **user**, which unassigns their conversations first, and deleting a **conversation**,
which cascades to its messages, events, AI turns and tags — those have no meaning alone.

### `bin/chctl` — CLI and TUI

```bash
./bin/chctl users list
./bin/chctl users add --name "Ann" --email ann@example.com --role supervisor
./bin/chctl assistants update <id> --model llama3.2 --enabled false
./bin/chctl inboxes add --name Sales --id inbox_sales --assistantId <id>
./bin/chctl convs state <id> resolved
./bin/chctl convs delete <id>          # cascades
./bin/chctl tui                        # interactive menu over the same commands
```

`chctl tui` is a menu that shells back into the same subcommands — one implementation per
operation, not two. `--help` lists everything.

| Env | Default | |
|---|---|---|
| `CH_URL` | `http://127.0.0.1:3210` | loopback bypasses the nginx basic auth |
| `CH_ORG` | `org_micstec` | default org for org-scoped commands |
| `CH_USER` / `CH_PASS` | — | basic-auth creds when going through a proxy |

Also reads `~/.config/comms-hub/chctl.conf` as `KEY=value` lines. Values that look like
`true`/`false`/`null` or start with `{`/`[` are sent as JSON, so
`--params '{"maxTokens":160}'` and `--enabled false` do the right thing.

## Layout

```
src/
  ai/
    provider.ts       # the seam — ChatProvider interface
    ollama.ts         # adapter #1
    registry.ts       # provider lookup; fallback chains go here
    orchestrator.ts   # one AI turn, as an explicit inspectable sequence
  domain/
    conversations.ts  # contacts, conversations, messages, event log
    events.ts         # in-process bus (swap for Redis to run >1 process)
  db/
    schema.ts         # SQLite, following the §4.1 portability rules
  realtime/gateway.ts # /widget and /agent socket namespaces
  routes/api.ts       # REST — widget + agent
  routes/admin.ts     # REST — orgs, users, inboxes, assistants, destructive ops
  routes/auth.ts      # login, logout, me, self-service password change
  auth/
    passwords.ts      # scrypt hashing, no native deps
    sessions.ts       # opaque tokens, hashed at rest, revocable
    middleware.ts     # role gate, cookie/bearer, login throttle
public/               # widget, agent, admin + guided example (vanilla, replaced later)
bin/chctl             # CLI/TUI over the admin API
deploy.sh             # idempotent deploy: service, nginx, DNS, TLS, first admin
deploy/               # systemd + nginx templates rendered by deploy.sh
```

## Adding an AI provider

Implement `ChatProvider` (`src/ai/provider.ts`), then `registerProvider()` in `registry.ts`.
Nothing else changes — the orchestrator never learns which provider it's talking to.

## Adding a site

Assistants answer from a site's own content. Which site is configuration, not
code: implement the five-endpoint HTTP contract in
[docs/CONTENT-SOURCE.md](docs/CONTENT-SOURCE.md), put the shared secret in the
service environment, and set `retrieval` on the assistant row. Nothing in `src/`
names a particular installation, and no release is involved in adding one.

`/api/health` reports every configured site under `content`, so a missing key
shows up as a status rather than as quietly worse answers.

## Not done yet

Read this before exposing it anywhere.

- **Visitor requests are unauthenticated and unscoped.** Staff auth is done (see
  [Authentication](#authentication)), but the widget side is not: anyone holding a conversation
  UUID can read that thread via `/api/conversations/:id`, and nothing scopes a request to an org.
  Visitor tokens are the next piece.
- **No CSRF tokens.** Mitigated by `SameSite=Lax` plus JSON-only endpoints, not by a token.
- **Socket.IO is not authenticated.** The gateway still accepts any connection and any `join`,
  so realtime is a way around the REST gate for anyone who knows a conversation id.
- No RAG/knowledge base, no tool calling, no guardrails or PII redaction — all M1.
- No routing rules, SLA timers, or dispatcher board — M2.
- No voice — M3.
- UIs are throwaway vanilla JS demonstrating the API, not the real Preact widget / Next.js workspace.
- Event `seq` is read-then-write, relying on SQLite's single writer. Needs a sequence on Postgres.
- No automated test suite in the repo yet (the slice was verified end to end by hand).

# Content sources — grounding an assistant in a site

Comms Hub answers from a site's own content. Which site is **configuration, not
code**: nothing in `src/` names a particular installation.

This mirrors the provider seam. Adding a model means implementing `ChatProvider`;
adding a site means implementing the HTTP contract below and inserting one
assistant row. Neither requires touching the platform.

> Before this existed, one site was named in 48 places across four files and its
> base URL and key were process-wide singletons — a second site could not be
> configured at all.

---

## 1. Configure an assistant

Everything site-specific lives in `assistants.params.retrieval`:

```json
{
  "temperature": 0.3,
  "maxTokens": 4000,
  "think": false,
  "retrieval": {
    "source": "http",
    "baseUrl": "https://example.com/content-ai/v1",
    "keyEnv": "EXAMPLE_CONTENT_KEY",
    "label": "Example",
    "language": "en",
    "limit": 5,
    "minChars": 2,
    "detailChars": 1400,
    "timeoutMs": 4000,
    "phrases": { "...": "see §4" }
  }
}
```

An assistant with no `retrieval` key is simply ungrounded — it answers from its
system prompt, exactly as it did before any of this existed.

**The shared secret is named, never stored.** `keyEnv` is the name of an
environment variable; the platform reads `process.env[keyEnv]` at call time.
`assistants.params` is ordinary database content that admin routes hand back, and
a credential does not belong in it.

---

## 2. The HTTP contract

Five `GET` endpoints under `baseUrl`, each authenticated by the shared secret in
an `X-Content-Key` header. JSON in, JSON out.

| endpoint | query | returns |
|---|---|---|
| `/search` | `q`, `limit`, `author?`, `lang?` | `{ results: [], searchable: bool }` |
| `/post/{id}` | `chars?`, `lang?` | `{ result: {} }` |
| `/sections` | `lang?` | `{ results: [] }` |
| `/recent` | `days`, `limit`, `lang?` | `{ results: [] }` |
| `/stats` | — | `{ result: {} }` |

A result:

```json
{
  "id": "1523",
  "kind": "post",
  "title": "…",
  "url": "https://example.com/…",
  "excerpt": "plain text, no markup",
  "author": "mic",
  "section": "Films",
  "views": 25,
  "comments": 0
}
```

`kind` is `post` (a page to read) or `section` (a place containing pages). Only
`id`, `title`, `url` and `excerpt` are required; the rest sharpen answers when
present. `nid`/`tid` are accepted as aliases for `id`, and a `type` containing
"section" is read as `kind: "section"`, so a Drupal-shaped payload works unchanged.

Stats:

```json
{ "posts": 1513, "by_type": {"article": 400}, "sections": 12,
  "first_post": "2020-01-04", "latest_post": "2026-07-27",
  "top_authors": [{"author": "mic", "posts": 769}] }
```

### `searchable` — the one field worth explaining

`/search` returns `searchable: false` when the message was **never a search** —
a greeting, an acknowledgement, "are you sure". This is not the same as finding
nothing, and conflating them produced real damage: asked "你好", the assistant
apologised for finding no posts about a greeting. On `false` the platform skips
grounding entirely and lets the model just answer.

### Rules an implementation must honour

1. **Return only what an anonymous visitor could read.** This is the contract's
   load-bearing guarantee. Unpublished, access-restricted and password-gated
   content must never appear — a copilot must not be able to hand an agent
   something to paste into a public thread.
2. **Excerpts are plain text.** Strip markup *and* decode entities; a raw
   `&nbsp;` reaching a visitor is a bug that shipped once already.
3. **Fail loudly with a status code**, not with a 200 carrying an error body.
   Every non-2xx degrades the turn to ungrounded, which is the intended failure.
4. **Be quick.** The default budget is 4s and a visitor is waiting on it.

---

## 3. Reference implementation

`fgoa_query`, a Drupal 10 module, in the FGOA repository. Worth reading for the
parts that are not obvious from the contract:

- how "visible to anonymous" is enforced (`AccountSwitcher` + `accessCheck`, plus
  an explicit exclusion for password-gated pages, which do **not** go through
  node access)
- CJK query handling: stopwords, bigram terms, coverage gating
- one shared service behind both the HTTP route and the operator CLI, so the two
  cannot drift

---

## 4. Wording

The block handed to the model is written in the **site's** language, not the
platform's — an English instruction measurably pulled an 8B model's replies into
English against a Chinese corpus. Defaults are Simplified Chinese because that is
the only site running today; override per assistant:

```json
"phrases": {
  "heading": "Results from the site for “{query}”:",
  "empty": "Nothing on the site matches “{query}”. Say so; do not invent a page.",
  "sectionLabel": " (section)",
  "rules": ["Cite only the titles and links above, verbatim."],
  "carried": "The page referred to in your previous answer:",
  "statsHeading": "Site facts for “{query}”:",
  "links": "Related links:"
}
```

---

## 5. Adding a site, end to end

1. Implement the five endpoints on the site, honouring §2.
2. Put its secret in the environment of the Comms Hub service, e.g.
   `EXAMPLE_CONTENT_KEY=…` in the unit's `EnvironmentFile`. **Add it to
   `deploy/comms-hub.service.template`, not to the rendered unit** — `deploy.sh`
   re-renders that file, and a hand edit there is one deploy away from silently
   disabling retrieval.
3. Create the org, assistant and inbox, with `retrieval` as in §1.
4. Check `/api/health` — the site appears under `content` with
   `configured` and `healthy`.

No platform release is involved in any of those steps.

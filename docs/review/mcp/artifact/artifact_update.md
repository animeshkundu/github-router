# Review: `mcp__peers__artifact_update`

> Per-tool audit of the model-facing surface github-router auto-injects. One doc per injected MCP tool.
> Reviewer: meta subagent. Fill every section. Cite `file:line`. Verify claims against code, do not assert.

## 1. Identity

| Field | Value |
|---|---|
| MCP path | `mcp__peers__artifact_update` (default key; becomes `mcp__gh-router-peers__artifact_update` on a `peers` config-key collision) |
| Group / server | `peers` (serverInfo `github-router-peers`) — `ARTIFACT_GROUP` |
| Wire tool name | `artifact_update` |
| Definition | `src/lib/artifact/tools.ts:224` (factory `tool()` at `:38`, `ARTIFACT_GROUP = "peers"` at `:20`; registered via the `ARTIFACT_TOOLS` spread in `src/lib/peer-mcp-personas.ts`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`; enforced at `src/routes/mcp/handler.ts:635`) |
| Backing model / endpoint | server-side fn → `ArtifactClient.update()` (`src/lib/artifact/client.ts:309-320`) → `POST /api/artifact/<sessionId>/update` |
| Write-capable | yes (rewrites the open review's on-disk file) |

**Surface change since the previous audit of this doc.** `file` was REMOVED from the schema and `markdown`
was added, so the tool is now `html` XOR `markdown`. That mirrors two consumer decisions. (1) A review's
target is immutable: `POST /:id/update` accepts a `file` only when it canonicalizes to the file the review
was opened on (`409 TARGET_IMMUTABLE` otherwise, `src/artifact-review.js`), so an update-tool `file`
argument could only ever be a no-op or an error, and retargeting is `artifact_open`. `ArtifactClient.update`
still accepts `file` for non-tool callers, but nothing the model can pass reaches it. (2) The server also
accepts `markdown` for a markdown target and rejects a format that does not match (`400 FORMAT_MISMATCH`), so
an html-only tool left every markdown review unreachable through the panel API.

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description string (`src/lib/artifact/tools.ts:225`):

> Replaces the current Artifact review's content in place without opening a separate review. Provide EXACTLY ONE of html (raw HTML) or markdown (raw markdown), matching the open review's file type: html onto a .md review, or markdown onto an .html review, is rejected with FORMAT_MISMATCH. Content requires an already-open review, and idempotencyKey can make retries deduplicate on the server. The write is atomic (temp file + rename), so a reload can never land mid-write. The document shares artifact_create's size cap (10 MB by default); over it the call is refused with TOO_LARGE. The review's TARGET IS FIXED at open time: to review a different file, call artifact_open. Use it when revised content should replace what the human is already reviewing; use artifact_refresh instead when the file changed on disk and only needs reloading. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`objectSchema({...}, [])` at `:226-233`, `additionalProperties: false`, nothing in `required`):

| Field | Type | Description (verbatim) |
|---|---|---|
| `html` | string | "Raw HTML to write into the open review's file, then reload." |
| `markdown` | string | "Raw markdown to write into the open review's file when that file is markdown, then reload." |
| `idempotencyKey` | string | "Optional stable key so a retried update is de-duplicated by the server." |

The `html` XOR `markdown` constraint is carried by the description prose (the shared `objectSchema()` helper
has no `oneOf` support) and enforced in the handler before any request goes out: `if ((html === undefined)
=== (markdown === undefined)) throw ArtifactToolInputError("INVALID_ARGUMENT", ...)` (`:239-244`). Both
failure modes (neither, both) are covered by `tests/artifact/tools.test.ts`.

Success payload: `formatUpdateSuccess(response)` (`:486-492`) → `{ ok: true, viewUrl, version, next_step }`.

### 2b. System prompt (`--append-system-prompt`)

Not named. `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638`) does not enumerate artifact tools
by design: they exist only inside an ai-or-die tab and naming them elsewhere would advertise a tool absent
from `tools/list`.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covered by the artifact-panel directive block, which (after this change) names the loop and the verb split
(`src/lib/claude-md-injection.ts:70-78`):

> Run the `gh-artifact-review` skill for the full playbook: HTML + design conventions, the
> `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) /
> `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop, and the `data-aod-*` interactive controls.

and in the skill (`src/lib/injected-skills/artifact-review-skill.ts`, step 4):

> Reply: `mcp__peers__artifact_reply` with a concise summary of what you changed. Optionally
> `mcp__peers__artifact_update` with the revised content in place (`html`, or `markdown` when the open
> artifact is a `.md`; a mismatch is rejected), or `mcp__peers__artifact_refresh` to reload it after an
> out-of-band edit. The open review's TARGET IS FIXED: to review a different file, `mcp__peers__artifact_open`
> it (the old `artifact_update({file})` retarget is gone).

The directive names the verb only as a loop step and defers the semantics; the skill and the tool
description carry the immutable-target rule and the update-versus-refresh split. That layering is intentional
(CLAUDE.md = trigger, skill = procedure, description = contract). The checked-in repo `CLAUDE.md` makes no
artifact claim, so nothing contradicts.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** Strong. "Replaces the current Artifact review's content in place without
  opening a separate review" states the job AND its difference from `artifact_open`; "matching the open
  review's file type" plus the named `FORMAT_MISMATCH` failure gives the model a checkable precondition;
  "The review's TARGET IS FIXED at open time: to review a different file, call artifact_open" closes the loop
  the removed `file` argument used to cover, in the place a model will actually look; and the final sentence
  is a clean update-versus-refresh discriminator tied to a concrete trigger ("the file changed on disk").
- **Accuracy vs implementation.** Accurate. Content is genuinely written by the SERVER to the review's
  existing file, so "requires an already-open review" matches the server's `404 NOT_FOUND` with no review;
  `idempotencyKey` is honored (the client mints `randomUUID()` when omitted, so an unkeyed retry is NOT
  deduped, which the "Optional stable key" framing gets right); the fixed-target rule matches
  `409 TARGET_IMMUTABLE`; the format rule matches `400 FORMAT_MISMATCH`; and the update-versus-refresh split
  matches the two distinct server routes (`/update` writes, `/refresh` bumps a version and never reads
  bytes).
- **Schema minimality.** Compliant. `html`/`markdown` are the two mutually exclusive content sources (the
  second is required for parity with the server, which rejects a mismatch, so it is not redundant input);
  `idempotencyKey` is optional retry safety. No echoed-input or diagnostic-only fields, and dropping `file`
  removed the one field that could only produce a conflict.

### 3b. System-prompt coverage

- Omitted by design. No redundancy, no imperative-anchor risk (the snippet says nothing about this tool).

### 3c. CLAUDE.md coverage

- Accurate and non-redundant after the skill update: the directive keeps the trigger, the skill states both
  the immutable target and the update/refresh split explicitly.
- Not drifted: every path is built from the resolved `peersKey` and pinned by
  `tests/injected-skills.test.ts`.

### 3d. Cross-surface consistency

- description ↔ code: consistent (html XOR markdown, immutable target, idempotencyKey optional).
- description ↔ skill ↔ directive: consistent after this change (the skill previously documented
  `update({file})`, which no longer exists).
- tool ↔ server: consistent after adding `markdown`; before that, a markdown review had no valid
  `artifact_update` call at all.

## 4. Findings

- **[Suggestion]** `src/lib/artifact/tools.ts:486-493` — `formatUpdateSuccess` returns `viewUrl` and
  `version` alongside `ok` and `next_step`. `version` is diagnostic-only for the model (it never passes it
  back; `artifact_open`'s echoed `version` is equally unused), and `viewUrl` is only useful to relay to the
  human. Consider `{ ok, viewUrl, next_step }`. Shared trait of the artifact success paths; low context
  cost.
- **[Suggestion]** `src/lib/artifact/tools.ts:225` — the description says content is written "into the open
  review's file", which is true but does not say the write is atomic (tmp+rename, with the watcher echo
  suppressed). That matters to a model deciding whether it can update while the human is reading: the reload
  never shows a half-written file, so the answer is "yes". One clause would remove the doubt. Non-blocking.
- **[Suggestion]** `src/lib/artifact/tools.ts:226-233` — the html XOR markdown constraint is prose plus a
  runtime rejection rather than schema. Acceptable for an LLM caller (the `ArtifactToolInputError` message
  names the requirement precisely) and `objectSchema()` has no `oneOf` support; listed for completeness.

## 5. Verdict

Y — the fixed-target, format-matched shape is a genuine simplification, and the description routes it cleanly
against both `artifact_open` (retarget) and `artifact_refresh` (disk reload). Single most useful
(non-blocking) fix: drop `version` from the success payload, which the model never passes back.

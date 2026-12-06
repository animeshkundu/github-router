# Review: `mcp__peers__artifact_await`

> Per-tool audit of the model-facing surface github-router auto-injects. One doc per injected MCP tool.
> Reviewer: meta subagent. Fill every section. Cite `file:line`. Verify claims against code, do not assert.

> **Addendum (2026-12-06, artifact-panel hardening pass).** Read section 2c with this in mind:
> 1. `ARTIFACT_PANEL_DIRECTIVE` is now `ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers")`
>    (`src/lib/claude-md-injection.ts:70-78`) and builds every `mcp__<peersKey>__artifact_*` path from the
>    key `src/claude.ts:2044` passes in, so the `peers`-collision misroute this doc reports is FIXED.
> 2. The directive was shortened to ONE paragraph: the trigger, the create-vs-open-vs-browse placement
>    rule, and a pointer to the `gh-artifact-review` skill. The loop detail, the per-type cheatsheet, the
>    design-system rule, and the `data-aod-*` authoring rules moved into that skill. So any quote below
>    labelled "verbatim" is from the earlier two-paragraph version and no longer renders. The current text
>    is in [`../../injected-prompt/artifact-panel-directive.md`](../../injected-prompt/artifact-panel-directive.md),
>    and the skill is audited at [`../../skills/gh-artifact-review.md`](../../skills/gh-artifact-review.md).
>
> The group is still `peers`, every tool name is still correct, and the rest of the analysis holds.

> **Citation note (2026-12-06, post-hardening).** Every `file:line` in this doc was re-derived against the
> current working tree after the artifact-panel hardening pass. Constructs moved; the claims did not.

## 1. Identity

| Field | Value |
|---|---|
| MCP path | `mcp__peers__artifact_await` |
| Group / server | `peers` (serverInfo `github-router-peers`) — set by `ARTIFACT_GROUP: McpGroup = "peers"` at `src/lib/artifact/tools.ts:20`, applied at `:50` |
| Wire tool name | `artifact_await` (`src/lib/artifact/tools.ts:262`) |
| Definition | `src/lib/artifact/tools.ts:261-279` (factory `tool()` at `:38`) |
| Always-on? | gated — invisible unless in an ai-or-die tab |
| Capability gate | `capability: "artifact"` (`tools.ts:51`) → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845-849`); filtered at `tools/list` (`src/routes/mcp/handler.ts:914`) AND rejected at `tools/call` (`handler.ts:635`) |
| Backing model / endpoint | server-side fn — HTTP GET to `/api/artifact/<sessionId>/await` on the ai-or-die loopback API (`src/lib/artifact/client.ts:367-404`); no LLM |
| Write-capable | no (read/drain of human feedback; the reply verb is `artifact_reply`) |

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description (`src/lib/artifact/tools.ts:263`):

> Waits for the human's next Artifact review events and returns a typed drain containing comments, structured action-button or checkbox events, status, cursor, and next-step guidance. The caller can pass the cursor from a previous response to receive only newer events and can provide timeoutMs as the server long-hold budget. It may return an empty events list on a quiet long-hold; callers should pass the returned cursor on the next artifact_await call. Use it as the primary review-feedback drain after artifact_open or artifact_update; it supersedes artifact_poll, which is legacy comments-only. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`tools.ts:264-270`), both fields optional (`required: []`):

- `cursor` (string): "High-water cursor from the previous artifact_await response. Omit on the first call."
- `timeoutMs` (number): "Optional server long-hold budget in ms (default ~25000)."

Output (not in schema, but what the handler returns — `formatAwaitResponse` at `tools.ts:540-556`): `{ events, status, cursor, next_step }`, where `next_step` is action/comment-aware (`awaitNextStep`, `tools.ts:558-574`). Event objects carry a `kind` discriminator: `comment` (`prompt`, `text`, `selector`, optional `sourceLine`), `action` (`action`, optional `value`, `elementId`), `ended`, plus a forward-compat open `{ kind: string; id: string; ... }` (`src/lib/artifact/client.ts:132-164`).

### 2b. System prompt (`--append-system-prompt`)

ABSENT. `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) names the critics, `code`, `web`, workers, orchestrate, `stand_in`, and browser tools, but never any `artifact_*` tool and never the `artifact` group. This is by design: the artifact tools are tab-scoped (only useful when `AIORDIE_SESSION_ID` is set), and the peer-awareness snippet is unconditionally appended to the main system prompt regardless of tab context. Steering them from the always-on system prompt would name a surface that is absent in the common (non-tab) case. Coverage is instead delivered by the conditionally-injected ARTIFACT_PANEL_DIRECTIVE (see 2c), gated on the same env at `src/claude.ts:2036-2045`.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covered by the **artifact-panel directive** block (`ARTIFACT_PANEL_DIRECTIVE`, `src/lib/claude-md-injection.ts:70-78`), prepended to the mirrored CLAUDE.md only inside an ai-or-die tab (`src/claude.ts:2043-2051`, gated on `artifactToolsEnabled()`). The directive does not restate the drain semantics; it names this tool in the loop sentence and sends the model to the skill for the detail:

> Run the `gh-artifact-review` skill for the full playbook: HTML + design conventions, the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop, and the `data-aod-*` interactive controls.

Prefix check: the directive builds `mcp__<peersKey>__artifact_*` from the injected key and the code sets the group to `peers` (`tools.ts:20`), so under the default launch the paths agree, and they follow a `peers` collision instead of drifting. The `comment`/`action` event vocabulary the tool returns matches the `ArtifactCommentEvent`/`ArtifactActionEvent` `kind`s in `client.ts:138-155`, and those are exactly what the skill's step 3 enumerates.

Checked-in repo `CLAUDE.md` (project root): does NOT document the artifact tools at all (grep for `artifact`/`ai-or-die`/`aiordie` hits only unrelated build-"artifacts" prose at line 105 and the orchestrate `attest_step` design bullet). This is consistent, because the artifact surface is a per-launch mirror injection, not a checked-in project fact.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal**: Strong. "Waits for the human's next Artifact review events and returns a typed drain containing comments, structured action-button or checkbox events, status, cursor, and next-step guidance" tells the model both WHAT it gets and WHY it differs from the legacy poll. "it supersedes artifact_poll, which is legacy comments-only" is an explicit when-NOT-to-use-the-other signal. "Only works inside an ai-or-die tab-backed Claude session" sets the precondition. The multi-turn loop shape is now stated in the description itself: "It may return an empty events list on a quiet long-hold; callers should pass the returned cursor on the next artifact_await call." The `cursor` field description ("High-water cursor from the previous artifact_await response. Omit on the first call.") reinforces it, and the runtime `next_step` restates it (`awaitNextStep`, `tools.ts:562-564`).
- **Accuracy vs implementation**: Accurate. The `~25000` default matches `AWAIT_DEFAULT_TIMEOUT_MS = 25_000` (`client.ts:179-190`). "return them with a cursor" matches `formatAwaitResponse` echoing `response.cursor` (`tools.ts:553`). "typed drain" matches the `ArtifactEvent` union (`client.ts:160-164`). The event vocabulary (comment/action) matches the emitted `kind`s.
- **Schema minimality**: Clean. Both fields (`cursor`, `timeoutMs`) are model-tunable and actionable — `cursor` threads the drain loop, `timeoutMs` tunes the long-hold budget. No echoed-input or diagnostic-only fields. Per the "ruthlessly minimal MCP tool surface" principle this passes. The returned envelope is likewise minimal: `events` (the payload), `cursor` (thread into next call), `status` (loop-termination signal via `ended`), and `next_step` (the actionable steer) — no diagnostic noise forwarded.

### 3b. System-prompt coverage

- **Named or omitted?** Omitted from `buildPeerAwarenessSnippet`, by design (2b). The tab-conditional ARTIFACT_PANEL_DIRECTIVE is the correct injection point, and it IS gated on the same env trio as the tool itself (`src/claude.ts:2043`, `mcp-capabilities.ts:845`), so the model is never told to use a tool that isn't served. Not a gap.
- **Framing-constraint compliance**: N/A for the system-prompt snippet (tool is absent there). The directive text in CLAUDE.md is prescriptive by design (it is an operating directive, not a tool `description`), so the persona-description framing constraints pinned by `tests/peer-mcp-personas.test.ts` do not apply to it.

### 3c. CLAUDE.md coverage

- **Accurate, non-redundant, not drifted?** Yes. The directive's description of `artifact_await` (drain feedback, pass back cursor each call, typed comment/action events) matches the handler and client exactly. `artifact_poll` correctly labeled "frozen legacy alias (comments only)", matching its `tools.ts:320-321` description and the frozen `poll()` in `client.ts:447-459`.
- **Injected block vs checked-in root CLAUDE.md consistency**: The root CLAUDE.md is silent on artifact tools (correct — mirror-only surface). No contradiction.

### 3d. Cross-surface consistency

Description ↔ CLAUDE.md ↔ code all agree on: the `peers` group prefix, the cursor pass-back loop, the comment/action typed-event vocabulary, the ~25s default, and the supersedes-poll relationship. The one drift is confined to a code doc-comment, not the model-facing surface (see Findings).

## 4. Findings

- **[Suggestion, RESOLVED]** `src/lib/peer-mcp-personas.ts:1580-1584` — the `capability` doc-comment used to describe the `"artifact"` gate as covering "artifact_open / artifact_poll / artifact_reply", naming the FROZEN legacy `artifact_poll` and omitting `artifact_await`. It now reads "the artifact_* review tools, e.g. artifact_open / artifact_await / artifact_update / artifact_reply", so it is both current and explicitly non-exhaustive. Internal comment only, no model-facing change.

- **[Suggestion, RESOLVED]** `src/lib/artifact/tools.ts:263` (description) — the description did not state that `events` can be empty on a long-hold timeout and that the correct response is to re-call with the same cursor. It now says "It may return an empty events list on a quiet long-hold; callers should pass the returned cursor on the next artifact_await call." The runtime `next_step` still restates it ("No feedback yet. Call artifact_await again, passing the returned cursor.", `tools.ts:563`), so the static description and the runtime steer agree.

No Critical or Important findings. The prefix-mismatch risk the brief flagged does not exist: the tool's group is `peers`, matching the directive's hardcoded `mcp__peers__artifact_*`.

## 5. Verdict

Y — the injected surface is correct, minimal, consistent, and well-routed. Group prefix is `peers` on both the code and the directive (no mismatch), the schema is fully actionable, and the tab-conditional CLAUDE.md directive is the right (and correctly env-gated) coverage vehicle given the tool's absence from the always-on system prompt. Single most useful fix: refresh the stale `peer-mcp-personas.ts:736` capability comment to name `artifact_await` instead of the legacy `artifact_poll`.

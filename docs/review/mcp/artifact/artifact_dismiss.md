# Review: `mcp__peers__artifact_dismiss`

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
| MCP path | `mcp__peers__artifact_dismiss` |
| Group / server | `peers` (`ARTIFACT_GROUP` = `"peers"`, `src/lib/artifact/tools.ts:20`) |
| Wire tool name | `artifact_dismiss` (`src/lib/artifact/tools.ts:281`) |
| Definition | `src/lib/artifact/tools.ts:280-289` (factory `tool()` at `:38`) |
| Always-on? | gated by capability `"artifact"` |
| Capability gate | `"artifact"` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845-849`) |
| Backing model / endpoint | server-side fn (HTTP POST to the ai-or-die tab API; `ArtifactClient.dismiss` → `POST /dismiss`, `src/lib/artifact/client.ts:357-365`) |
| Write-capable | no (idempotent panel-visibility toggle; no workspace/file write) |

Group prefix cross-check (the brief's Critical flag): the ARTIFACT_PANEL_DIRECTIVE builds `mcp__<peersKey>__artifact_*` (`src/lib/claude-md-injection.ts:70-78`). The code registers the artifact tools under `ARTIFACT_GROUP = "peers"` (`src/lib/artifact/tools.ts:20`, `:50`) and spreads `ARTIFACT_TOOLS` into the peers surface (`src/lib/peer-mcp-personas.ts:3399`). **Prefix matches — no mismatch.**

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description (`src/lib/artifact/tools.ts:282`):

> Hides the ai-or-die Artifact panel UI while keeping the current review alive. The tool takes no inputs and returns a minimal success signal plus next-step guidance for reopening or awaiting later feedback. Use it when the panel should get out of the way but queued feedback should remain preserved, the channel should stay open, and the review should be re-openable. Do not use it when the review loop is finished; use artifact_end to close the review instead. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`src/lib/artifact/tools.ts:283`): `objectSchema({}, [])` — no properties, empty `required`, `additionalProperties: false`. **Zero input fields.**

Handler-synthesized output (`src/lib/artifact/tools.ts:284-288` + `formatDismissSuccess` at `:510`): on success returns `ok({ ...response, ok: true, next_step: "The panel is hidden but the review is still live. Re-open the artifact or call artifact_await when ready." })`; the server response is `ArtifactSimpleResponse` = `{ ok: boolean, [key: string]: unknown }` (`src/lib/artifact/client.ts:112-115`). When the env trio is absent, returns `missingEnvResult()` (`isError: true`, code `NOT_IN_AIORDIE_TAB`, `src/lib/artifact/tools.ts:668`).

### 2b. System prompt (`--append-system-prompt`)

**Absent by design.** `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) names no artifact tool — not `artifact_dismiss`, not the group, nothing. Verified by reading the full function body: paragraph 1 covers the peer critics under `mcp__peers__*`, paragraph 2 covers search/workers/orchestrate/web/stand_in/browser; no artifact clause.

This is correct: `artifactToolsEnabled()` is env-gated (`AIORDIE_*`), not catalog-gated, and the awareness snippet is built without that signal. Artifact coverage is delivered instead through the ARTIFACT_PANEL_DIRECTIVE, which reaches BOTH the mirrored CLAUDE.md and (per the user's global CLAUDE.md) the operating context — see 2c.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covering block: **artifact-panel directive** (`ARTIFACT_PANEL_DIRECTIVE`, `src/lib/claude-md-injection.ts:70-78`), prepended to the mirrored CLAUDE.md by `prependArtifactPanelDirectiveToMirroredClaudeMd()` (`:1753`), fired only when `artifactToolsEnabled()` holds (`src/claude.ts:2043`), so the injection condition IS the tool's runtime gate.

The directive no longer names `artifact_dismiss`. It carries the trigger, the create-vs-open-vs-browse placement rule, and the loop pointer (`:73-77`), and hands the dismiss-vs-end split to the tool descriptions and the `gh-artifact-review` skill (step 5: "Use `mcp__peers__artifact_dismiss` to hide the panel while keeping the review alive (queued feedback preserved) if the user wants it out of the way without ending"). The split is therefore carried by the surfaces the model reads at the moment it decides, not by the always-present directive.

Checked-in repo `CLAUDE.md` (project root): **does not document the artifact tools at all**; the two "artifact" hits (`CLAUDE.md:105`, `:161`) are unrelated (build-artifact / workflow-artifact prose). Expected: the artifact suite is ai-or-die-tab-scoped tooling, not a core proxy feature, so its documentation lives in the injected directive plus the `gh-artifact-review` skill, not the repo CLAUDE.md.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** Strong. The description states the effect ("Hides the ai-or-die Artifact panel UI"), the invariant that makes it distinct ("while keeping the current review alive"), and three concrete guarantees ("queued feedback should remain preserved, the channel should stay open, and the review should be re-openable"). It then carries the contrast explicitly: "Do not use it when the review loop is finished; use artifact_end to close the review instead." So a model reading only this tool's row learns dismiss vs end without needing the directive. The `next_step` reinforces the re-entry path ("Re-open the artifact or call artifact_await when ready").
- **Accuracy vs implementation.** Accurate. "Keeping the review alive / channel open / re-openable" matches the server contract (`POST /dismiss` returns `ArtifactSimpleResponse`; no teardown, distinct from `end`'s `POST /end`). The env-gate sentence ("Only works inside an ai-or-die tab-backed Claude session") matches `readArtifactEnv()` + `missingEnvResult()` behavior. No model id, default, or version to go stale (server-side fn).
- **Schema minimality.** Optimal — zero input fields (`objectSchema({}, [])`). Nothing echoed, nothing diagnostic. There is no tunable knob a dismiss could accept, and none is offered. Fully compliant with the ruthlessly-minimal principle.

### 3b. System-prompt coverage

- **Omitted — by design, not a gap.** The snippet is built without the `AIORDIE_*` signal, so naming an env-gated tab-only tool there would risk advertising a tool absent from `tools/list` in the common (non-tab) case. Coverage is correctly relocated to the tab-conditional CLAUDE.md directive.
- **Non-redundant.** Since it is absent from the system prompt, there is no duplication to assess against the description.
- **Framing-constraint compliance.** N/A for the system prompt (not named). The current CLAUDE.md directive does not mention dismiss at all; it points at the `gh-artifact-review` skill, whose step 5 sentence is descriptive ("Use `mcp__peers__artifact_dismiss` to hide the panel while keeping the review alive"), not an imperative anchor, and carries no hedges or attribution.

### 3c. CLAUDE.md coverage

- **Accurate, non-drifted.** The directive text ("hide the panel while keeping the review alive") is a faithful one-line paraphrase of the tool description and the server semantics. The injection gate (`AIORDIE_SESSION_ID`, `src/claude.ts:2037`) matches the tool gate (`artifactToolsEnabled()` checks `AIORDIE_BASE_URL`/`TOKEN`/`SESSION_ID`), so the directive never appears without the tool being live, and vice versa.
- **Injected block vs checked-in root CLAUDE.md.** No conflict: the root repo CLAUDE.md is silent on the artifact suite, so the injected directive is the sole documentation surface. Consistent.

### 3d. Cross-surface consistency

No contradictions. Description ↔ CLAUDE.md directive ↔ code all agree: dismiss hides UI, preserves feedback, keeps the channel open, is re-openable, and is env-gated to an ai-or-die tab. The dismiss-vs-end distinction is coherent across every surface (dismiss = hide-but-alive; end = close-the-loop-when-done). Group prefix `mcp__peers__` is consistent between the directive and the code registration.

## 4. Findings

- **[Suggestion, RETRACTED]** an earlier revision of this doc claimed `dismiss()` inherited `TRANSIENT_RETRIES = 2` while the client comment groups dismiss with the zero-retry single-shot ops. That was wrong: `dismiss()` calls `this.requestOnce(...)` directly (`src/lib/artifact/client.ts:358-365`), and `requestOnce` has no retry loop at all (`:488-499`) — only `withRetry` retries. The comment at `client.ts:184-186` is accurate, and the handler at `tools.ts:287` is a single-shot pass-through. No defect, no breadcrumb needed.

No Critical, Important, or surface-level Suggestion findings. The prefix Critical the brief asked to rule out is confirmed absent (peers matches peers).

## 5. Verdict

**Yes** — the injected surface for `artifact_dismiss` is correct, minimal (zero args), consistent across description / CLAUDE.md / code, and well-routed with a clear dismiss-vs-end distinction. No fix required; the single (out-of-scope) note is a client-layer comment/retry mismatch, not a model-facing issue.

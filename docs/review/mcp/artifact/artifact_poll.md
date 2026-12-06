# Review: `mcp__peers__artifact_poll`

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
| MCP path | `mcp__peers__artifact_poll` |
| Group / server | `peers` (serverInfo `github-router-peers`) |
| Wire tool name | `artifact_poll` |
| Definition | `src/lib/artifact/tools.ts:319` (factory `tool()` at `:38`, `ARTIFACT_TOOLS` frozen array at `:68`) |
| Always-on? | gated by `artifactToolsEnabled()` (ai-or-die tab env trio) |
| Capability gate | `"artifact"` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`); list-time filter `src/routes/mcp/handler.ts:914`, call-time reject `:635` |
| Backing model / endpoint | server-side fn (ai-or-die HTTP relay via `ArtifactClient.poll`; no LLM) |
| Write-capable | no (read/drain only) |

Group note (the flag the brief asked to confirm): `ARTIFACT_GROUP: McpGroup = "peers"` at `src/lib/artifact/tools.ts:20`, and `GROUP_META.peers` is `{ preferredKey: "peers", serverInfoName: "github-router-peers" }` at `src/lib/peer-mcp-personas.ts:178`. The `ARTIFACT_PANEL_DIRECTIVE` builds `mcp__<peersKey>__artifact_*` from the key the caller injects (`src/lib/claude-md-injection.ts:70-78`), defaulting to `peers`. **These agree — there is NO prefix mismatch.** The artifact tools genuinely live under the `peers` server, so the hardcoded `mcp__peers__` prefix in the directive is correct, not a bug. (Worth a design note: co-locating human-review tools with the peer *critic* tools under one `peers` server is a category blur, but it is internally consistent, so not a finding here.)

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description string (`src/lib/artifact/tools.ts:321`):

> Provides the frozen legacy polling path for Artifact review feedback. The caller may provide timeoutMs as an advisory per-call budget, and the tool returns the old comments-only payload with status, prompts, and next-step guidance rather than typed action events or a cursor. Use it only for compatibility with older clients or flows that still require the old payload shape. New callers should use artifact_await instead because it returns typed comments and structured action-button or checkbox events. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`:322-327`, `objectSchema({...}, [])` — no required fields):

- `timeoutMs` (number) — "Optional per-call budget hint in ms (advisory)."

Output (server-side, not in `tools/list` but part of the model-facing contract; `formatPollResponse` at `:476`): `status`, `prompts`, `layout_warnings`, `dom_snapshot`, `next_step`. The `next_step` on a waiting poll is `"No human feedback is ready yet. Call artifact_poll again."` (`:454`, `:578`), and on ready feedback `"Apply the human Artifact review feedback, then call artifact_reply with a concise summary."` (`:579`).

### 2b. System prompt (`--append-system-prompt`)

**Not named in `buildPeerAwarenessSnippet`.** That builder (`src/lib/peer-mcp-personas.ts:638-987`) enumerates the `peers` critics (`codex_critic`, `codex_reviewer`, `gemini_*`, `opus_critic`) and the `search` / `workers` / `orchestrate` / `decide` / `browser` tools, but names **no** artifact tool at all — neither `artifact_poll` nor `artifact_await`, and not even the group in an artifact sense. This is correct by design: the awareness snippet is capability inventory for the always-available/critic surface, whereas the artifact tools are tab-scoped and are steered by a separate injection.

The artifact surface reaches the system prompt only via the **`ARTIFACT_PANEL_DIRECTIVE`**, prepended to the mirrored CLAUDE.md (`src/claude.ts:2044`, gated on the ai-or-die tab). Its one clause on this tool (`src/lib/claude-md-injection.ts:77`), verbatim:

> `mcp__peers__artifact_poll` is a frozen legacy alias (comments only).

That directive is NOT pushed through `--append-system-prompt` (only `OPERATING_DEFAULTS_DIRECTIVE` + the peer-awareness snippet ride that arg — `src/claude.ts:1084-1088`); it is a CLAUDE.md-only injection. So the sole model-facing mention of `artifact_poll` outside its own `description` is this one CLAUDE.md sentence plus the `gh-artifact-review` skill.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covering block: **artifact-panel directive** (`ARTIFACT_MARKER_OPEN`/`_CLOSE` fence, `src/lib/claude-md-injection.ts:51-53`, prepended at `:1753`). The directive does not name `artifact_poll`; it points at the skill for the loop (`:77`). The frozen-legacy note therefore lives in exactly two model-facing places: the tool description (which opens with the legacy framing and says to use `artifact_await` instead) and the skill:

> ### `artifact_poll` (frozen legacy)
> `mcp__peers__artifact_poll` still resolves for back-compat but returns the OLD payload (human comments only, no structured actions). Prefer `artifact_await`.

**Checked-in repo root `CLAUDE.md`**: no artifact directive; a grep for `artifact_poll` / `mcp__peers__artifact` returns no matches. The directive is injected-only, so there is nothing in the repo root to drift against.

Description, skill, and the `artifact_await` supersession clause all agree: frozen alias, comments-only, prefer `artifact_await`.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal**: Excellent for a deprecated tool. The first word `FROZEN` and the explicit `New callers should use artifact_await instead because it returns typed comments and structured action-button or checkbox events` give a clean when-NOT-to-use signal and name the capability delta. "Use it only for compatibility with older clients or flows that still require the old payload shape" then bounds when it IS correct. A fresh agent reading only `tools/list` is correctly steered away.
- **Accuracy vs implementation**: Accurate. It truly returns the old poll payload (`ArtifactPollResponse` via `client.poll`, `:452`, shaped by `formatPollResponse` `:476`) with no `events`/`cursor` typed-drain fields (those exist only in `artifact_await`, `:122-135`). "legacy comments-only" matches — the poll path has no `action`/`comment` `kind` discrimination that `artifact_await` has (`awaitNextStep` `:558-574`). The "Only works inside an ai-or-die tab-backed Claude session" clause matches the `artifactToolsEnabled()` gate and the `missingEnvResult()` fallback (`:668`).
- **Schema minimality**: Compliant. One optional field, `timeoutMs`, described as "advisory". It IS honored — `pollUntilReady` clamps it internally (`:440-445`) — so it is model-tunable, not a diagnostic echo. No `additionalProperties`, `required: []`. Nothing to cut in the schema itself.

### 3b. System-prompt coverage

- **Named or omitted?** Omitted from `buildPeerAwarenessSnippet` — by design (that snippet is the critic/always-on inventory, not the tab-scoped artifact surface). Not a gap.
- **Accurate & non-redundant**: The one artifact-panel-directive sentence that names it is accurate and terse. It does not restate the description; it just flags the alias as legacy inside the workflow paragraph, which is the right altitude.
- **Framing-constraint compliance**: The directive is prose steer, not a persona `baseInstructions`, so the "no imperatives / no anchors" persona rules (pinned by `tests/peer-mcp-personas.test.ts`) do not apply to it. The clause is a plain factual statement ("is a frozen legacy alias"), no imperative disguised as description.

### 3c. CLAUDE.md coverage

- **Accurate, non-drifted**: Yes — the CLAUDE.md directive, the skill's "frozen legacy" section, and the tool's own `description` all say the same three things (frozen, comments-only, prefer `artifact_await`). Triple-consistent.
- **Injected vs checked-in root**: The root repo `CLAUDE.md` intentionally omits the artifact directive (tab-scoped), so there is no injected-vs-checked-in contradiction to reconcile.

### 3d. Cross-surface consistency

Fully consistent across `description` ↔ CLAUDE.md directive ↔ `gh-artifact-review` skill ↔ code behavior. Group prefix `mcp__peers__` is correct on every surface. No stale model id (there is no model), no wrong default, no gate mismatch.

## 4. Findings

- **[Suggestion]** `src/lib/artifact/tools.ts:576-580`, `:430-455` — the poll `next_step` tells the model to "Call `artifact_poll` again." For a tool the same session's description flags as FROZEN and superseded, the self-referential retry instruction gently re-anchors the model on the deprecated tool instead of nudging it toward `artifact_await`. Fix: change the waiting `next_step` to steer forward, e.g. "No human feedback is ready yet. Prefer `artifact_await` (typed drain); if continuing on the legacy path, call `artifact_poll` again." Non-blocking — a caller already on `artifact_poll` is a legacy/BYO client, and the description already carries the primary steer.

- **[Suggestion]** Surface-minimality of keeping the deprecated alias listed at all. `artifact_poll` still occupies a `tools/list` slot next to `artifact_await` whenever the artifact gate is on (`ARTIFACT_TOOLS` unconditionally includes it, `:68-69`). This is defensible: it exists for **back-compat with BYO/older clients** that only speak the poll payload (the skill says it "still resolves for back-compat", `artifact-review-skill.ts:65`), and its `description` does the one thing a well-behaved deprecated alias must do — actively route new agents to the successor. The cost is ~35 tokens of always-present list surface inside an already tab-scoped, rarely-broad context. Verdict: **justified to keep, and the description steers correctly.** Only revisit (drop the alias, or hide it behind an opt-in env) once telemetry shows no client depends on the poll payload. No change required now.

- **[Suggestion]** `docs/copilot-compat-matrix.md` / probe coverage — the artifact tools relay to ai-or-die (not Copilot), so the compat-probe rule does not apply; noted only to preempt a false "missing probe" flag on a later sweep. No action.

No Critical (prefix matches — the brief's escalation condition does not trigger) and no Important findings.

## 5. Verdict

**Y.** The injected surface for `artifact_poll` is correct, group-consistent (`mcp__peers__` matches the real `peers` server everywhere), minimal, and well-routed: the `description`, CLAUDE.md directive, and skill all mark it FROZEN and point new agents to `artifact_await`. Single most useful (non-blocking) fix: make the poll `next_step` steer forward to `artifact_await` instead of re-suggesting `artifact_poll`, so the tool's own runtime output stops re-anchoring the model on the deprecated path.

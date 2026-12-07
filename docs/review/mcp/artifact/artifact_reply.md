# Review: `mcp__peers__artifact_reply`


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
> Per-tool audit of the model-facing surface github-router auto-injects.
> Reviewer: meta subagent. Verified against code; every claim cites `file:line`.

> **Citation note (2026-12-06, post-hardening).** Every `file:line` in this doc was re-derived against the
> current working tree after the artifact-panel hardening pass. Constructs moved; the claims did not.

## 1. Identity

| Field | Value |
|---|---|
| MCP path | `mcp__peers__artifact_reply` |
| Group / server | `peers` (serverInfo `github-router-peers`) |
| Wire tool name | `artifact_reply` |
| Definition | `src/lib/artifact/tools.ts:291-306` (factory `tool()` at `:38-66`) |
| Always-on? | gated |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845-849`); list-time filter `src/routes/mcp/handler.ts:914`, call-time reject `src/routes/mcp/handler.ts:635` |
| Backing model / endpoint | server-side fn — POSTs `/agent-reply` to the ai-or-die tab HTTP API (`src/lib/artifact/client.ts:406-416`); no model call |
| Write-capable | yes — renders a chat bubble in the human review panel (single-shot, not retried, to avoid duplicate bubbles: `client.ts:184-186`) |

The group is `peers`: the factory hardcodes `const ARTIFACT_GROUP: McpGroup = "peers"` (`tools.ts:20`) and every tool sets `group: ARTIFACT_GROUP` (`tools.ts:50`). Registered into the surface via `...ARTIFACT_TOOLS` (`peer-mcp-personas.ts:3399`).

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description (`tools.ts:293`):

> Sends the agent's reply back to the ai-or-die Artifact review panel after applying or responding to human feedback. The caller provides the reply text, and the tool returns a minimal success signal plus next-step guidance for either continuing the review loop or moving on. Use it to acknowledge what changed, answer a reviewer question, or summarize how feedback was handled after artifact_await returns events. Do not use it to replace panel content, wait for more feedback, hide the UI, or close the review. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`tools.ts:294-299`) — one required field:

- `text` (string, required): "Agent reply text to deliver to the human Artifact review panel."

Schema is `additionalProperties:false`, `required:["text"]` (`objectSchema` at `tools.ts:785`). `requiredString` rejects a missing/empty/non-string `text` with an `INVALID_ARGUMENT` `ArtifactToolInputError` (`tools.ts:592-601`).

Success output (not schema-declared, returned by the handler at `tools.ts:304-305`): the server response spread, plus `ok:true` and `next_step:"Wait for further human review, or continue if the review loop is complete."` The server response type is an open bag `ArtifactAgentReplyResponse { [key: string]: unknown }` (`client.ts:175-177`) with no known fields.

### 2b. System prompt (`--append-system-prompt`)

ABSENT. `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) names the critics, `code`/`web`, workers, orchestrate, `stand_in`, and browser tools, but never any `artifact_*` tool. A grep for `artifact_reply|artifact_open|artifact_await|artifact_poll|artifact_` across the whole file returns exactly one hit, `:1580-1584`, which is a doc-comment on the `NonPersonaMcpTool.capability` field ("the artifact_* review tools, e.g. artifact_open / artifact_await / artifact_update / artifact_reply"), not snippet text. So the peer-awareness system-prompt block does not mention this tool at all — not the tool, not even the `peers` group in an artifact context.

Coverage instead comes from a SEPARATE injected block, `ARTIFACT_PANEL_DIRECTIVE` (`src/lib/claude-md-injection.ts:70-78`), which is prepended to the mirrored CLAUDE.md only (see 2c) — it is NOT part of `--append-system-prompt`. The clause that names this tool (`claude-md-injection.ts:70-78`):

> Run the `gh-artifact-review` skill for the full playbook: HTML + design conventions, the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop, and the `data-aod-*` interactive controls.

Prefix used: `mcp__peers__artifact_reply`. This MATCHES the code's group (`peers`). No prefix mismatch.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covering block: the artifact-panel directive, injected by `prependArtifactPanelDirectiveToMirroredClaudeMd` (`claude-md-injection.ts:1753`) under its own marker fence (`ARTIFACT_MARKER_OPEN/CLOSE`, `:51-53`), gated by the caller on `artifactToolsEnabled()` (`src/claude.ts:2043`). `artifact_reply` appears in the directive's loop sentence (`:77`), between `artifact_update` and `artifact_end`:

> Run the `gh-artifact-review` skill for the full playbook: ... the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop ...

The checked-in repo `CLAUDE.md` (project root) has NO artifact/ai-or-die directive; a grep for `artifact_reply|artifact panel|ai-or-die|artifact_*` returns no matches. The artifact panel is a launch-time-injected surface, not documented in the repo's own CLAUDE.md, which is consistent (the panel only exists inside an ai-or-die tab).

The fuller playbook is deferred to the `gh-artifact-review` skill (named at `claude-md-injection.ts:77`).

## 3. Assessment

### 3a. Description quality

- **Clarity & routing.** Good. "Sends the agent's reply back to the ai-or-die Artifact review panel after applying or responding to human feedback" places the tool correctly in the loop (it is the agent→human turn after `artifact_await`). "Use it to acknowledge what changed, answer a reviewer question, or summarize how feedback was handled" gives three concrete triggers, and "Do not use it to replace panel content, wait for more feedback, hide the UI, or close the review" disambiguates it from `artifact_update`, `artifact_await`, `artifact_dismiss`, and `artifact_end` in one clause. The "Only works inside an ai-or-die tab-backed Claude session" tail is the when-NOT signal and matches the gate exactly (`artifactToolsEnabled()` requires the env trio). When the gate is off the tool is absent from `tools/list` (`handler.ts:343`) and rejected at `tools/call` (`handler.ts:983-993`); a direct handler call with no env returns a friendly `NOT_IN_AIORDIE_TAB` isError (`tools.ts:300-302`, `missingEnvResult` at `:668-676`) — so the description's constraint is enforced three ways.
- **Accuracy vs implementation.** No stale facts. No model id or default to drift (server-side fn, not a persona). The single-shot no-retry behavior (`client.ts:405-416`, `requestOnce` at `:488-499`) is an internal correctness property the model need not know, and the description correctly omits it.
- **Schema minimality.** Passes the ruthlessly-minimal bar. Exactly one input field, `text`, which is required to call the tool. No echoed inputs. The success output adds `ok:true` and a `next_step` string — `next_step` is actionable routing the model uses next call, consistent with the sibling artifact tools' pattern, so it earns its place. The `...response` spread of the open `ArtifactAgentReplyResponse` bag is the one soft spot (see Findings): the server response has no declared fields, so whatever the ai-or-die server returns is passed through to the model unfiltered — a diagnostic-only field could leak into context. Today the type is empty so there is nothing to leak, but it is not defensively trimmed the way persona/`code` outputs are.

### 3b. System-prompt coverage

- **Omitted by design.** `artifact_reply` (and the whole artifact suite) is intentionally NOT in `buildPeerAwarenessSnippet`. The awareness snippet is the always-on peer/worker/search inventory; the artifact tools are tab-conditional and get their own tab-gated directive (`ARTIFACT_PANEL_DIRECTIVE`) instead. This is the right split: naming a tab-only tool in the always-present system prompt would advertise a capability that is absent in most sessions.
- **Non-redundant.** Because it is absent from the snippet, there is no snippet↔description redundancy to assess.
- **Framing compliance.** The directive that does cover it (`claude-md-injection.ts:70-78`) uses soft steer language ("Default to ...", "Skip the panel only for trivial one-line answers") and names `artifact_reply` inside a workflow sentence, not as an imperative anchor. Consistent with the framing-constraint intent.

### 3c. CLAUDE.md coverage

- **Accurate, not drifted.** The mirrored directive's `mcp__peers__artifact_reply` reference agrees with the code's `peers` group. The loop it describes (open → await → revise → reply → end) matches the actual tool set and their handlers' `next_step` chaining.
- **Injected vs checked-in consistency.** The checked-in repo CLAUDE.md has no artifact section, which is correct (tab-only surface). No contradiction.

### 3d. Cross-surface consistency

No contradictions. Group `peers` is consistent across code (`tools.ts:20`, `:50`), the mirrored directive (`claude-md-injection.ts:70-78`), and the docs (`docs/research/artifact-panel-v2-producer-brief.md:25`). The team-lead's flagged hypothesis — that the directive's hardcoded `mcp__peers__artifact_*` might mismatch the real group — does NOT hold: the real group IS `peers`.

## 4. Findings

- **[Suggestion]** `src/lib/artifact/tools.ts:304-305` — the handler spreads the untyped server response (`...response` where `ArtifactAgentReplyResponse` is `{ [key:string]: unknown }`, `client.ts:175-177`) directly into the model-facing result. If the ai-or-die server ever returns diagnostic fields, they reach the model's context unfiltered, unlike the `code`/persona outputs that are trimmed to a minimal envelope. Today the type is empty so there is no live leak. Fix: return only the fields the model acts on (`ok`, `next_step`), or narrow `ArtifactAgentReplyResponse` to the known-useful fields and pick them explicitly, matching the minimal-surface principle in `docs/peer-mcp-design.md`.

- **[Suggestion]** `mcp__peers__artifact_reply` groups a human-panel I/O tool under `peers` (the adversarial-critic server) rather than an intent-named `artifact` server. This is a pre-existing whole-suite decision (all eight artifact tools share it, `tools.ts:20`), not specific to `artifact_reply`, and the mirrored directive is internally consistent with it — so it is cosmetic, not a defect. Noting only that the server name gives the model no routing signal that `peers` also hosts panel I/O; the tab-gated directive carries that signal instead.

No Critical or Important findings. The specifically-flagged prefix-mismatch concern is disproven (group is `peers`, directive says `peers`).

## 5. Verdict

Y — the injected surface for `artifact_reply` is correct, minimal, consistent, and well-routed. Group `peers` matches the directive's `mcp__peers__artifact_*` prefix (no mismatch), the gate is enforced at list/call/handler, and coverage lives in the right (tab-gated) directive rather than the always-on snippet. Single most useful improvement: trim the untyped `...response` spread so the tool cannot pass server diagnostics into model context.

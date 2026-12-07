# Review: `mcp__peers__artifact_refresh`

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
| MCP path | `mcp__peers__artifact_refresh` |
| Group / server | `peers` (serverInfo `github-router-peers`) |
| Wire tool name | `artifact_refresh` |
| Definition | `src/lib/artifact/tools.ts:251` (factory `tool()` at `:38`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`) |
| Backing model / endpoint | server-side fn → `ArtifactClient.refresh()` → `POST /api/artifact/<sessionId>/refresh` (`src/lib/artifact/client.ts:347`) |
| Write-capable | no (forces a panel reload; does not change artifact content) |

Group confirmation (the team-lead's flagged concern): the tool factory hard-sets `group: ARTIFACT_GROUP` where `const ARTIFACT_GROUP: McpGroup = "peers"` (`tools.ts:20`, `:50`). `tools/list` emits the name verbatim as `name: t.toolNameHttp` with no prefix strip (`handler.ts:914`), unlike browser tools. So the live MCP path is `mcp__peers__artifact_refresh`, and the directive's hardcoded `mcp__peers__artifact_*` (`claude-md-injection.ts:70-78`) MATCHES the code. No prefix mismatch. (The skill the skill's loop text (`artifact-review-skill.ts:56`) and the pin at `tests/injected-skills.test.ts:289` also use `mcp__peers__artifact_refresh`, consistent.)

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description (`tools.ts:252`):

> Reloads the currently-open Artifact review from its existing on-disk file without changing the content source, and returns the new content version. The tool takes no inputs and returns a minimal success signal plus next-step guidance for awaiting feedback. Use it after an out-of-band edit changes the reviewed file on disk and the panel needs to pick up that version. Do not use it to replace the artifact content or to review a different file; use artifact_update or artifact_open for that. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`tools.ts:253`): `objectSchema({}, [])` → `{ type: "object", required: [], additionalProperties: false, properties: {} }`. No input fields.

Handler (`tools.ts:254-259`): reads the env trio; on absence returns `missingEnvResult()` (`NOT_IN_AIORDIE_TAB`, `isError: true`); otherwise calls `client.refresh(signal)` and returns `{ ...response, ok: true, next_step: "The panel reloaded the artifact. Call artifact_await for feedback." }`.

### 2b. System prompt (`--append-system-prompt`)

ABSENT. `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) names only the critics, `advisor`, `peer-review-coordinator`, the search/worker/orchestrate/decide/browser tools, and the subagent-inheritance fact. It does not name any `artifact_*` tool, nor the artifact group. A repo-wide grep of the snippet's body confirms no `artifact` mention. This is BY DESIGN: the artifact surface is covered by its own dedicated injected block (the artifact-panel directive, 2c) rather than the peer-awareness snippet, and that directive is gated on the ai-or-die env trio at the caller — so it appears only inside a tab where the tools are live, whereas the peer-awareness snippet ships unconditionally.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covered by the **artifact-panel directive** (`ARTIFACT_PANEL_DIRECTIVE`, `src/lib/claude-md-injection.ts:70-78`), injected at the top of the mirrored CLAUDE.md by `prependArtifactPanelDirectiveToMirroredClaudeMd` (`:1753`) under its own marker fence (`:51-53`). The directive does not name `artifact_refresh` individually; it carries the trigger, the create-vs-open-vs-browse placement rule, the loop pointer, and hands the verb-by-verb split to the skill:

> Plan-mode plans are auto-rendered to HTML and opened for you; skip the panel only for trivial one-line answers. Run the `gh-artifact-review` skill for the full playbook: HTML + design conventions, the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop, and the `data-aod-*` interactive controls.

Root repo `CLAUDE.md` (the user's private global instructions, "Review in the artifact panel" section) does not name refresh either; the directive points at the skill instead. The `gh-artifact-review` skill (`src/lib/injected-skills/artifact-review-skill.ts`, loop step 4) does:

> Optionally `mcp__peers__artifact_update` with the revised content in place (`html`, or `markdown` when the open artifact is a `.md`; a mismatch is rejected), or `mcp__peers__artifact_refresh` to reload it after an out-of-band edit.

The skill's framing is precise: update supplies new content, refresh re-reads the existing file. The routing signal for the pair therefore comes from the tool descriptions (which state "without changing the content source" and "use artifact_refresh instead when the file changed on disk and only needs reloading") and from the skill, both of which draw the distinction correctly.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** Strong and self-contained. "Reloads the currently-open Artifact review from its existing on-disk file without changing the content source, and returns the new content version" states both the effect and the crucial non-effect: it re-reads the same file, so nothing you authored is replaced. The refresh-vs-update distinction is clear AT THE DESCRIPTION LEVEL: refresh = reload from disk (content edited out-of-band); update (`tools.ts:225`) = replace content in place from a supplied string. A model reading both descriptions can route correctly. "Use it after an out-of-band edit changes the reviewed file on disk" is the trigger, "Do not use it to replace the artifact content or to review a different file" is the when-not, and the "Only works inside an ai-or-die tab-backed Claude session" tail is the shared precondition across the whole family.
- **Accuracy vs implementation.** Accurate. The handler does exactly one `POST /refresh` (`client.ts:349`, verified by `tests/artifact/tools.test.ts:473-484`), no content mutation. `refresh()` is single-shot (0 retries) per `client.ts:347`/`:349`, consistent with "force a reload" being cheap and idempotent — the description does not over-promise retry behavior.
- **Schema minimality.** Optimal. Empty schema (`objectSchema({}, [])`) — no args to tune, none echoed, none diagnostic-only. Fully compliant with the "ruthlessly minimal MCP tool surface" principle. The response adds only `ok` + `next_step` (an actionable pointer to `artifact_await`), no diagnostic noise.

### 3b. System-prompt coverage

- **Omitted — by design, not a gap.** The peer-awareness snippet is the wrong carrier: it is injected unconditionally, but the artifact tools are live only inside an ai-or-die tab. Putting artifact guidance there would name a surface that is absent from `tools/list` on the vast majority of launches. The tab-gated artifact-panel directive is the correct, non-redundant home. No action needed.
- **Framing-constraint compliance** (of the surfaces that do cover it): the directive's register is a soft steer ("Default to ...", "skip the panel only for trivial one-line answers"), and it defers the verb split to the skill. Those are the artifact-panel directive's own register, NOT the peer-awareness snippet whose no-imperatives pins (`tests/peer-mcp-personas.test.ts`) apply. Since `artifact_refresh` is absent from the pinned snippet, those constraints do not bind it. No violation.

### 3c. CLAUDE.md coverage

- **Accurate, not drifted.** The directive and skill both name the live path `mcp__peers__artifact_refresh` and pair it correctly with `artifact_update`. Consistent with code.
- **One imprecision.** The directive (`claude-md-injection.ts:70-78`) tells the model to run the `gh-artifact-review` skill for the create/await/update/reply/end loop rather than splitting refresh from update verb by verb; the split now lives in the tool descriptions (which state "without changing the content source" and "use artifact_refresh instead when the file changed on disk and only needs reloading") and in the skill. So the routing signal is carried at the tool level and in the skill, and no surface conflates the two verbs.

### 3d. Cross-surface consistency

- Group/path: consistent across code (`peers`), directive, skill, and test pin — no mismatch.
- Behavior: description ("no content change"), client (`POST /refresh`, single-shot), and test all agree.
- The only cross-surface friction is the directive's "change the shown content" verb grouping refresh with update (3c). Description ↔ skill ↔ client are internally consistent and precise.

## 4. Findings

- **[Suggestion, RESOLVED]** `src/lib/claude-md-injection.ts:70-78` — the directive used to group `artifact_refresh` under "Use ... to **change the shown content**", which was wrong for a no-content-change reload. The directive now names no per-verb content claim at all: it sends the model to the `gh-artifact-review` skill for the loop, and the skill keeps the split (`artifact_update` with revised content in place, or `artifact_refresh` to reload it after an out-of-band edit). The tool descriptions carry the same distinction. Verified against `artifact-review-skill.ts:56`.

No Critical or Important findings. The flagged prefix/group concern is a false alarm — the directive's `mcp__peers__artifact_*` matches the code's `group: "peers"` and verbatim wire name.

## 5. Verdict

Y — the injected surface is correct, minimal (empty schema), consistently routed as `mcp__peers__artifact_refresh`, and the refresh-vs-update distinction is clear in the tool description and skill. Single most important (non-blocking) fix: split the shared "change the shown content" verb in the CLAUDE.md directive so refresh reads as a disk-reload, not a content change.

# Review: `mcp__peers__artifact_open`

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
| MCP path | `mcp__peers__artifact_open` (default key; becomes `mcp__gh-router-peers__artifact_open` on a `peers` config-key collision) |
| Group / server | `peers` (serverInfo `github-router-peers`) — assigned via `ARTIFACT_GROUP` |
| Wire tool name | `artifact_open` |
| Definition | `src/lib/artifact/tools.ts:70` (factory `tool()` at `:38`; `ARTIFACT_GROUP = "peers"` at `:20`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`) — true iff `AIORDIE_BASE_URL` + `AIORDIE_TOKEN` + `AIORDIE_SESSION_ID` all set |
| Backing model / endpoint | server-side fn (POSTs to ai-or-die `<AIORDIE_BASE_URL>/…/open`; no LLM) |
| Write-capable | no (opens a review panel; does not mutate the workspace) |

**Group-assignment verification (the team lead's headline concern).** `McpGroup` is the 8-value union `peers | search | workers | orchestrate | browser | decide | fleet | first-mate` (`src/lib/peer-mcp-personas.ts:81`); there is no `"artifact"` group, and `GROUP_META` has no artifact entry (`:111-120`). The team lead's premise is correct. But the resolution is not a bug: `ARTIFACT_GROUP` is deliberately set to `"peers"` (`tools.ts:20`), and the tools are spread into the tool array with that `group` field intact (`peer-mcp-personas.ts:3399`, NOT remapped the way `BROWSER_TOOLS` are at `:2076-2080`). The `tools/list` scope filter keeps a tool when `scope === "all"` OR `t.group === scope` (`src/routes/mcp/handler.ts:336`), so artifact tools surface under `POST /mcp/peers` and the union `/mcp`. So the directive's `mcp__peers__artifact_*` prefix is correct **at the default key** — the suspected Critical inverts to a confirmation. The real defect is one level down (see Findings): the directive hardcodes `peers` where the rest of the surface threads a resolved key.

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description (`src/lib/artifact/tools.ts:71`):

> Opens a file in ai-or-die's Artifact review panel for human review, replacing the current review if one is already open. The caller provides a path the served workspace can reach: relative to the workspace (docs/plan.html), absolute, or ~-prefixed. The panel reads the session workspace plus the agent's own config trees (ids and read/write capability are returned by artifact_browse when you pass no rootId). It returns the review URL/session identifiers plus next-step guidance for draining feedback. Use it when the user should review a durable artifact before work continues; it is not for one-line status updates or non-file content. When the artifact does not exist yet, prefer artifact_create, which writes it where the viewer is guaranteed to reach it. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`:72-82`), `additionalProperties: false`, required `["file"]`:

- `file` (string, required): "Path to show in the Artifact panel: workspace-relative, absolute, or ~-prefixed."
- `mode` (string enum `["static","interactive"]`, optional): "Advisory. \"interactive\" signals the HTML contains data-aod-* action controls the panel should wire; \"static\" (default) is a read-and-annotate artifact."

Handler returns (on success) `{viewUrl, sessionId, key, version, rootId, next_step}` where `next_step` = "Tell the user to review at the Artifact panel, then call artifact_await to receive their feedback." (`:89-97`). Missing env → `{error:{code:"NOT_IN_AIORDIE_TAB", message}}` with `isError:true` (`missingEnvResult`, `:668-676`).

### 2b. System prompt (`--append-system-prompt`)

`buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) does NOT name `artifact_open` or any artifact tool. Its inventory covers only the critics (`mcp__peers__*`), `code`/`web`, workers, orchestrate, `stand_in`, and browser. The artifact tools are non-persona tools spread into `NON_PERSONA_MCP_TOOLS` (`:2058`), and this snippet enumerates a fixed hand-written list, not the full non-persona set — so their omission here is **by design** (they are covered by the separate artifact-panel directive + skill, which only make sense inside an ai-or-die tab). The `peers` group heading is named at `:642` (`Cross-lab peer critics under \`mcp__${peersKey}__*\``), and critically that path uses the RESOLVED `peersKey` (`:568-569`), not a hardcoded literal.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covered by the **artifact-panel directive** block (marker fence `ARTIFACT_MARKER_OPEN/CLOSE`, `src/lib/claude-md-injection.ts:51-53`), prepended to the top of the mirrored CLAUDE.md by `prependArtifactPanelDirectiveToMirroredClaudeMd()` (`:1753`), wired in `src/claude.ts:2043-2051` **only when `artifactToolsEnabled()` holds**. The directive body (`ARTIFACT_PANEL_DIRECTIVE`, `:70-78`) names this tool:

> Pass the content inline to `mcp__peers__artifact_create` and the server puts it somewhere the panel can always read; use `mcp__peers__artifact_open` only for a file that already exists, and `mcp__peers__artifact_browse` when you do not know where that file lives.

The `mcp__peers__` prefix is **not** a hardcoded literal: `ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers")` builds every mention from the injected key (`:70-71`), so it is threaded through `resolveGroupKeysFromMirror` exactly like `buildPeerAwarenessSnippet`. Pinned by `tests/isolated/claude-md-injection.test.ts`, which asserts both the default `mcp__peers__artifact_open` path and the `gh-router-peers` collision path.

**Project-root repo `CLAUDE.md`:** no artifact coverage found. The only `panel` hit (`CLAUDE.md:103`) is the Windows keep-awake display panel, unrelated. So this tool's documentation lives entirely in the injected mirror directive, the user's global operating instructions, and the `gh-artifact-review` skill, and there is no root-project section to agree or disagree with.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal:** strong. "Opens a file in ai-or-die's Artifact review panel for human review, replacing the current review if one is already open" states the verb and its side effect; "The caller provides a path the served workspace can reach: relative to the workspace (docs/plan.html), absolute, or ~-prefixed" states the path contract; and the hard precondition "Only works inside an ai-or-die tab-backed Claude session" tells the model when it is inert. The `mode:"interactive"` guidance is tied to a concrete trigger (`data-aod-*` controls), and "When the artifact does not exist yet, prefer artifact_create" is an explicit hand-off to the sibling that removes the path guesswork entirely.
- **Accuracy vs implementation:** accurate. `mode` really is advisory — the client forwards it as metadata and notes "ignored if unknown" (`src/lib/artifact/client.ts:210-212`, forwarded only `if (opts.mode)` at `:178`); the actual interactivity comes from the served HTML markup. `file` is passed verbatim to the server (`client.ts:222`), so "workspace-relative or absolute" describes server-side resolution honestly rather than over-claiming client-side path handling. No stale model id or default (there is no backing model).
- **Schema minimality:** compliant. Two fields, both actionable: `file` is required to call the tool; `mode` is model-tunable and changes panel behavior. No echoed-input or diagnostic-only fields. The success return adds `viewUrl`/`sessionId`/`key` + a `next_step` string; `next_step` is directly actionable (routes the model to `artifact_await`), and the ids are usable by follow-up calls. This stays within the "ruthlessly minimal" bar.

### 3b. System-prompt coverage

- **Omitted, by design.** `buildPeerAwarenessSnippet` intentionally does not enumerate the artifact tools; they are session-conditional and covered by the dedicated directive + skill. Not a gap.
- **Non-redundant & framing-compliant:** the snippet makes no imperative claim about artifact tools (it says nothing), so there is no anchoring or hedge to flag.

### 3c. CLAUDE.md coverage

- **Accurate and current** in content: the directive correctly describes the open → await → reply → end loop, the HTML-by-default posture, and `mode:"interactive"`.
- **One drift from code:** the `mcp__peers__` prefix is hardcoded while the config key is dynamically resolvable. Under the default (no collision) they agree; under a `peers` collision they diverge (Finding [Critical] below).
- **Injected vs root consistency:** consistent — the root project CLAUDE.md is silent, so there is nothing to contradict.

### 3d. Cross-surface consistency

- description ↔ code: consistent.
- system prompt ↔ code: consistent (absent by design; the group path it does emit uses the resolved key).
- CLAUDE.md directive ↔ code: **inconsistent under collision only.** The directive's hardcoded `mcp__peers__artifact_open` diverges from the client-visible `tools/list` name whenever `resolveGroupKeysFromMirror` renames the `peers` server. Every other surface that emits `mcp__peers__*` paths (the awareness snippet) threads the resolved key; the directive is the lone hardcoder.

## 4. Findings

- **[Critical, RESOLVED]** the `ARTIFACT_PANEL_DIRECTIVE` used to hardcode the model-facing MCP paths
  (`mcp__peers__artifact_open` / `_update` / `_await` / `_reply` / `_end` / `_dismiss` / `_refresh` /
  `_poll`), but the `peers` config key is not fixed: `resolveGroupKeysFromMirror`
  (`src/lib/codex-mcp-config.ts:621-633`) renames the router's own server to `gh-router-peers` (then
  `gh-router-peers-2`, …) whenever a user-side `mcpServers.peers` entry already owns the bare key. On that
  path the tools are listed as `mcp__gh-router-peers__artifact_*`, so the directive sent the model to a
  server it does not own.
  - **Repro (before the fix):** user has `mcpServers.peers` in the mirrored `~/.claude.json`; launch
    `github-router claude` inside an ai-or-die tab. The artifact tools list as
    `mcp__gh-router-peers__artifact_*`, the prepended directive still says "open it with
    `mcp__peers__artifact_open`", and the model's call lands on the user's own `peers` server (no such
    tool) — unknown-tool failure, panel never opens.
  - **Fix (shipped):** `ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers")`
    (`src/lib/claude-md-injection.ts:70-71`) builds every path from the injected key, and
    `src/claude.ts:2044` passes the same `groupKeys.peers` used for the config entries and the
    peer-awareness snippet. `tests/isolated/claude-md-injection.test.ts` asserts both the resolved-key
    path and the freshly written mirror, and `tests/injected-skills.test.ts` asserts the skill follows a
    custom key.
  - **Severity rationale (why it was Critical):** a model-facing instruction routing to a non-owned server
    under a concrete supported collision path. The repo's collision machinery exists to guarantee "a
    capability is never dropped and the model is never routed at the user's same-named server"
    (`codex-mcp-config.ts:598-602`), and this directive was the one surface that broke that guarantee.

- **[Suggestion, RESOLVED]** the description used to omit that a successful open replaces any
  currently-open review for the session (the client method is documented "Open (or replace) the review for
  this session", `client.ts`). It now says so ("replacing the current review if one is already open"), and
  `artifact_create` carries the same clause.

## 5. Verdict

**Y.** The description and schema are accurate, minimal, and well-routed, and the code's `peers`-group
assignment is correct (disproving the suspected group-mismatch). The Critical is closed: the directive and
the skill both thread the collision-resolved `peers` key.

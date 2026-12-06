# Review: `mcp__peers__artifact_end`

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
| MCP path | `mcp__peers__artifact_end` |
| Group / server | `peers` (serverInfo `github-router-peers`) |
| Wire tool name | `artifact_end` (no MCP-facing rename; `ARTIFACT_TOOLS` spread verbatim) |
| Definition | `src/lib/artifact/tools.ts:309` (factory `src/lib/artifact/tools.ts:38`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`) |
| Backing model / endpoint | server-side fn → `ArtifactClient.end()` (`src/lib/artifact/client.ts:418-424`), POSTs `/api/artifact/<session>/end` to the ai-or-die tab API |
| Write-capable | no filesystem write; mutates review lifecycle state (ends the panel session) |

The group is `peers`, NOT a dedicated `artifact` group: `ARTIFACT_GROUP: McpGroup = "peers"` (`src/lib/artifact/tools.ts:20`), and the tool factory hardcodes `group: ARTIFACT_GROUP` (`src/lib/artifact/tools.ts:50`). `GROUP_META.peers.serverInfoName === "github-router-peers"` (`src/lib/peer-mcp-personas.ts:178`). So the directive's `mcp__peers__artifact_*` prefix is **correct** — no prefix mismatch. `ARTIFACT_TOOLS` is spread into the tool list with no `.map()` rename (`src/lib/peer-mcp-personas.ts:3399`), unlike browser/search/workers, so the MCP-facing name equals the wire name `artifact_end`.

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description string (`src/lib/artifact/tools.ts:310`):

> Ends and closes the ai-or-die Artifact review panel when the review loop is complete. The tool takes no inputs and returns a minimal success signal plus terminal next-step guidance. Use it after the human review is finished and no further feedback should arrive. Do not use it for a temporary hide or pause; use artifact_dismiss when the review should stay live. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`src/lib/artifact/tools.ts:311`): `objectSchema({}, [])` → `{ type: "object", required: [], additionalProperties: false, properties: {} }`. **No input fields.** The handler ignores args entirely (`async (_args, signal) => …`, `src/lib/artifact/tools.ts:312`).

Output on success (`src/lib/artifact/tools.ts:315-316` + `formatEndSuccess` at `:532`): `{ ...response, ok: true, next_step: "Artifact review loop ended." }` where `response` is `ArtifactEndResponse` (`{ ok, status? }`). On a missing env trio it returns the `NOT_IN_AIORDIE_TAB` isError envelope (`src/lib/artifact/tools.ts:668`).

### 2b. System prompt (`--append-system-prompt`)

**ABSENT.** `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638-987`) is the only builder of the peer-awareness system-prompt block, and it never names any `artifact_*` tool — the string `artifact` does not appear in its output (`para2Parts` covers code/web/workers/orchestrate/stand_in/browser only). Not the group, not the tool. This is by design: the artifact tools are covered by a **separate** injected block, the artifact-panel directive (2c), which is gated on `AIORDIE_SESSION_ID` rather than on the always-registered peer awareness.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

Covered by the **artifact-panel directive** block, marker fence `ARTIFACT_MARKER_OPEN`/`_CLOSE` (`src/lib/claude-md-injection.ts:51-53`), prepended by `prependArtifactPanelDirectiveToMirroredClaudeMd()` (`src/lib/claude-md-injection.ts:1753`). It is wired in `src/claude.ts:2043-2051`, gated on `artifactToolsEnabled()`, the same predicate as the tool's runtime gate, so it only lands where the tool is served.

The directive names this tool inside the loop pointer rather than describing it (`src/lib/claude-md-injection.ts:77`):

> Run the `gh-artifact-review` skill for the full playbook: ... the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop ...

The dismiss-vs-end split lives in the two tool descriptions (each cross-references the other) and in the skill's step 5. The directive's tool prefix is built from the injected `peersKey` (`:70-71`) and matches the code group (`peers`).

Checked-in repo root `CLAUDE.md`: the project-root `CLAUDE.md` has no artifact-tool section (grep for `artifact` at `CLAUDE.md:105,161` hits only unrelated build/workflow prose). The user's private global instructions carry their own "Review in the artifact panel" text; that is a third surface, and it names the same `mcp__peers__artifact_end`, so there is no drift against the code.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** "Ends and closes the ai-or-die Artifact review panel when the review loop is complete" gives a clear WHEN-to-use, and "Use it after the human review is finished and no further feedback should arrive" narrows it to the terminal case. The "Only works inside an ai-or-die tab-backed Claude session" tail is the WHEN-NOT signal (and matches the runtime gate + the `missingEnvResult` envelope). Adequate for a lifecycle-terminal verb.
- **End-vs-dismiss distinction.** Signaled in the description itself. `artifact_end` now says "Do not use it for a temporary hide or pause; use artifact_dismiss when the review should stay live", and `artifact_dismiss` (`src/lib/artifact/tools.ts:282`) reciprocates with "Do not use it when the review loop is finished; use artifact_end to close the review instead." The two verbs cross-reference each other, so a model reading only one tool's row still learns the contrast without the directive. The directive (2c) reinforces the same split.
- **Accuracy vs implementation.** Correct. `end()` POSTs `/end` and maps a `NOT_FOUND` (already-ended) to a successful `{ ok, status:"ended" }` (`src/lib/artifact/client.ts:418-445`), so a duplicate/retry-after-success end is idempotent — the description's "when complete" framing does not overpromise, and a double-call is safe.
- **Schema minimality.** Ideal: zero input fields (`objectSchema({}, [])`). Nothing echoed, nothing diagnostic. The `next_step: "Artifact review loop ended."` output is a terminal no-op hint (there is no next step), harmless but non-actionable; acceptable as a loop-terminator marker.

### 3b. System-prompt coverage

- **Omitted — by design, not a gap.** The peer-awareness snippet is always-on (peer critics register regardless of tab context), whereas the artifact tools only exist inside an ai-or-die tab. Naming them in the always-present snippet would advertise tools that are absent from `tools/list` on every non-tab launch — exactly the anti-pattern `buildPeerAwarenessSnippet` avoids elsewhere (it gates the workers/stand_in/browser sentences on their availability flags). The tab-gated CLAUDE.md directive is the right carrier.
- **Framing compliance** is a non-issue here since the tool is not in the snippet.

### 3c. CLAUDE.md coverage

- **Accurate, not drifted.** The directive names `mcp__peers__artifact_end` with the correct `peers` prefix and correct terminal semantics ("when done"). It is regenerated per launch (`src/lib/claude-md-injection.ts:52`) and idempotent via its own marker fence, so it cannot accumulate stale copies.
- **Injected block vs root CLAUDE.md consistency.** Consistent. The repo root `CLAUDE.md` deliberately does not document artifact tools (they are tab-only, not a proxy-core feature); the user-global directive matches the injected `ARTIFACT_PANEL_DIRECTIVE` text. No contradiction.

### 3d. Cross-surface consistency

No contradictions. Group (`peers`) is consistent across the tool definition, the `GROUP_META` serverInfo, the CLAUDE.md directive prefix, and the user-global directive. Gate is symmetric: list-time drop (`src/routes/mcp/handler.ts:914`), call-time -32601 (`src/routes/mcp/handler.ts:635`), and a direct-handler friendly isError (`src/lib/artifact/tools.ts:313-314` → `missingEnvResult` at `:668`). Wire name unchanged (no rename map). Description, directive, and client behavior agree that `end` terminates the review loop.

## 4. Findings

- **[Suggestion, RESOLVED]** `src/lib/artifact/tools.ts:310` — the description did not contrast `end` against `dismiss`, so a model reading only this tool's row (outside the injected directive path, e.g. a BYO `start`/`codex` client hitting the union `/mcp`) could conflate "end" with "hide". The description now ends with the contrast: "Do not use it for a temporary hide or pause; use artifact_dismiss when the review should stay live." `artifact_dismiss` carries the reciprocal clause, so the pair is self-disambiguating.
- **[Suggestion]** `src/lib/artifact/tools.ts:532-538` — `next_step: "Artifact review loop ended."` is a non-actionable terminal marker (there is no next step). Per the ruthlessly-minimal principle this field earns its place only as an explicit end-of-loop signal; consider dropping it or making it explicitly "No further artifact calls; continue the task." Non-blocking.

No Critical or Important findings. Specifically, the group-prefix mismatch the brief flagged as a Critical risk does **not** exist: `ARTIFACT_GROUP` is `peers` and the directive uses `mcp__peers__`, so they agree.

## 5. Verdict

**Y.** The injected surface for `artifact_end` is correct, minimal (zero-arg), consistent across all three surfaces, and correctly routed (`peers` group matches the directive prefix; idempotent already-ended handling is safe). Single most useful improvement: add a one-clause end-vs-dismiss contrast to the description for the BYO-client path that never sees the directive.

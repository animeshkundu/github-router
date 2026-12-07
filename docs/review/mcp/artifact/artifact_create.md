# Review: `mcp__peers__artifact_create`

> Per-tool audit of the model-facing surface github-router auto-injects. One doc per injected MCP tool.
> Reviewer: meta subagent. Fill every section. Cite `file:line`. Verify claims against code, do not assert.

## 1. Identity

| Field | Value |
|---|---|
| MCP path | `mcp__peers__artifact_create` (default key; becomes `mcp__gh-router-peers__artifact_create` on a `peers` config-key collision) |
| Group / server | `peers` (serverInfo `github-router-peers`) — `ARTIFACT_GROUP` |
| Wire tool name | `artifact_create` |
| Definition | `src/lib/artifact/tools.ts:101` (factory `tool()` at `:38`, `ARTIFACT_GROUP = "peers"` at `:20`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`; enforced at `src/routes/mcp/handler.ts:635`) — true iff `AIORDIE_BASE_URL` + `AIORDIE_TOKEN` + `AIORDIE_SESSION_ID` are all set |
| Backing model / endpoint | server-side fn → `ArtifactClient.create()` (`src/lib/artifact/client.ts:275-282`) → `POST /api/artifact/<sessionId>/create` |
| Write-capable | **yes** (writes a new file into a writable artifact root, then opens it for review) |

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description string (`src/lib/artifact/tools.ts:102`):

> Creates a NEW artifact and opens it for review, replacing the current review if one is open. The server decides where the file goes (inside a writable root it owns), so the artifact is always reachable by the panel: no path has to exist and no guess about the workspace is required. Pass the full content (html or markdown) plus a short name; the file is content-addressed, so sending identical content twice reuses the same file instead of leaving a trail of copies. Content is capped by the viewer (10 MB by default): a document over the cap is refused with TOO_LARGE, never truncated, so split it or have the operator raise AIORDIE_ARTIFACT_MAX_BYTES. Use this instead of writing a file yourself and calling artifact_open whenever the artifact is something you are authoring for review. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`objectSchema({...}, ["content", "format"])` at `:103-112`, `additionalProperties: false`):

| Field | Type | Required | Description (verbatim) |
|---|---|---|---|
| `content` | string | yes | "Full artifact content: HTML or markdown, matching \`format\`." |
| `format` | enum `["html","markdown"]` | yes | "Content format. \`markdown\` is rendered by the panel's reading shell." |
| `name` | string | no | "Short human name; drives the filename and the panel title." |
| `root` | string | no | 'Optional writable root id to create in (default "workspace").' |
| `workspace` | string | no | `workspaceProp()` (`:806`) — the session-workspace header alias, used only by the fallback path |

Success payload (`:122-134`): `{ ok, created, viewUrl, key, version, rootId, path, sessionId, next_step }`
where `next_step` = "The panel is showing the artifact. Call artifact_await to receive the human's feedback."
The fallback path (server without `POST /create`) adds `viaFallback: true` and `file`.

### 2b. System prompt (`--append-system-prompt`)

Not named. `buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638`) enumerates a hand-written
inventory of critics, `code`/`web`, workers, orchestrate, `stand_in`, and browser — never the artifact tools,
because they exist only in an ai-or-die tab and would name a tool absent from `tools/list` on every other
launch. By design.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

The **artifact-panel directive** block (`ARTIFACT_MARKER_OPEN`/`ARTIFACT_MARKER_CLOSE`,
`src/lib/claude-md-injection.ts:51-53`), prepended by `prependArtifactPanelDirectiveToMirroredClaudeMd`
(`:1753`), gated on `artifactToolsEnabled()` at `src/claude.ts:2043-2051`. This tool's build added the clause
(`src/lib/claude-md-injection.ts:70-78`):

> Pass the content inline to `mcp__peers__artifact_create` and the server puts it somewhere the panel can
> always read; use `mcp__peers__artifact_open` only for a file that already exists, and
> `mcp__peers__artifact_browse` when you do not know where that file lives.

The prefix is the resolved `peersKey` (`:70-71`, `const toolPrefix = \`mcp__${peersKey}__artifact_\``), threaded
from `src/claude.ts:2044` — so the directive follows a `peers` config-key collision instead of hardcoding the
bare key. The fuller playbook lives in the `gh-artifact-review` skill
(`src/lib/injected-skills/artifact-review-skill.ts`), which gained a "Two ways to get content into the panel"
section. The checked-in repo `CLAUDE.md` makes no artifact claim, so there is nothing to contradict.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** Strong and unusually well-targeted at a real failure mode. "The server
  decides where the file goes" states the property that makes the tool worth calling, and "no path has to
  exist and no guess about the workspace is required" names the exact broken behaviour it replaces (the
  producer guessing `cwd` and eating a 403 it could not act on). "Use this instead of writing a file
  yourself and calling artifact_open whenever the artifact is something you are authoring for review" is a
  clean when-to-use / when-not-to-use discriminator against its sibling.
- **Accuracy vs implementation.** Accurate. `format` really is `html|markdown` with a markdown reading
  shell on the server; `name` drives the filename and the panel title (`:119`); `root`
  really does default to `workspace` on the server (`src/artifact-review.js`, `requestedRootId`);
  content-addressing is real (`<slug>-<hash8>.<ext>`). "Always reachable by the panel" is accurate by
  construction: the write happens inside a validated writable root.
- **Schema minimality.** Minimal. `content` + `format` are required and actionable, `name` drives the
  filename and the panel title, `root` is the one tunable that changes placement, and `workspace` matters
  only for the legacy fallback. An earlier revision also accepted `title` as an alias of `name`; that was
  removed so one value has one field.

### 3b. System-prompt coverage

- Omitted by design (tab-gated tool), consistent with every other `artifact_*` tool.
- No redundancy, no imperative-anchor risk in the snippet because it says nothing about this tool.

### 3c. CLAUDE.md coverage

- Accurate and non-redundant: the directive states the create-vs-open routing rule and stops, deferring the
  authoring conventions to the skill. Correct layering.
- Not drifted: the tool path is built from the resolved key rather than a literal, and the skill pins the
  same names (`tests/injected-skills.test.ts:281-296`).

### 3d. Cross-surface consistency

- description ↔ code: consistent.
- description ↔ skill: consistent (both say "author inline via create, use open for an existing file").
- description ↔ server: consistent, with one tolerance the description does not mention — on an ai-or-die
  that predates `POST /create` the tool falls back to writing `<workspace>/.aiordie/artifacts/<slug>-<hash8>.<ext>`
  client-side and then calling `open` (`:381-412`). The model does not need to know, and the response marks
  it (`viaFallback: true`), which is the right split.

## 4. Findings

- **[Suggestion]** `src/lib/artifact/tools.ts:123-134` — the success payload forwards `sessionId`, `key`,
  `version`, `rootId`, and `path` alongside `next_step`. Only `viewUrl` (relay it to the human) and
  `next_step` are directly actionable; `path` matters only if the model later wants to `open` the same file
  by name, which is plausible enough to keep. Consider dropping `sessionId`/`key`, which the model never
  needs to echo back. Shared with the other artifact success paths; low context cost.

No Critical or Important findings. Two earlier findings were fixed in the same pass: the duplicate
`name`/`title` input is gone, and the description now states that creating replaces the open review.

## 5. Verdict

Y — the tool answers a real failure mode (path guesswork), its description routes it cleanly against
`artifact_open`, and the schema is minimal. No open findings beyond the shared "trim the success payload"
note.

# Review: `mcp__peers__artifact_browse`

> Per-tool audit of the model-facing surface github-router auto-injects. One doc per injected MCP tool.
> Reviewer: meta subagent. Fill every section. Cite `file:line`. Verify claims against code, do not assert.

## 1. Identity

| Field | Value |
|---|---|
| MCP path | `mcp__peers__artifact_browse` (default key; becomes `mcp__gh-router-peers__artifact_browse` on a `peers` config-key collision) |
| Group / server | `peers` (serverInfo `github-router-peers`) — `ARTIFACT_GROUP` |
| Wire tool name | `artifact_browse` |
| Definition | `src/lib/artifact/tools.ts:168` (factory `tool()` at `:38`, `ARTIFACT_GROUP = "peers"` at `:20`) |
| Always-on? | gated by capability `artifact` |
| Capability gate | `artifact` → `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845`; enforced at `src/routes/mcp/handler.ts:635`) |
| Backing model / endpoint | server-side fn → `ArtifactClient.roots()` (`src/lib/artifact/client.ts:239-246`) → `GET /api/artifact/roots`, and `ArtifactClient.browse()` (`:254-258`) → `GET /api/artifact/browse` |
| Write-capable | no (read-only enumeration) |

## 2. Injected surfaces (verbatim)

### 2a. Tool `description` (shown in `tools/list`)

Description string (`src/lib/artifact/tools.ts:169`):

> Lists ONE directory of the artifact viewer's reachable roots so a caller can find a reviewable file instead of guessing a path. With no rootId it reports the roots the panel can read (ids and rw/ro capability); with rootId and path it lists that directory. Dotfiles and dot-directories ARE included, because the session's own .pi/, .claude/ and .copilot/ directories live there. Results are paged (limit <= 200) and never recursive. Use it before artifact_open when you are unsure where a file the user wants to review actually lives. Only works inside an ai-or-die tab-backed Claude session.

Input schema (`objectSchema({...}, [])` at `:170-179`, `additionalProperties: false`, nothing required):

| Field | Type | Description (verbatim) |
|---|---|---|
| `rootId` | string | 'Root to list (e.g. "workspace", "claude", "pi"). Omit to list the roots themselves.' |
| `path` | string | "Directory path RELATIVE to rootId. Omit for the root itself." |
| `limit` | number | "Page size, max 200 (default 200)." |
| `offset` | number | "Number of entries to skip (default 0)." |
| `workspace` | string | `workspaceProp()` (`:806`) — session-workspace header alias, unused by this handler's success path |

Two distinct success payloads:
- no `rootId` → `{ roots: [{id, mode}], next_step }` (or, on a server without `GET /roots`, `{ roots:
  [{id:"workspace", mode:"rw"}], note, next_step }`, `:191-195`);
- with `rootId` → `{ rootId, path, entries, offset, limit, total, hasMore, next_step }` (`:210-221`).

### 2b. System prompt (`--append-system-prompt`)

Not named. Same by-design omission as every other tab-gated artifact tool: the always-on
`buildPeerAwarenessSnippet` (`src/lib/peer-mcp-personas.ts:638`) must not name a tool that is absent from
`tools/list` outside a tab.

### 2c. CLAUDE.md (mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md`)

The artifact-panel directive block, which after this change names the tool (`src/lib/claude-md-injection.ts:70-78`):

> Pass the content inline to `mcp__peers__artifact_create` and the server puts it somewhere the panel can
> always read; use `mcp__peers__artifact_open` only for a file that already exists, and
> `mcp__peers__artifact_browse` when you do not know where that file lives.

Plus the `gh-artifact-review` skill's "Two ways to get content into the panel" section:

> Unsure where a file lives? `mcp__peers__artifact_browse` with no `rootId` lists the roots the panel can
> read (and whether each is writable); with a `rootId` it lists one directory, paged, dotfiles included.

Both use the resolved `peersKey`, not a literal. The checked-in repo `CLAUDE.md` says nothing about
artifact tools, so there is no contradiction to check.

## 3. Assessment

### 3a. Description quality

- **Clarity & routing signal.** Excellent, and the strongest of the three new tools. "lists ONE directory"
  and "never recursive" pre-empt the two things a browsing model will otherwise assume; "Dotfiles and
  dot-directories ARE included, because the session's own .pi/, .claude/ and .copilot/ directories live
  there" turns a surprising behaviour into an explained one; "Use it before artifact_open when you are
  unsure where a file the user wants to review actually lives" is an unambiguous when-to-use against a named
  sibling. The dual-arity shape ("no rootId → roots, rootId → directory") is stated explicitly, which
  matters because a schema with nothing required would otherwise leave the model guessing.
- **Accuracy vs implementation.** Accurate on every checkable claim: dotfiles included (the server's
  `readdir({withFileTypes:true})` applies no dot filter, `src/artifact-review.js` `/browse`), non-recursive
  (one `readdir`), `limit <= 200` (server clamps `Math.min(Math.max(...),200)`), `{id, mode}` roots
  (`GET /roots` returns `listRootSecurity()`), and the default root is the workspace.
- **Schema minimality.** Clean. Nothing is required (correct: both modes are valid), every field is
  model-tunable and actionable, and there are no echoed-input fields. `workspace` is dead weight on THIS
  tool (the handler never reads it for `browse`, `:181-183`); it is accepted because
  `toolAcceptsWorkspace` gates the whole artifact capability (`src/routes/mcp/handler.ts:1533`). That
  is a group-level compromise, not a per-tool defect, but it does mean an unused input is advertised.

### 3b. System-prompt coverage

- Omitted by design, no redundancy, no framing risk.

### 3c. CLAUDE.md coverage

- Accurate, minimal (one sentence), and correctly delegated: the directive carries the trigger, the skill
  carries the paging/dotfile detail. No drift — the tool path is built from the resolved key.

### 3d. Cross-surface consistency

- description ↔ skill ↔ directive: consistent on all three points (roots first, then a directory; dotfiles
  included; paged).
- description ↔ code: consistent. One undocumented degradation: on an ai-or-die without `GET /roots`, the
  no-`rootId` form answers a synthesized `[{id:"workspace", mode:"rw"}]` plus a `note` (`:191-195`). That is
  the right behaviour (a browse tool that 404s is useless) and the response says so, so the model is not
  misled; it is simply not promised in the description.

## 4. Findings

- **[Suggestion, RESOLVED]** the no-`rootId` form used to promise it also listed the default root's
  contents while the handler returns only `{roots, next_step}`. The clause is gone, so "roots" and
  "a directory" stay two clean, separate shapes.
- **[Suggestion]** `src/lib/artifact/tools.ts:177` — `workspace` is advertised on this tool but never read.
  Because `toolAcceptsWorkspace` is capability-wide, every artifact tool carries it. Consider documenting
  it once in `artifact_open`/`artifact_create` (where it is used) and omitting it here, or marking it
  "ignored by this tool".
- **[Suggestion, RESOLVED]** the terminal `next_step` used to say to pass a file "root-relative, joined
  with rootId" to `artifact_open`, which has no `rootId` parameter. It now says to pass the entry's name
  appended to the browse path as `artifact_open`'s `file`.

No Critical or Important findings. Both description defects from the first audit are fixed; the one
remaining note is the capability-wide `workspace` property.

## 5. Verdict

Y — the description is the best-routed of the artifact set (explicit non-recursion, explicit dotfiles, an
explicit when-to-use against `artifact_open`), the schema is minimal, and it is consistent across
description, directive, and skill.

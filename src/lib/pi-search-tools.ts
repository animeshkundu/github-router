/**
 * The `code` / `web` child tools for github-router's Pi subagents.
 *
 * WHY A GENERATED EXTENSION AND NOT `mcp:` GRANTS. The obvious way to give
 * `Explore`, `General-Purpose` and `reviewer` the router's search tools is a
 * frontmatter grant — `tools: ..., mcp:gh-router-search/code` — because that is
 * exactly what the selector exists for. It does not work on Pi 1.10:
 * pi-subagents' readiness probe (`selectedBuiltinMcpExtension`) fires a
 * `codemode` tool call and uses `reachesTools()` to learn which names that call
 * may reach, and Pi 1.10 changed `codemode.reachesTools` to return `[]` (it
 * waits on `getPendingNamespaces` itself), so the probe waits for nothing and
 * the child fails with "Selected built-in MCP tools did not register in the
 * child session" while the server is still connecting. Verified live on this
 * machine, on both `web` and `persona` tools. The upstream fix (wait for
 * selected servers on Pi 1.10, pi-subagents#3506) has merged but ships in
 * 0.91.0, not yet released — this extension keeps working regardless.
 *
 * Listing the native names (`mcp__gh_router_search__code`) instead fails
 * differently: without a selector pi-subagents never adds the `builtin:mcp`
 * extension path to the child, so the tools genuinely do not exist. And
 * `toolExposure: "direct"` in the mirror's `mcp.json` does not help — the check
 * still races the connect.
 *
 * What DOES work, verified end-to-end in real child runs (foreground and
 * background, real search results): a child-loaded extension that registers
 * plain `code`/`web` tools whose `execute()` posts JSON-RPC `tools/call` to the
 * router's own `/mcp/search` with the launch's hook nonce — the same channel
 * the parent extension's `callMcp` already uses. An extension tool registers
 * synchronously at load, so nothing races a TCP connect, and it keeps working
 * when the Pi 1.10 bug is fixed.
 *
 * WHY A SEPARATE PACKAGE, NOT MORE OF `gh-router-pi`. That extension is 1,700+
 * lines of parent-session machinery — statusline, plan mode, memory bridge,
 * `/add-dir`, paste rewriting, foreign-agent registration. Loading it into every
 * child to borrow two HTTP calls would start a second copy of all of it in each
 * child. This file is the two calls.
 *
 * WHY IT IS NOT UNDER `<mirror>/extensions/`. Pi auto-discovers every
 * `<agent dir>/extensions/<name>/index.ts` (`collectAutoExtensionEntries`), so
 * that location would register `code`/`web` in the PARENT session too — a second
 * search surface next to the native `mcp__gh_router_search__code` it already
 * gets from `mcp.json`. `<mirror>/child-extensions/` is reached only through an
 * agent's `subagentOnlyExtensions`, which is what "child-only" is supposed to
 * mean.
 *
 * NO RUNTIME IMPORTS. `parameters` is a plain JSON-schema object rather than
 * `Type.Object(...)`: the generated file then imports nothing at all, matching
 * the rule the plan-mode/statusline sections already follow. Pi only requires
 * the schema be an object (`registerTool` in `extensions/loader.js`), and the
 * tool's own `execute` re-reads the fields tolerantly, so a schema the model
 * fills in loosely cannot throw.
 *
 * DESIGN NOTES THAT ARE EASY TO REGET WRONG:
 * - `execute()` MUST return `{ content: [...] }`. Returning a bare string yields
 *   an EMPTY tool result — the model sees nothing and the child silently answers
 *   from nothing. Verified the hard way.
 * - A failing MCP call returns `isError: true` WITH the message in `content`.
 *   Throwing would work too, but the child prompt tells these agents to fall
 *   back to `rg` when search is unavailable, and an error result keeps the
 *   reason (HTTP status, JSON-RPC error) in the transcript where they can read
 *   it.
 * - A name collision is a diagnostic, not a load failure. If a user extension in
 *   the same child also registers `code`, Pi reports `Tool "code" conflicts with
 *   <path>` in `extensions.errors` and keeps BOTH loaded (verified); the child's
 *   allowlist still resolves. Worth knowing before reading that line as fatal.
 * - `workspace` is not an argument. The MCP handler folds the launch's
 *   `X-GH-Workspace` header into `args.workspace` for `code`
 *   (`toolAcceptsWorkspace` in `routes/mcp/handler.ts`), so the child searches
 *   the tree the launch was started in without being told where it is. A child
 *   in a `--machine`/worktree cwd is the known gap; `file_glob` still narrows.
 */

/** The parameters `code` advertises to a child. Mirrors the MCP tool's useful subset. */
const CODE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: {
      type: "string",
      description:
        "Search text. In the default 'semantic' mode it's natural-language intent (finds code by meaning even when the words don't appear literally). In 'lexical'/'exact' modes it's a literal string (single-identifier queries auto-expand across camelCase / snake_case / kebab-case / SCREAMING_SNAKE so `getUserName` also matches `get_user_name`). In 'regex' mode it's a PCRE2 regex.",
    },
    mode: {
      type: "string",
      enum: ["semantic", "lexical", "exact", "regex", "ast"],
      description:
        "Search mode. 'semantic' ranks by meaning and falls back to lexical when the index is building/stale (the response `source` says which engine ran). 'lexical': BM25F + tree-sitter structural boost, best for exact symbols. 'exact': fixed-string. 'regex': PCRE2. 'ast': ast-grep structural match (requires `ast_pattern` + `ast_lang`).",
    },
    pattern: {
      type: "string",
      description:
        "Semantic mode only: a regex pre-filter — grep first, then rank the matches semantically. Ignored in lexical modes.",
    },
    file_glob: {
      type: "string",
      description: "Optional ripgrep glob filter (e.g. 'src/**/*.ts').",
    },
    limit: {
      type: "number",
      description: "Max hits to return (default 200).",
    },
    complete: {
      type: "boolean",
      description:
        "Exhaustiveness (lexical mode). Default false applies a precision shoulder cut plus a per-file cap and the response `notice` says matches were hidden. Set true to return every match `rg` would find, capped only by `limit` — for a rename, an audit, or \"every caller of X\".",
    },
    multiline: {
      type: "boolean",
      description:
        "Default false. Set true WITH mode:'regex' to let a pattern span newlines (ripgrep -U), e.g. 'foo[\\s\\S]*?bar'.",
    },
    scan: {
      type: "boolean",
      description:
        "Default false. Set true to make `outlines` a tree-sitter symbol map of the ENTIRE workspace instead of just the matched files — the fastest way to map an unfamiliar tree.",
    },
  },
} as const

/** The parameters `web` advertises. One field, required. */
const WEB_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: {
      type: "string",
      description:
        "The search query. Natural-language queries work best — the upstream provider rewrites for its search index.",
    },
  },
} as const

/**
 * The `code` tool description, matched to the engine this launch actually has.
 *
 * Three arms for the same reason the parent digest carries three: a child told
 * to expect meaning-ranked search on a lexical-only launch asks for concepts,
 * gets a `lexical-fallback`, and reads the label as a miss; a child told to
 * expect a local fallback under Bluebird keeps retrying a query whose actual
 * problem is credentials. The lexical arm says the fallback is the expected
 * state and the Bluebird arm says there is no fallback at all.
 */
function codeDescription(backend: "colbert" | "bluebird" | "plain"): string {
  if (backend === "bluebird") {
    return (
      "Fast structured code search. On this launch the workspace is indexed in Azure DevOps, so `mode:\"semantic\"` (the default) ranks by MEANING via code-aware embeddings and `mode:\"lexical\"` runs the indexed ranked-keyword search. `exact`, `regex`, and `ast` run locally against the live tree. `source` says which path answered (`semantic` | `lexical` | `error`); there is NO local fallback, so `source:\"error\"` means the service or its credentials need attention and `notice` carries the cause, so fix that rather than rephrasing the query. Reach for this before reading files broadly; launching several searches in parallel (definition + callers + tests) is one round trip. `workspace` is pinned to this launch's tree; use `file_glob` to narrow it."
    )
  }
  if (backend === "colbert") {
    return (
      "Fast structured code search over this workspace. Default (`mode:\"semantic\"`, or omit `mode`) ranks by MEANING via ColBERT, and transparently returns lexical (BM25F) results when that index is building, stale, or absent; the response `source` says which engine answered (`semantic` | `lexical` | `lexical-fallback`), so a degrade is never silent. On a `lexical-fallback` the `notice` says how to proceed. Reach for this before reading files broadly; launching several searches in parallel (definition + callers + tests) is one round trip. `workspace` is pinned to this launch's tree; use `file_glob` to narrow it."
    )
  }
  return (
    "Fast structured code search over this workspace, lexical engine (BM25F-ranked + tree-sitter structural boost). Best for exact symbols, filenames, errors, routes, flags, and config keys. Semantic is off on this launch, so a `lexical-fallback` source is the expected state, not a miss. Reach for this before reading files broadly; launching several searches in parallel (definition + callers + tests) is one round trip. `workspace` is pinned to this launch's tree; use `file_glob` to narrow it."
  )
}

const WEB_DESCRIPTION =
  "Web search via GitHub Copilot's MCP: ranked results with the extracted passages plus a reference list of source URLs you can cite. Use for current EXTERNAL facts — API documentation, an error message you have not seen, upstream issues, release notes, version numbers — never for this repository, which `code` and `rg` cover."

/**
 * Generate `<mirror>/child-extensions/gh-router-search/index.ts`.
 *
 * `codeSearchBackend` follows the digest's own flag (semantic search, Bluebird,
 * or neither): the extension only forwards to the proxy, so it describes the
 * tool the proxy serves rather than deciding anything itself. `semanticReady`
 * stays accepted so an older caller keeps its meaning (`true` → ColBERT).
 */
export function buildPiSearchExtensionSource(opts: {
  semanticReady: boolean
  codeSearchBackend?: "colbert" | "bluebird" | "plain"
}): string {
  const backend: "colbert" | "bluebird" | "plain" =
    // An explicitly named backend wins: `semanticReady` is the legacy boolean
    // shorthand for "colbert or nothing", so a caller that names an engine gets
    // the prose for that engine. Letting `semanticReady:false` override an
    // explicit `"colbert"` collapsed two of the three arms into one string.
    opts.codeSearchBackend !== undefined
      ? opts.codeSearchBackend
      : opts.semanticReady
        ? "colbert"
        : "plain"
  return [
    `// gh-router child search tools (code, web). Generated per launch; do not edit.`,
    `// Loaded ONLY through an agent's subagentOnlyExtensions; never auto-discovered.`,
    ``,
    `const MCP_URL = (process.env.GH_ROUTER_HOOK_MCP_URL ?? "").replace(/\\/+$/, "");`,
    `const MCP_NONCE = process.env.GH_ROUTER_HOOK_NONCE ?? "";`,
    `const PI_WORKSPACE = (process.env.GH_ROUTER_WORKSPACE ?? "").trim();`,
    ``,
    `// One JSON-RPC tools/call against the router's own /mcp/search group, the`,
    `// same authenticated hook channel the launch uses. Returns text plus the`,
    `// error flag rather than throwing: a search the proxy refused is something`,
    `// the child should see and route around, not a crash.`,
    `async function callSearchTool(tool, args, signal) {`,
    `  if (!MCP_URL || !MCP_NONCE) {`,
    `    return { text: "search is unavailable: this launch has no MCP hook channel", isError: true };`,
    `  }`,
    `  const headers = { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + MCP_NONCE };`,
    `  if (PI_WORKSPACE) { headers["X-GH-Workspace"] = PI_WORKSPACE; }`,
    `  let res;`,
    `  try {`,
    `    res = await fetch(MCP_URL + "/mcp/search", {`,
    `      method: "POST",`,
    `      headers,`,
    `      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),`,
    `      signal,`,
    `    });`,
    `  } catch (err) {`,
    `    return { text: tool + " failed: " + (err && err.message ? err.message : String(err)), isError: true };`,
    `  }`,
    `  if (!res.ok) {`,
    `    return { text: tool + " failed: HTTP " + res.status, isError: true };`,
    `  }`,
    `  let body;`,
    `  try {`,
    `    body = await res.json();`,
    `  } catch (err) {`,
    `    return { text: tool + " failed: unreadable MCP response", isError: true };`,
    `  }`,
    `  if (body && body.error) {`,
    `    return { text: tool + " failed: " + (body.error.message ?? "unknown error"), isError: true };`,
    `  }`,
    `  const result = (body && body.result) || {};`,
    `  const content = Array.isArray(result.content) ? result.content : [];`,
    `  const text = content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("\\n");`,
    `  return { text, isError: result.isError === true };`,
    `}`,
    ``,
    `const CODE_PARAMETERS = ${JSON.stringify(CODE_PARAMETERS, null, 2)};`,
    ``,
    `const WEB_PARAMETERS = ${JSON.stringify(WEB_PARAMETERS, null, 2)};`,
    ``,
    `export default function (pi) {`,
    `  pi.registerTool({`,
    `    name: "code",`,
    `    label: "Code search",`,
    `    description: ${JSON.stringify(codeDescription(backend))},`,
    `    parameters: CODE_PARAMETERS,`,
    `    async execute(_toolCallId, params, signal) {`,
    `      const { text, isError } = await callSearchTool("code", params, signal);`,
    `      return { content: [{ type: "text", text }], details: {}, isError };`,
    `    },`,
    `  });`,
    `  pi.registerTool({`,
    `    name: "web",`,
    `    label: "Web search",`,
    `    description: ${JSON.stringify(WEB_DESCRIPTION)},`,
    `    parameters: WEB_PARAMETERS,`,
    `    async execute(_toolCallId, params, signal) {`,
    `      const { text, isError } = await callSearchTool("web", params, signal);`,
    `      return { content: [{ type: "text", text }], details: {}, isError };`,
    `    },`,
    `  });`,
    `}`,
    ``,
  ].join("\n")
}

/** Mirror-relative path of the generated child search extension. */
export const PI_SEARCH_EXTENSION_PATH = "child-extensions/gh-router-search/index.ts"

/**
 * The `subagentOnlyExtensions` entry an agent file needs to load the above.
 *
 * Relative to the AGENT FILE's directory, not the mirror root: pi-subagents
 * resolves `.`/`..`-prefixed entries against `dirname(agentFile)`
 * (`resolveAgentRelativeExtensionPaths`), and the agent files live in
 * `<mirror>/agents/`. Named once here so the emitter and its tests cannot drift
 * from the writer in `src/pi.ts`.
 */
export const PI_SEARCH_EXTENSION_AGENT_REF = `../${PI_SEARCH_EXTENSION_PATH}`

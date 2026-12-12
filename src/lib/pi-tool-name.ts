/**
 * The name Pi gives an MCP tool, derived from the name this repo gives the
 * server.
 *
 * WHY THIS EXISTS. `mcp.json` keys a server `gh-router-peers`, but Pi does not
 * expose its tools under that spelling. It registers every server tool as
 * `mcp__<server>__<tool>` and then replaces every character that is not a
 * letter, a digit or `_` with `_` (`createMcpToolName` in Pi's `@earendil-works/
 * pi-mcp`; `docs/mcp.md`: "Tools are named `mcp__<server>__<tool>`, with every
 * character other than letters, digits, and `_` replaced by `_`"). The server
 * key's hyphen therefore does NOT survive: the model calls
 * `mcp__gh_router_peers__advisor`, and that is the `event.toolName` an
 * extension sees, because Pi passes the registered definition's name through
 * untouched into `tool_call`.
 *
 * This shipped broken once. A generated extension matched the hyphenated key
 * spelling with an exact string compare, which is `-1` forever once Pi has
 * renamed the tool, so the feature was inert on every launch while its tests —
 * which asserted the same wrong string they emitted — stayed green. Anything
 * that compares or advises a Pi tool NAME rather than a Claude Code tool name
 * must come from here.
 *
 * NOT FOR CLAUDE CODE. Claude Code does not sanitize: on that front-end the
 * tool really is `mcp__gh-router-peers__advisor`, which is why the shared
 * prompt builders (`peer-mcp-personas`, `claude-md-injection`) keep the
 * hyphenated key and must not import this module. Pi's own prose does; see
 * `piConsultToolName`.
 *
 * Leaf module: no imports, no state, no I/O.
 */

/**
 * Pi's MCP tool name for `serverKey` + `tool`, sanitized exactly as
 * `createMcpToolName` does.
 *
 * The hash-suffix branch of that function is unreachable here: these names are
 * far under Pi's 64-character limit, and Pi refuses a second server whose name
 * differs only in `-`/`_`, so the router's own keys cannot collide into one.
 */
export function piMcpToolName(serverKey: string, tool: string): string {
  return `mcp__${serverKey}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_")
}

/**
 * The prefix `pi-mcp-config` puts in front of every group it writes into the
 * mirror's `mcp.json` (`PI_MCP_SERVER_PREFIX` + group).
 *
 * Duplicated as a literal rather than imported so this module stays a leaf:
 * `pi-mcp-config` pulls in `node:fs` and the launch-profile graph, and the
 * generated extension needs the same answer with no import surface at all.
 * A test pins the two against each other.
 */
const SERVER_PREFIX = "gh-router-"

/** The server key the mirror declares for `group`, e.g. `peers` → `gh-router-peers`. */
export function piMcpServerKey(group: string): string {
  return `${SERVER_PREFIX}${group}`
}

/** The consult tool names a Pi session actually calls. */
export function piConsultToolName(tool: "advisor" | "oracle"): string {
  return piMcpToolName(piMcpServerKey("peers"), tool)
}

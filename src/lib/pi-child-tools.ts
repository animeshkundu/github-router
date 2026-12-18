/**
 * Child data tools (registered under the lead's own MCP names,
 * `mcp__gh_router_<group>__<tool>`, and discovered via the extension's
 * `tool_search` like the lead's deferred tools) for github-router's Pi
 * subagents — the data-group sibling of `./pi-search-tools` (`code`/`web`,
 * which stay direct).
 *
 * WHY A SECOND GENERATED EXTENSION. Native Pi MCP reaches the lead through
 * `mcp.json`, but a pi-subagents child with a strict `tools:` allowlist gets
 * no `builtin:mcp` extension (no `mcp:` selector ⇒ nothing loads it), and on
 * Pi 1.10 the selector path itself is broken until pi-subagents 0.91 (see
 * `./pi-search-tools`). The proven workaround is a child-loaded extension
 * that registers tools synchronously (direct, or deferred behind its own
 * `tool_search`) and forwards each call over the launch's hook-nonce
 * channel to `/mcp/<group>`. This module is that
 * extension for the four data groups, kept separate from the search file so
 * the proven search surface is untouched and each surface gates on its own
 * published-group predicate.
 *
 * THREE GENERATION-TIME RULES, each load-bearing:
 *
 * - SCHEMA DECLARABILITY. Pi's native MCP demotes a tool whose schema has a
 *   property name (any depth) providers reject — Anthropic 400s the WHOLE
 *   request for one such property (`isMcpInputSchemaDeclarable` in
 *   `@earendil-works/pi-mcp`). A directly registered child tool has no
 *   demotion path, so a non-declarable upstream schema is DROPPED here with
 *   a warning rather than emitted. Schemas are also normalized the way Pi
 *   does (`type` defaults to object, `properties` defaults to `{}`), and
 *   every emitted `parameters` is a plain object — Pi's loader throws
 *   otherwise, which would fail the extension load and then every required
 *   tool in the child's allowlist.
 * - NAMING. Provider tool names are ≤64 chars of `[A-Za-z0-9_-]`. Names are
 *   assigned modeled on Pi's `createMcpToolName`: sanitize `[^A-Za-z0-9_]`
 *   to `_`, and hash-suffix anything over-length or colliding after
 *   sanitization. One deliberate deviation from Pi (which is first-wins):
 *   ALL sanitized colliders get the hash, so no tool silently keeps a name
 *   another tool also sanitizes to.
 *
 *   The prefix is the lead's own MCP server name (`mcp__gh_router_<group>__`),
 *   deliberately: Pi's session prunes its tool registry to the launch
 *   allowlist, which would drop deferred extension tools the allowlist does
 *   not name — EXCEPT `mcp__*` tools, which it explicitly keeps registered
 *   for `tool_search` when the allowlist names no MCP tool
 *   (`_allowlistFiltersMcp`/`_isAllowedTool` in Pi's `agent-session.ts`).
 *   These are MCP tools in every honest sense (they forward to `/mcp/<group>`),
 *   so they ride that designed retention path; a plain `ado_*` deferred tool
 *   would be pruned before `tool_search` could ever activate it. One
 *   derivation feeds the generated extension; the agent files name only
 *   `tool_search`, never these names.
 * - TEXT-ONLY RESULTS. The four groups' handlers shape their answers as
 *   relay-safe text server-side (Work IQ folds its structured retrieval
 *   payload into markdown + sources in the client), which is also all the
 *   model sees through native MCP. The forwarder therefore maps text blocks
 *   and notes any non-text block it omits instead of dropping it silently;
 *   the handlers' current text-only outputs are the assumption that rests
 *   on, and the omitted-block note is pinned by test.
 *
 * SECURITY SHAPE. The child holds only the hook nonce (same channel as
 * search): no Azure/WorkIQ/cloud token ever enters the child env, and every
 * call re-enters `/mcp/<group>` where the handler's capability gates and
 * the launch snapshot apply exactly as they do for the lead.
 */

import { createHash } from "node:crypto"

import type { McpGroup, NonPersonaMcpTool } from "./peer-mcp-personas"
import { KUSTO_TOOLS } from "./kusto-tools"
import { CLOUDAGENT_TOOLS } from "./cloudagent-tools"
import { WORKIQ_READ_TOOLS } from "./workiq/constants"
import { WORKIQ_TOOL_ALIASES } from "./workiq-tools"

/** One child-facing tool: a prefixed name over one wire tool in one group. */
export interface PiChildToolDescriptor {
  /** Scoped MCP group the call forwards to (`/mcp/<group>`). */
  group: McpGroup
  /** Wire name the proxy serves (`toolNameHttp`); the child never sends its prefixed name. */
  wireName: string
  /** Child-facing registered name — the lead's MCP name, e.g. `mcp__gh_router_kusto__query`. */
  name: string
  label: string
  description: string
  /** Normalized, declarable JSON schema (see module header). */
  parameters: Record<string, unknown>
}

export interface PiChildDataGrants {
  /** Descriptors for the read-only natives (Explore, reviewer). */
  read: Array<PiChildToolDescriptor>
  /** Descriptors for the writer native (General-Purpose). */
  write: Array<PiChildToolDescriptor>
  /** Union registered by the generated extension (allowlist picks per role). */
  union: Array<PiChildToolDescriptor>
  readNames: Array<string>
  writeNames: Array<string>
  /** Tools dropped at generation (not declarable), with the reason each. */
  dropped: Array<{ group: string; name: string; reason: string }>
  anyGranted: boolean
}

const GROUP_LABELS: Record<string, string> = {
  ado: "ADO",
  kusto: "Kusto",
  workiq: "Work IQ",
  cloudagent: "Cloud Agent",
}

/** Provider tool-name ceiling, Pi's `MAX_TOOL_NAME_LENGTH`. */
export const PI_CHILD_TOOL_NAME_MAX = 64

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Whether every property name in the schema, at any depth, is one LLM tool
 * APIs accept. A faithful port of `@earendil-works/pi-mcp`'s
 * `isMcpInputSchemaDeclarable` — the predicate native MCP uses to demote
 * undeclarable tools, applied here as a generation-time drop instead.
 */
const DECLARABLE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/

export function isPiChildSchemaDeclarable(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(isPiChildSchemaDeclarable)
  if (typeof schema !== "object" || schema === null) return true
  return Object.entries(schema).every(([key, value]) => {
    if (key === "properties" && isRecord(value)) {
      return Object.entries(value).every(
        ([name, property]) => DECLARABLE_PROPERTY_NAME.test(name) && isPiChildSchemaDeclarable(property),
      )
    }
    return (
      key === "const" ||
      key === "enum" ||
      key === "default" ||
      key === "examples" ||
      isPiChildSchemaDeclarable(value)
    )
  })
}

/** Pi's `normalizeMcpInputSchema`: object type and a `properties` bag, always. */
export function normalizePiChildSchema(schema: unknown): Record<string, unknown> {
  const base = isRecord(schema) ? schema : {}
  return {
    ...base,
    type: base["type"] ?? "object",
    ...(base["properties"] === undefined ? { properties: {} } : {}),
  }
}

/**
 * Assign child names for one group's wire tools with Pi's algorithm, under
 * the lead's own server key: `mcp__gh_router_<group>__<tool>` sanitized to
 * `[A-Za-z0-9_]`, hash-suffixed when over the 64-char provider ceiling or
 * when sanitization maps several tools onto one candidate. Deterministic in
 * input order; the same map feeds the extension registrations. See the
 * module header for why the `mcp__` prefix is load-bearing (registry
 * retention for deferred tools a pi-subagents allowlist does not name).
 */
export function assignPiChildToolNames(
  group: string,
  wireNames: ReadonlyArray<string>,
): Map<string, string> {
  const prefix = `mcp__gh_router_${group}__`
  const plain = wireNames.map((wire) => `${prefix}${wire}`.replace(/[^A-Za-z0-9_]/g, "_"))
  const counts = new Map<string, number>()
  for (const candidate of plain) counts.set(candidate, (counts.get(candidate) ?? 0) + 1)
  const assigned = new Set<string>()
  const names = new Map<string, string>()
  wireNames.forEach((wire, index) => {
    const candidate = plain[index]!
    let name: string
    if (candidate.length <= PI_CHILD_TOOL_NAME_MAX && counts.get(candidate) === 1 && !assigned.has(candidate)) {
      name = candidate
    } else {
      // Same hash input as Pi's createMcpToolName (server key + wire), so a
      // hashed child name is byte-identical to the lead's name for the tool.
      const hash = createHash("sha256").update(`gh-router-${group}\0${wire}`).digest("hex").slice(0, 8)
      let base = candidate.slice(0, PI_CHILD_TOOL_NAME_MAX - hash.length - 1)
      name = `${base}_${hash}`
      // A hash collision between distinct tools is astronomically unlikely,
      // but uniqueness is the invariant the allowlist check rides on.
      for (let n = 2; assigned.has(name); n++) {
        const suffix = `_${n}`
        base = candidate.slice(0, PI_CHILD_TOOL_NAME_MAX - hash.length - 1 - suffix.length)
        name = `${base}_${hash}${suffix}`
      }
    }
    assigned.add(name)
    names.set(wire, name)
  })
  return names
}

/**
 * The one derivation of "which data tools a child of this launch gets".
 *
 * `publishedGroups` is the emitted truth (`resolvePiSurfaces` groups in
 * `src/pi.ts`), never a re-derived flag: a group whose provisioning failed
 * is absent there and absent here. Snapshots are the launch-time ADO/WorkIQ
 * surfaces (already provisioned before Pi spawns); Kusto and CloudAgent are
 * static registries. Subsets:
 *
 * - read roles (Explore, reviewer): Kusto all; CloudAgent read-capability
 *   only; ADO only when the launch is read-only (a write snapshot has no
 *   per-tool read marker, so the grant follows the role contract instead);
 *   WorkIQ read allowlist (`WORKIQ_READ_TOOLS` through the alias table).
 * - writer role (General-Purpose): the same, plus the full ADO snapshot as
 *   configured and the full WorkIQ snapshot. CloudAgent write tools
 *   (`create_job` etc.) stay lead-only for every role.
 *
 * Non-declarable schemas are dropped into `dropped` (with reasons) and take
 * no part in either list — grant, prose, and extension all read the
 * post-filter descriptors, so they cannot disagree.
 */
export function resolvePiChildDataGrants(opts: {
  publishedGroups: ReadonlySet<string>
  adoEntries: ReadonlyArray<NonPersonaMcpTool>
  workiqEntries: ReadonlyArray<NonPersonaMcpTool>
  adoReadOnly: boolean
}): PiChildDataGrants {
  const published = (group: string): boolean => opts.publishedGroups.has(group)

  const adoAll = published("ado") ? opts.adoEntries : []
  const workiqAll = published("workiq") ? opts.workiqEntries : []
  // Read roles get an ALLOWLIST, not a write-subtraction: in write mode the
  // snapshot passes every future upstream tool through, so subtracting
  // today's `WORKIQ_WRITE_TOOLS` would hand tomorrow's mutating tool to
  // Explore/reviewer. The allowlist is the wire read set mapped through the
  // exposed-name aliases (`list_agents` → `agents`), matching how snapshot
  // entries carry `toolNameHttp`.
  const workiqReadExposed = new Set(
    [...WORKIQ_READ_TOOLS].map((wire) => WORKIQ_TOOL_ALIASES.get(wire) ?? wire),
  )
  const workiqRead = workiqAll.filter((t) => workiqReadExposed.has(t.toolNameHttp))
  const kustoAll = published("kusto") ? KUSTO_TOOLS : []
  const cloudRead = published("cloudagent")
    ? CLOUDAGENT_TOOLS.filter((t) => t.capability === "cloudagent")
    : []

  interface GroupSets {
    read: ReadonlyArray<NonPersonaMcpTool>
    write: ReadonlyArray<NonPersonaMcpTool>
  }
  const byGroup: Record<string, GroupSets> = {
    ado: { read: opts.adoReadOnly ? adoAll : [], write: adoAll },
    kusto: { read: kustoAll, write: kustoAll },
    workiq: { read: workiqRead, write: workiqAll },
    cloudagent: { read: cloudRead, write: cloudRead },
  }

  const dropped: PiChildDataGrants["dropped"] = []
  const droppedKeys = new Set<string>()
  const read: Array<PiChildToolDescriptor> = []
  const write: Array<PiChildToolDescriptor> = []
  const union: Array<PiChildToolDescriptor> = []
  const seenUnion = new Set<string>()

  for (const group of ["ado", "kusto", "workiq", "cloudagent"] as const) {
    const sets = byGroup[group]!
    // Names are assigned over the union (the write list) so a tool keeps the
    // same child name in every role's list regardless of subsetting.
    const names = assignPiChildToolNames(
      group,
      sets.write.map((t) => t.toolNameHttp),
    )
    const toDescriptor = (entry: NonPersonaMcpTool): PiChildToolDescriptor | null => {
      const drop = (reason: string): null => {
        // The same entry is derived for the read and writer lists; report
        // the drop once, not once per role.
        const key = `${group}/${entry.toolNameHttp}`
        if (!droppedKeys.has(key)) {
          droppedKeys.add(key)
          dropped.push({ group, name: entry.toolNameHttp, reason })
        }
        return null
      }
      const parameters = normalizePiChildSchema(entry.inputSchema)
      if (!isPiChildSchemaDeclarable(parameters)) {
        return drop("schema has a property name no provider accepts")
      }
      const name = names.get(entry.toolNameHttp)
      if (!name) return drop("no child name assigned")
      const label = `${GROUP_LABELS[group] ?? group} ${entry.toolNameHttp}`
      return {
        group: entry.group,
        wireName: entry.toolNameHttp,
        name,
        label,
        // A malformed upstream tools/list can carry a non-string
        // description through the snapshot builders' `|| fallback`; treat
        // it as absent rather than throwing inside the launcher.
        description:
          (typeof entry.description === "string" ? entry.description.trim() : "") ||
          `${label} tool.`,
        parameters,
      }
    }
    for (const entry of sets.read) {
      const descriptor = toDescriptor(entry)
      if (descriptor) read.push(descriptor)
    }
    for (const entry of sets.write) {
      const descriptor = toDescriptor(entry)
      if (!descriptor) continue
      write.push(descriptor)
      if (!seenUnion.has(descriptor.name)) {
        seenUnion.add(descriptor.name)
        union.push(descriptor)
      }
    }
  }

  return {
    read,
    write,
    union,
    readNames: read.map((d) => d.name),
    writeNames: write.map((d) => d.name),
    dropped,
    anyGranted: union.length > 0,
  }
}

/**
 * Generate one role's child data extension
 * (`<mirror>/child-extensions/gh-router-data-{read,write}/index.ts`).
 *
 * Same shape as the search extension: no imports, hook-channel env read at
 * load, one JSON-RPC `tools/call` per tool against `/mcp/<group>`, failures
 * as `isError` results with the reason in `content` (never a throw, never a
 * bare string — Pi renders a bare string as an empty result).
 *
 * With `defer`, the data tools register with `exposure: "deferred"` and the
 * extension also registers its own `tool_search` (Pi's builtin is not
 * installed in SDK child sessions) which activates matches through
 * `pi.setActiveTools` — the lead's deferred economics in a child: schemas
 * are declared only after the model searches for them. The `mcp__` names
 * are what keep deferred tools in the child's registry at all (see the
 * module header). Without `defer` — Pi builds too old for those semantics,
 * decided launch-side from the resolved Pi version — tools register direct
 * and `tool_search` is omitted; the agent files then name the tools in
 * `tools:` as before. There is deliberately no runtime probe for the
 * activation API: Pi's loader presents `setActiveTools` as a throwing stub
 * during extension load (so `typeof` checks always pass), and the launch
 * version gate has already decided this form coherently on both sides.
 */
export function buildPiChildDataExtensionSource(opts: {
  tools: ReadonlyArray<PiChildToolDescriptor>
  defer?: boolean
}): string {
  const defer = opts.defer === true
  const toolsJson = JSON.stringify(
    opts.tools.map((t) => ({
      group: t.group,
      wireName: t.wireName,
      name: t.name,
      label: t.label,
      description: t.description,
      parameters: t.parameters,
    })),
    null,
    2,
  )
  return [
    defer
      ? `// gh-router child data tools (mcp__gh_router_* deferred tools + tool_search). Generated per launch; do not edit.`
      : `// gh-router child data tools (mcp__gh_router_* direct tools). Generated per launch; do not edit.`,
    `// Loaded ONLY through an agent's subagentOnlyExtensions; never auto-discovered.`,
    ``,
    `const MCP_URL = (process.env.GH_ROUTER_HOOK_MCP_URL ?? "").replace(/\\/+$/, "");`,
    `const MCP_NONCE = process.env.GH_ROUTER_HOOK_NONCE ?? "";`,
    `const PI_WORKSPACE = (process.env.GH_ROUTER_WORKSPACE ?? "").trim();`,
    ``,
    `// One JSON-RPC tools/call against the router's own scoped /mcp/<group>`,
    `// endpoint over the launch's authenticated hook channel — the same`,
    `// channel the search tools use. Server-side capability gates and the`,
    `// launch snapshot decide what answers; this file only forwards.`,
    `// Request ids increment per call: the MCP handler keys its abort`,
    `// registry by request id, so parallel batched calls from one child`,
    `// must not overwrite each other's entries.`,
    `let nextRpcId = 1;`,
    `async function callGroupTool(tool, args, signal) {`,
    `  if (!MCP_URL || !MCP_NONCE) {`,
    `    return { text: "data tools unavailable: this launch has no MCP hook channel", isError: true };`,
    `  }`,
    `  const headers = { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + MCP_NONCE };`,
    `  if (PI_WORKSPACE) { headers["X-GH-Workspace"] = PI_WORKSPACE; }`,
    `  let res;`,
    `  try {`,
    `    res = await fetch(MCP_URL + "/mcp/" + tool.group, {`,
    `      method: "POST",`,
    `      headers,`,
    `      body: JSON.stringify({ jsonrpc: "2.0", id: nextRpcId++, method: "tools/call", params: { name: tool.wireName, arguments: args } }),`,
    `      signal,`,
    `  });`,
    `  } catch (err) {`,
    `    return { text: tool.name + " failed: " + (err && err.message ? err.message : String(err)), isError: true };`,
    `  }`,
    `  if (!res.ok) {`,
    `    return { text: tool.name + " failed: HTTP " + res.status, isError: true };`,
    `  }`,
    `  let body;`,
    `  try {`,
    `    body = await res.json();`,
    `  } catch (err) {`,
    `    return { text: tool.name + " failed: unreadable MCP response", isError: true };`,
    `  }`,
    `  if (body && body.error) {`,
    `    return { text: tool.name + " failed: " + (body.error.message ?? "unknown error"), isError: true };`,
    `  }`,
    `  const result = (body && body.result) || {};`,
    `  const content = Array.isArray(result.content) ? result.content : [];`,
    `  const text = content.map((c) => (c && c.type === "text" && typeof c.text === "string" ? c.text : "[" + ((c && c.type) || "unknown") + " content omitted by child data tools]")).join("\\n");`,
    `  return { text, isError: result.isError === true };`,
    `}`,
    ``,
    `// JSON.parse, not an object literal: a literal would route a`,
    `// "__proto__" schema property through the prototype setter and lose`,
    `// it, where JSON.parse keeps it an own property (as native MCP does).`,
    `const TOOLS = JSON.parse(${JSON.stringify(toolsJson)});`,
    ``,
    `function propertyNames(schema, out) {`,
    `  if (!schema || typeof schema !== "object") return out;`,
    `  if (Array.isArray(schema)) { for (const v of schema) propertyNames(v, out); return out; }`,
    `  for (const [k, v] of Object.entries(schema)) {`,
    `    if (k === "const" || k === "enum" || k === "default" || k === "examples") continue;`,
    `    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {`,
    `      for (const [name, sub] of Object.entries(v)) { out.push(name.toLowerCase()); propertyNames(sub, out); }`,
    `    } else if (v && typeof v === "object") propertyNames(v, out);`,
    `  }`,
    `  return out;`,
    `}`,
    `function scoreTool(tool, terms) {`,
    `  // Score the wire name + group, never the registered name: every name`,
    `  // shares the mcp__gh_router_ prefix, so terms like "mcp" or "router"`,
    `  // would otherwise match (and flood) the whole catalog.`,
    `  const wire = String(tool.wireName || "").toLowerCase();`,
    `  const group = String(tool.group || "").toLowerCase();`,
    `  const desc = String(tool.description || "").toLowerCase();`,
    `  const props = propertyNames(tool.parameters, []).join(" ");`,
    `  let score = 0;`,
    `  for (const term of terms) {`,
    `    if (wire.includes(term)) score += 3;`,
    `    else if (group === term) score += 2;`,
    `    if (desc.includes(term)) score += 1;`,
    `    if (props.includes(term)) score += 1;`,
    `  }`,
    `  return score;`,
    `}`,
    ``,
    `export default function (pi) {`,
    `  for (const tool of TOOLS) {`,
    `    pi.registerTool({`,
    `      name: tool.name,`,
    `      label: tool.label,`,
    `      description: tool.description,`,
    `      parameters: tool.parameters,`,
    ...(defer ? [`      exposure: "deferred",`] : []),
    `      async execute(_toolCallId, params, signal) {`,
    `        const { text, isError } = await callGroupTool(tool, params, signal);`,
    `        return { content: [{ type: "text", text }], details: {}, isError };`,
    `      },`,
    `    });`,
    `  }`,
    ...(defer
      ? [
          `  pi.registerTool({`,
          `    name: "tool_search",`,
          `    label: "tool_search",`,
          `    description: "Searches the deferred data tools with keyword ranking and loads the matches, so they are declared on your next call. Some Azure data tools may not have been provided to you upfront; use this tool to search for the required tools first.",`,
          `    parameters: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "Search query for deferred tools." }, limit: { type: "number", description: "Maximum number of tools to return. Defaults to 8." } } },`,
          `    exposure: "model-only",`,
          `    reachesTools: () => "all",`,
          `    async execute(_toolCallId, params) {`,
          `      const query = params && typeof params.query === "string" ? params.query : "";`,
          `      const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))];`,
          `      if (terms.length === 0) return { content: [{ type: "text", text: "tool_search failed: query must not be empty" }], details: {}, isError: true };`,
          `      const rawLimit = params ? params.limit : undefined;`,
          `      const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(20, Math.floor(rawLimit))) : 8;`,
          `      let activeNow = new Set();`,
          `      try { activeNow = new Set(pi.getActiveTools()); } catch {}`,
          `      const ranked = TOOLS.filter((tool) => !activeNow.has(tool.name)).map((tool) => ({ tool, score: scoreTool(tool, terms) })).filter((r) => r.score > 0).sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0)).slice(0, limit).map((r) => r.tool);`,
          `      if (ranked.length === 0) return { content: [{ type: "text", text: "No matching tools found." }], details: { loaded: [] } };`,
          `      try {`,
          `        pi.setActiveTools([...new Set([...activeNow, ...ranked.map((t) => t.name)])]);`,
          `      } catch (err) {`,
          `        return { content: [{ type: "text", text: "tool_search failed: " + (err && err.message ? err.message : String(err)) }], details: {}, isError: true };`,
          `      }`,
          `      const text = "Loaded " + ranked.length + " tool" + (ranked.length === 1 ? "" : "s") + ". They are available from your next call:\\n" + ranked.map((t) => "- " + t.name + ": " + String(t.description || "").trim().split(/\\r?\\n/)[0]).join("\\n");`,
          `      return { content: [{ type: "text", text }], details: { loaded: ranked.map((t) => t.name) } };`,
          `    },`,
          `  });`,
        ]
      : []),
    `}`,
    ``,
  ].join("\n")
}

/**
 * Mirror-relative paths of the generated per-role child data extensions.
 * Two files, not one union file: each loads only its role's catalog, so a
 * read-role child's `tool_search` physically cannot surface a writer tool.
 */
export const PI_DATA_READ_EXTENSION_PATH = "child-extensions/gh-router-data-read/index.ts"
export const PI_DATA_WRITE_EXTENSION_PATH = "child-extensions/gh-router-data-write/index.ts"

/**
 * The `subagentOnlyExtensions` entries for the data extensions. Like the
 * search ref they are relative to the agent file's directory
 * (`<mirror>/agents/`), and pi-subagents parses the whole field as one
 * comma-separated list — when an agent loads search + data extensions they
 * ride ONE line (a second line with the same key would overwrite the first
 * in its frontmatter parser).
 */
export const PI_DATA_READ_EXTENSION_AGENT_REF = `../${PI_DATA_READ_EXTENSION_PATH}`
export const PI_DATA_WRITE_EXTENSION_AGENT_REF = `../${PI_DATA_WRITE_EXTENSION_PATH}`

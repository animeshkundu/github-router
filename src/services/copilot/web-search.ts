import consola from "consola"
import { events } from "fetch-event-stream"
import { z } from "zod"

import { copilotBaseUrl, copilotVersion } from "~/lib/api-config"
import { extractAndRecordPricedAic } from "~/lib/aic-ledger"
import { HTTPError } from "~/lib/error"
import { state } from "~/lib/state"
import { sleep } from "~/lib/utils"
import { fetchWithTransientRetry } from "~/lib/upstream-retry"

export interface WebSearchResult {
  content: string
  references: Array<{ title: string; url: string }>
}

const RpcSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().optional(),
  result: z
    .object({
      content: z
        .array(z.object({ type: z.literal("text"), text: z.string() }))
        .optional(),
      isError: z.boolean().optional(),
    })
    .optional(),
  error: z
    .object({ code: z.number(), message: z.string() })
    .optional(),
})

/**
 * The answer shape the MCP `web_search` tool originally returned: a grounded
 * prose answer plus `url_citation` annotations.
 *
 * ACCEPTED, AND DISPATCHED ON PRESENCE. The server changed shape once already
 * (see `SearchGroupsInnerSchema`), and the change was silent on every caller —
 * each one catches `searchWeb` failures and continues without results, so a
 * shape error degraded `web` to "works, returns nothing" with only a
 * `consola.warn`. Keeping both shapes means the next upstream flip back cannot
 * re-break the tool; `parseInnerWebSearch` picks between them by whether
 * `search_result_groups` is an ARRAY, not by which schema happens to parse
 * first, so a future union of the two cannot be silently half-read.
 */
const LegacyInnerSchema = z.object({
  text: z.object({
    value: z.string(),
    // Upstream sometimes returns `null` instead of an absent field for the
    // no-results case. `.nullable().optional()` accepts undefined, null,
    // and a real array; readers must `?? []` before iterating.
    annotations: z
      .array(
        z.object({
          url_citation: z
            .object({ title: z.string(), url: z.string() })
            .optional(),
        }),
      )
      .nullable()
      .optional(),
  }),
  bing_searches: z.array(z.unknown()).nullable().optional(),
})

/**
 * One result row in the shape the MCP `web_search` tool returns NOW: raw
 * ranking output instead of a grounded answer. Every field is optional because
 * this is a third-party payload parsed for display, not a contract we own —
 * requiring any one of them is how the previous shape took the whole tool down.
 * `snippets` is an array of extracted passages, already markdown-ish and not
 * unescaped by us.
 */
const SearchGroupItemSchema = z.object({
  title: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  snippets: z.array(z.string()).nullable().optional(),
})

/**
 * The CURRENT `web_search` inner payload, observed live against
 * `api.githubcopilot.com/mcp`:
 *
 *   { search_result_groups: [{ search_result_type: "webResults", items: [...] }],
 *     error_message: null, no_results_message: null, cached: false }
 *
 * There is no prose answer at all, so `searchWeb` renders the rows into the
 * same `{content, references}` contract the legacy arm produces — every
 * consumer (the `/search` route, the three injection paths, the worker
 * `web_search` tool, the `/mcp` `web` tool) keeps reading one shape.
 *
 * `search_result_groups`, each group's `items`, and the KEY identifying the
 * shape are all REQUIRED — each `.nullable().optional()` below the top level is
 * a way for a nested rename to parse and be reported as "no results", which is
 * the same silent-empty failure this whole branch exists to end. The live
 * payload carries `items: []` (never null, never absent) when a group is empty,
 * so an absent or null `items` is evidence of a shape change and is allowed to
 * fail the arm. The trade-off is deliberate: a genuinely empty response that
 * arrives as `search_result_groups: null` reports an error naming the shape
 * instead of "no web results". A visible error an operator can act on beats a
 * confident lie, and every caller's fallback is "continue without results"
 * either way.
 */
const SearchGroupsInnerSchema = z.object({
  search_result_groups: z.array(
    z.object({
      search_result_type: z.string().nullable().optional(),
      items: z.array(SearchGroupItemSchema),
    }),
  ),
  error_message: z.string().nullable().optional(),
  no_results_message: z.string().nullable().optional(),
  cached: z.boolean().nullable().optional(),
})

const MAX_SEARCHES_PER_SECOND = 3
let searchTimestamps: Array<number> = []

// Single-flight chain serializes throttle checks. Without this, two
// concurrent searches can both read the timestamp array, both filter,
// both skip the await, and both push — doubling the QPS the throttle
// is supposed to enforce.
let throttleChain: Promise<void> = Promise.resolve()

async function throttleSearch(): Promise<void> {
  const myTurn = throttleChain.then(async () => {
    const now = Date.now()
    searchTimestamps = searchTimestamps.filter((t) => now - t < 1000)
    if (searchTimestamps.length >= MAX_SEARCHES_PER_SECOND) {
      const waitMs = 1000 - (now - searchTimestamps[0])
      if (waitMs > 0) {
        consola.debug(`Web search rate limited, waiting ${waitMs}ms`)
        await sleep(waitMs)
      }
    }
    searchTimestamps.push(Date.now())
  })
  throttleChain = myTurn.catch(() => {
    // errors don't break the chain — next caller starts fresh
  })
  return myTurn
}

function mcpHeaders(sid?: string): Record<string, string> {
  if (!state.githubToken) {
    throw new Error(
      "GitHub token missing — re-run auth flow. Web search uses the GitHub PAT (not the Copilot token); the on-disk token at ~/.local/share/github-router/github_token must be present.",
    )
  }
  // Match the GitHubCopilotChat/<version> User-Agent the rest of the
  // router sends (see api-config.ts:32). Sending "github-router/<version>"
  // breaks the VS-Code-stealth posture and broadcasts our identity to the
  // MCP server.
  const headers: Record<string, string> = {
    Authorization: `Bearer ${state.githubToken}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "X-MCP-Host": "copilot-cli",
    "X-MCP-Toolsets": "web_search",
    "Mcp-Protocol-Version": "2025-06-18",
    "user-agent": `GitHubCopilotChat/${copilotVersion(state)}`,
  }
  if (sid) headers["Mcp-Session-Id"] = sid
  return headers
}

async function postMcp(
  body: unknown,
  sid?: string,
  retry = true,
  signal?: AbortSignal,
): Promise<Response> {
  const url = `${copilotBaseUrl(state)}/mcp`
  // Shared transient-failure retry (429 / 5xx / network, backoff + jitter)
  // — replaces the prior one-shot 5xx-only retry that missed 429 and
  // network errors. `retry=false` callers get a single attempt.
  return fetchWithTransientRetry(
    () =>
      fetch(url, {
        method: "POST",
        headers: mcpHeaders(sid),
        body: JSON.stringify(body),
        signal,
      }),
    { signal, label: "web-search", attempts: retry ? 3 : 1 },
  )
}

/**
 * A citation URL is dropped when it is a Bing redirect for the query itself:
 * the same page is already above it in the list, and the URL carries the
 * user's search terms to a third party. Matched case-insensitively on the
 * substring both the legacy annotations and the current item list use.
 */
function isBingRedirect(url: string): boolean {
  return url.toLowerCase().includes("bing.com/search")
}

/**
 * A row is USABLE when it carries something a model can act on: a URL to visit
 * or a passage to read. A row with neither is a shape we do not understand.
 *
 * Dropping such a row silently is how a renamed field becomes "no results":
 * with `url`/`snippets` both optional, a payload whose `items` renamed `url` to
 * `link` parses fine, renders `N. (untitled result)` placeholders, and reports
 * an empty reference list. The caller cannot tell that from a genuine miss.
 * `parseInnerWebSearch` therefore counts the rows it saw and refuses to answer
 * "nothing found" when it saw rows it could not read.
 */
function isUsableRow(item: z.infer<typeof SearchGroupItemSchema>): boolean {
  if (item.url?.trim()) return true
  return (item.snippets ?? []).some((s) => s.trim().length > 0)
}

/**
 * Render one search-result row as the plain text a model reads.
 *
 * The row is a RANKING hit, not an answer, so it is rendered as one: title,
 * canonical URL, then the extracted passages verbatim. Blank lines separate
 * rows because every consumer concatenates this into a prompt block whose
 * only structure is what we put here.
 */
function formatSearchGroupItem(
  item: z.infer<typeof SearchGroupItemSchema>,
  index: number,
): string {
  const title = item.title?.trim()
  const url = item.url?.trim()
  const snippets = (item.snippets ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const lines = [title ? `${index}. ${title}` : `${index}. (untitled result)`]
  if (url) lines.push(url)
  if (snippets.length > 0) lines.push("", ...snippets)
  return lines.join("\n")
}

/**
 * Turn whichever inner payload the MCP `web_search` tool returned into the one
 * `{content, references}` contract `searchWeb` has always exposed.
 *
 * Two shapes, dispatched by PRESENCE of `search_result_groups`, not by parse
 * order. Order-dependence is a silent-misread hazard: `LegacyInnerSchema` only
 * requires `text.value`, so a future payload carrying both a generated
 * `text.value` AND ranked `search_result_groups` would be claimed by whichever
 * arm ran first and return prose with `references: []` — the exact
 * silent-empty failure this parser exists to end. `Array.isArray` (not `in` and
 * not a truthiness check) means a payload that renames the field still falls to
 * the legacy arm and still reports the renamed key by name.
 *
 * When NEITHER matches, the message names both schema failures in full, because
 * that string is the only signal an operator gets: every caller catches the
 * throw and continues without web results.
 */
function parseInnerWebSearch(
  innerRaw: unknown,
  callRes: Response,
): WebSearchResult & { shape: "legacy" | "search-groups" } {
  const legacy = LegacyInnerSchema.safeParse(innerRaw)
  // A ranked payload ALSO carries `text` on some responses, so the presence of
  // the groups array — not the success of the first arm — decides the shape.
  const looksLikeGroups =
    innerRaw !== null
    && typeof innerRaw === "object"
    && Array.isArray((innerRaw as { search_result_groups?: unknown }).search_result_groups)
  if (legacy.success && !looksLikeGroups) {
    const references: Array<{ title: string; url: string }> = []
    for (const ann of legacy.data.text.annotations ?? []) {
      const cite = ann.url_citation
      if (cite && !isBingRedirect(cite.url)) {
        references.push({ title: cite.title, url: cite.url })
      }
    }
    return { content: legacy.data.text.value, references, shape: "legacy" }
  }

  const groups = SearchGroupsInnerSchema.safeParse(innerRaw)
  if (!groups.success) {
    const describe = (error: z.ZodError | undefined) =>
      error === undefined
        ? // The legacy arm matched but lost the dispatch to a groups-shaped
          // payload that then failed its own schema. Say so, do not print
          // "undefined" where an operator expects a reason.
          "schema matched, but the payload was dispatched to the groups arm"
        : error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    throw new HTTPError(
      `MCP web_search: inner content shape changed (legacy: ${describe(legacy.error)} | search_result_groups: ${describe(groups.error)})`,
      callRes,
    )
  }

  // A tool-level failure can ride a 200 with empty groups; surface the reason
  // rather than an empty result block that reads like "no such page".
  const upstreamError = groups.data.error_message?.trim()
  if (upstreamError) {
    throw new HTTPError(`MCP web_search: ${upstreamError}`, callRes)
  }

  const seen = new Set<string>()
  const references: Array<{ title: string; url: string }> = []
  const blocks: Array<string> = []
  // Rows we could not read. A payload whose `items` renamed `url` to `link`
  // parses and would render "N. (untitled result)" placeholders with an empty
  // reference list — indistinguishable from a genuine miss once it reaches a
  // prompt. Counted rather than dropped so the branch below can refuse.
  let unreadableRows = 0
  for (const group of groups.data.search_result_groups) {
    for (const item of group.items) {
      if (!isUsableRow(item)) {
        unreadableRows += 1
        continue
      }
      // Block numbers index the rendered rows, so they stay 1..n even when a
      // row is dropped; the reference list is separately deduped by URL and is
      // not index-aligned with them by design.
      const url = item.url?.trim()
      if (url && !isBingRedirect(url) && !seen.has(url)) {
        seen.add(url)
        references.push({ title: item.title?.trim() || url, url })
      }
      blocks.push(formatSearchGroupItem(item, blocks.length + 1))
    }
  }

  if (unreadableRows > 0 && blocks.length === 0) {
    throw new HTTPError(
      `MCP web_search: ${unreadableRows} result row(s) carried no ` +
        "title, url, or snippet — the item field names changed",
      callRes,
    )
  }

  if (blocks.length === 0) {
    // `no_results_message` is the server explaining WHY (too recent, policy
    // blocked, index miss). Passing it through beats inventing a generic line.
    const noResults = groups.data.no_results_message?.trim()
    return {
      content: noResults || "No web results for this query.",
      references: [],
      shape: "search-groups",
    }
  }

  return {
    content: blocks.join("\n\n"),
    references,
    shape: "search-groups",
  }
}

export async function searchWeb(
  query: string,
  signal?: AbortSignal,
): Promise<WebSearchResult> {
  await throttleSearch()
  consola.info(`Web search (MCP): "${query.slice(0, 80)}"`)
  // Reject early on a pre-aborted signal — callers that wired in their
  // own AbortController (e.g. /mcp handler.ts:handleToolsCall) may have
  // already cancelled before throttleSearch resolved.
  if (signal?.aborted) {
    throw new Error("web search aborted before dispatch")
  }

  const callId = Math.floor(Math.random() * 1_000_000_000)
  let sid: string | undefined

  try {
    // 1. initialize
    const initRes = await postMcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          // Identify as the Copilot Chat extension, mirroring the User-Agent
          // and editor-plugin-version we send on every other request.
          clientInfo: {
            name: "GitHubCopilotChat",
            version: copilotVersion(state),
          },
        },
      },
      undefined,
      true,
      signal,
    )
    if (!initRes.ok) {
      consola.error("MCP initialize failed", initRes.status)
      throw new HTTPError("MCP initialize failed", initRes)
    }
    sid = initRes.headers.get("mcp-session-id") ?? undefined
    if (!sid) {
      throw new HTTPError(
        "MCP initialize: missing Mcp-Session-Id header",
        initRes,
      )
    }

    // 2. notifications/initialized — server returns 202 (no body)
    const notifRes = await postMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      sid,
      true,
      signal,
    )
    if (!notifRes.ok && notifRes.status !== 202) {
      consola.error("MCP notifications/initialized failed", notifRes.status)
      throw new HTTPError("MCP notifications/initialized failed", notifRes)
    }

    // 3. tools/call web_search — SSE stream of JSON-RPC events; match by id
    const callRes = await postMcp(
      {
        jsonrpc: "2.0",
        id: callId,
        method: "tools/call",
        params: {
          name: "web_search",
          arguments: { query },
        },
      },
      sid,
      true,
      signal,
    )
    if (!callRes.ok) {
      consola.error("MCP tools/call failed", callRes.status)
      throw new HTTPError("MCP tools/call failed", callRes)
    }

    let rpc: z.infer<typeof RpcSchema> | undefined
    let webSearchAicRecorded = false
    for await (const ev of events(callRes)) {
      // Bail mid-stream if the caller signalled abort. The fetch's
      // AbortSignal also tears down the underlying socket, but the
      // for-await iterator can still buffer a chunk or two before the
      // abort propagates — check explicitly so we don't decode bytes
      // we don't care about.
      if (signal?.aborted) {
        throw new Error("web search aborted during SSE stream")
      }
      if (!ev.data) continue
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(ev.data)
      } catch {
        continue
      }
      // Defensive: record only when upstream bills MCP search via
      // `copilot_usage` (no-op today; priced-latch skips zero frames and
      // the flag keeps exactly-once semantics across SSE frames).
      if (!webSearchAicRecorded) {
        const nano = extractAndRecordPricedAic("web_search", parsedJson)
        if (nano !== undefined) webSearchAicRecorded = true
      }
      const parsed = RpcSchema.safeParse(parsedJson)
      if (parsed.success && parsed.data.id === callId) {
        rpc = parsed.data
        break
      }
    }
    if (!rpc) {
      throw new HTTPError(
        "MCP tools/call: no matching response id in SSE stream",
        callRes,
      )
    }
    if (rpc.error) {
      throw new HTTPError(
        `MCP error ${rpc.error.code}: ${rpc.error.message}`,
        callRes,
      )
    }
    if (rpc.result?.isError) {
      throw new HTTPError("MCP web_search tool error", callRes)
    }

    const text = rpc.result?.content?.[0]?.text
    if (!text) {
      throw new HTTPError("MCP web_search: empty content", callRes)
    }

    let innerRaw: unknown
    try {
      innerRaw = JSON.parse(text)
    } catch (err) {
      throw new HTTPError(
        `MCP web_search: inner content not JSON: ${err instanceof Error ? err.message : String(err)}`,
        callRes,
      )
    }
    // safeParse: a raw ZodError thrown here would bypass forwardError's
    // HTTPError check and surface as a generic 500 instead of an Anthropic
    // shape error. Wrap explicitly.
    const result = parseInnerWebSearch(innerRaw, callRes)
    consola.debug(
      `Web search returned ${result.references.length} references (${result.shape} shape)`,
    )
    return { content: result.content, references: result.references }
  } finally {
    if (sid) {
      // Best-effort session teardown — never throw. Wrap header construction
      // in try{} too: if state.githubToken cleared between init and finally,
      // mcpHeaders(sid) throws synchronously BEFORE fetch is called and
      // .catch() never attaches, which would mask the original error.
      // Teardown intentionally does NOT propagate the caller's
      // AbortSignal — the original request may have been cancelled, but
      // we still want to release the upstream session if at all possible.
      try {
        void fetch(`${copilotBaseUrl(state)}/mcp`, {
          method: "DELETE",
          headers: mcpHeaders(sid),
        }).catch(() => {
          // ignore
        })
      } catch {
        // mcpHeaders threw (token cleared); skip teardown
      }
    }
  }
}

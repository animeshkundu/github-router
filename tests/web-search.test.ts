import { test, expect, mock, beforeEach, afterEach } from "bun:test"

import { HTTPError } from "../src/lib/error"
import { state } from "../src/lib/state"
import { searchWeb } from "../src/services/copilot/web-search"

// Mock state — searchWeb uses state.githubToken (NOT copilotToken).
state.githubToken = "ghu_test"
state.copilotToken = "test-copilot-token"
state.vsCodeVersion = "1.0.0"
state.copilotVersion = "0.43.0"
state.accountType = "individual"

const originalFetch = globalThis.fetch

interface FetchOpts {
  method?: string
  headers?: Record<string, string>
  body?: string
}

/** Build an SSE response body. Each entry becomes `event: message\ndata: <json>\n\n`. */
function sseBody(events: Array<unknown>): string {
  return (
    events
      .map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`)
      .join("") + "\n"
  )
}

/** Standard inner-text payload (the tool result body). */
const innerTextOk = {
  type: "output_text",
  text: {
    value: "Hono latest is 4.12.15.",
    annotations: [
      {
        url_citation: {
          title: "hono - npm",
          url: "https://www.npmjs.com/package/hono",
        },
      },
      {
        url_citation: {
          title: "Bing search results",
          url: "https://www.bing.com/search?q=hono",
        },
      },
    ],
  },
  bing_searches: [
    {
      text: "Hono npm latest version",
      url: "https://www.bing.com/search?q=hono+npm",
    },
  ],
}

/**
 * Build a fetch mock that responds to MCP requests by JSON-RPC method.
 * `callId` is the id used for tools/call (must match what searchWeb generates;
 * we don't know it ahead of time, so we read it back from the request body).
 */
function makeMcpMock(opts: {
  initStatus?: number
  initBody?: string | null
  initSessionId?: string | null
  notifStatus?: number
  callStatus?: number
  /** Build the SSE events for tools/call given the request body's id. */
  callEvents?: (callId: number) => Array<unknown>
}) {
  const calls: Array<{ url: string; opts: FetchOpts; body: unknown }> = []

  const fn = mock(async (url: string, init?: FetchOpts) => {
    const method = init?.method ?? "GET"
    let parsedBody: unknown = undefined
    if (init?.body) {
      try {
        parsedBody = JSON.parse(init.body)
      } catch {
        parsedBody = init.body
      }
    }
    calls.push({ url, opts: init ?? {}, body: parsedBody })

    // Session teardown — best-effort, return 204.
    if (method === "DELETE") {
      return new Response(null, { status: 204 })
    }

    const rpcMethod =
      typeof parsedBody === "object"
      && parsedBody !== null
      && "method" in parsedBody
        ? (parsedBody as { method: string }).method
        : undefined

    if (rpcMethod === "initialize") {
      const status = opts.initStatus ?? 200
      const sid =
        opts.initSessionId === undefined ? "test-sid" : opts.initSessionId
      const headers: Record<string, string> = {
        "content-type": "application/json",
      }
      if (sid !== null) headers["mcp-session-id"] = sid
      const body =
        opts.initBody !== undefined
          ? opts.initBody
          : JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2024-11-05", capabilities: {} },
            })
      return new Response(body, { status, headers })
    }

    if (rpcMethod === "notifications/initialized") {
      return new Response(null, { status: opts.notifStatus ?? 202 })
    }

    if (rpcMethod === "tools/call") {
      const callId =
        typeof parsedBody === "object"
        && parsedBody !== null
        && "id" in parsedBody
          ? Number((parsedBody as { id: number }).id)
          : 0
      const status = opts.callStatus ?? 200
      const events = opts.callEvents
        ? opts.callEvents(callId)
        : [
            {
              jsonrpc: "2.0",
              id: callId,
              result: {
                content: [{ type: "text", text: JSON.stringify(innerTextOk) }],
              },
            },
          ]
      return new Response(sseBody(events), {
        status,
        headers: {
          "content-type": "text/event-stream",
        },
      })
    }

    return new Response("unexpected", { status: 500 })
  })

  return { fn, calls }
}

beforeEach(() => {
  state.githubToken = "ghu_test"
})

afterEach(() => {
  globalThis.fetch = originalFetch
  state.githubToken = "ghu_test"
})

test("searchWeb success: returns parsed value + references with bing.com filtered", async () => {
  const { fn, calls } = makeMcpMock({})
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("Hono latest version")
  expect(result.content).toBe("Hono latest is 4.12.15.")
  // Only the npm reference — bing.com/search is filtered.
  expect(result.references).toEqual([
    { title: "hono - npm", url: "https://www.npmjs.com/package/hono" },
  ])

  // Verify auth + headers on the initialize call.
  const initCall = calls.find(
    (c) =>
      typeof c.body === "object"
      && c.body !== null
      && (c.body as { method?: string }).method === "initialize",
  )
  expect(initCall).toBeDefined()
  const initHeaders = initCall!.opts.headers!
  expect(initHeaders.Authorization).toBe("Bearer ghu_test")
  expect(initHeaders["X-MCP-Host"]).toBe("copilot-cli")
  expect(initHeaders["X-MCP-Toolsets"]).toBe("web_search")
  expect(initHeaders["Mcp-Protocol-Version"]).toBe("2025-06-18")
  expect(initHeaders.accept).toBe("application/json, text/event-stream")

  // Verify Mcp-Session-Id propagated to subsequent calls.
  const notifCall = calls.find(
    (c) =>
      typeof c.body === "object"
      && c.body !== null
      && (c.body as { method?: string }).method === "notifications/initialized",
  )
  expect(notifCall).toBeDefined()
  expect(notifCall!.opts.headers!["Mcp-Session-Id"]).toBe("test-sid")

  const toolCall = calls.find(
    (c) =>
      typeof c.body === "object"
      && c.body !== null
      && (c.body as { method?: string }).method === "tools/call",
  )
  expect(toolCall).toBeDefined()
  expect(toolCall!.opts.headers!["Mcp-Session-Id"]).toBe("test-sid")
  expect((toolCall!.body as { params: { name: string } }).params.name).toBe(
    "web_search",
  )
})

test("searchWeb throws HTTPError when initialize returns 401", async () => {
  const { fn } = makeMcpMock({
    initStatus: 401,
    initBody: JSON.stringify({
      error: { code: 401, message: "Token is not authorized" },
    }),
    initSessionId: null,
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).response.status).toBe(401)
})

test("searchWeb throws HTTPError on JSON-RPC error envelope (-32602 unknown tool)", async () => {
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      {
        jsonrpc: "2.0",
        id: callId,
        error: { code: -32602, message: 'unknown tool "web_search"' },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).message).toContain("-32602")
  expect((caught as HTTPError).message).toContain("unknown tool")
})

test("searchWeb throws HTTPError on result.isError:true", async () => {
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      {
        jsonrpc: "2.0",
        id: callId,
        result: {
          isError: true,
          content: [{ type: "text", text: '{"error":"rate limited"}' }],
        },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).message).toBe("MCP web_search tool error")
})

test("searchWeb throws HTTPError when content array is empty", async () => {
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      {
        jsonrpc: "2.0",
        id: callId,
        result: { content: [] },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).message).toContain("empty content")
})

test("searchWeb throws clear error when state.githubToken is undefined", async () => {
  state.githubToken = undefined
  // Even though we set fetch, the throw happens before fetch is called.
  const { fn } = makeMcpMock({})
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(Error)
  expect((caught as Error).message).toContain("re-run auth flow")
  expect((caught as Error).message).toContain("github_token")
  // Fetch should not have been called.
  expect(fn).not.toHaveBeenCalled()
})

test("searchWeb filters bing.com/search URLs from references", async () => {
  const inner = {
    type: "output_text",
    text: {
      value: "answer",
      annotations: [
        {
          url_citation: {
            title: "Bing",
            url: "https://www.bing.com/search?q=foo",
          },
        },
        {
          url_citation: { title: "Real", url: "https://example.com/page" },
        },
      ],
    },
    bing_searches: [],
  }
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      {
        jsonrpc: "2.0",
        id: callId,
        result: {
          content: [{ type: "text", text: JSON.stringify(inner) }],
        },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.references).toEqual([
    { title: "Real", url: "https://example.com/page" },
  ])
})

test("searchWeb matches by id even with non-matching events earlier in stream", async () => {
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      // Progress / unrelated event first — must not poison the result.
      {
        jsonrpc: "2.0",
        id: 999,
        result: {
          content: [
            { type: "text", text: JSON.stringify({ wrong: "wrong-payload" }) },
          ],
        },
      },
      // Real result with the matching id.
      {
        jsonrpc: "2.0",
        id: callId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                type: "output_text",
                text: {
                  value: "correct answer",
                  annotations: [
                    {
                      url_citation: {
                        title: "Doc",
                        url: "https://example.com/doc",
                      },
                    },
                  ],
                },
              }),
            },
          ],
        },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toBe("correct answer")
  expect(result.references).toEqual([
    { title: "Doc", url: "https://example.com/doc" },
  ])
})

test("searchWeb accepts null for annotations and bing_searches (no-results case)", async () => {
  // Upstream MCP started returning `null` instead of omitting these fields
  // when there are no results. The Zod schema must accept null/undefined/array
  // — otherwise the proxy spams the warn log on every empty-result query.
  const inner = {
    type: "output_text",
    text: { value: "no relevant info found", annotations: null },
    bing_searches: null,
  }
  const { fn } = makeMcpMock({
    callEvents: (callId) => [
      {
        jsonrpc: "2.0",
        id: callId,
        result: {
          content: [{ type: "text", text: JSON.stringify(inner) }],
        },
      },
    ],
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toBe("no relevant info found")
  expect(result.references).toEqual([])
})

// ---------------------------------------------------------------------------
// The `search_result_groups` shape.
//
// Upstream switched the inner payload of the `web_search` MCP tool from a
// grounded answer (`text.value` + `url_citation` annotations) to raw ranking
// output. Every caller catches `searchWeb` failures and continues without
// results, so the old strict schema turned a silent upstream change into a
// silently empty `web` tool. These tests pin both arms.
// ---------------------------------------------------------------------------

/** Wrap an inner payload the way the MCP tool does: JSON inside a text block. */
function sseWithInner(inner: unknown) {
  return (callId: number) => [
    {
      jsonrpc: "2.0",
      id: callId,
      result: { content: [{ type: "text", text: JSON.stringify(inner) }] },
    },
  ]
}

/**
 * A payload captured live from `api.githubcopilot.com/mcp`. Field-for-field
 * real, trimmed to two rows: the extra keys (`index`, `semantic_document`,
 * `crawled_at`, `raw_data`, `safety_signal`) are the ones the schema must
 * tolerate without naming.
 */
const searchGroupsOk = {
  search_result_groups: [
    {
      search_result_type: "webResults",
      items: [
        {
          index: null,
          title: "Usage limits for GitHub Copilot - GitHub Docs",
          snippets: [
            "GitHub uses rate limits to ensure everyone has fair access.",
          ],
          semantic_document: null,
          url: "https://docs.github.com/copilot/concepts/rate-limits",
          last_updated_date: null,
          crawled_at: "2026-12-13T08:18:00.0000000Z",
          language: "en",
          raw_data: null,
          safety_signal: { is_adult: false },
        },
        {
          index: null,
          title: "Bing",
          snippets: ["noise"],
          semantic_document: null,
          url: "https://www.bing.com/search?q=copilot+rate+limits",
          last_updated_date: null,
          crawled_at: null,
          language: "en",
          raw_data: null,
          safety_signal: null,
        },
        {
          index: null,
          title: null,
          snippets: null,
          semantic_document: null,
          url: "https://example.com/untitled",
          last_updated_date: null,
          crawled_at: null,
          language: null,
          raw_data: null,
          safety_signal: null,
        },
      ],
    },
  ],
  error_message: null,
  no_results_message: null,
  cached: false,
}

test("searchWeb renders the search_result_groups shape as text + references", async () => {
  const { fn } = makeMcpMock({ callEvents: sseWithInner(searchGroupsOk) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("github copilot rate limits")

  // References keep document order, drop the bing redirect, and fall back to
  // the URL as the title when the row carries none.
  expect(result.references).toEqual([
    {
      title: "Usage limits for GitHub Copilot - GitHub Docs",
      url: "https://docs.github.com/copilot/concepts/rate-limits",
    },
    { title: "https://example.com/untitled", url: "https://example.com/untitled" },
  ])

  // Rows render as title, URL, then passages; a null title and null snippets
  // must not produce "null" text or a crash.
  expect(result.content).toContain(
    "1. Usage limits for GitHub Copilot - GitHub Docs\nhttps://docs.github.com/copilot/concepts/rate-limits",
  )
  expect(result.content).toContain(
    "GitHub uses rate limits to ensure everyone has fair access.",
  )
  expect(result.content).toContain("3. (untitled result)\nhttps://example.com/untitled")
  expect(result.content).not.toContain("null")
})

test("a payload carrying BOTH shapes resolves to the ranked one", async () => {
  // The reason the dispatch is by presence and not by parse order. A future
  // upstream payload that keeps a generated `text.value` AND ships ranked groups
  // would, under a first-arm-wins parser, be read as legacy: prose plus an empty
  // reference list — the silent-empty failure class this parser exists to end.
  const both = {
    ...searchGroupsOk,
    text: { value: "A generated summary that must NOT win.", annotations: null },
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(both) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).not.toContain("must NOT win")
  expect(result.content).toContain("https://docs.github.com/copilot/concepts/rate-limits")
  expect(result.references.length).toBeGreaterThan(0)
})

test("searchWeb dedupes repeated URLs across search_result_groups", async () => {
  const dup = {
    search_result_groups: [
      {
        search_result_type: "webResults",
        items: [{ title: "A", url: "https://example.com/a", snippets: ["one"] }],
      },
      {
        search_result_type: "webResults",
        items: [{ title: "A again", url: "https://example.com/a", snippets: ["two"] }],
      },
    ],
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(dup) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.references).toEqual([{ title: "A", url: "https://example.com/a" }])
  // Both rows still reach the model: the passages differ even though the URL
  // does not, and dropping one would lose the second snippet.
  expect(result.content).toContain("one")
  expect(result.content).toContain("two")
})

test("searchWeb passes through no_results_message when no rows came back", async () => {
  const empty = {
    search_result_groups: [{ search_result_type: "webResults", items: [] }],
    error_message: null,
    no_results_message: "No results found — the index has nothing this recent.",
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(empty) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toBe(
    "No results found — the index has nothing this recent.",
  )
  expect(result.references).toEqual([])
})

test("searchWeb falls back to a generic line when groups carry neither rows nor message", async () => {
  const { fn } = makeMcpMock({ callEvents: sseWithInner({ search_result_groups: [] }) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toBe("No web results for this query.")
  expect(result.references).toEqual([])
})

test("searchWeb surfaces error_message as an HTTPError, not an empty result", async () => {
  const failed = {
    search_result_groups: [],
    error_message: "upstream search backend unavailable",
    no_results_message: null,
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(failed) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).message).toContain("upstream search backend unavailable")
})

test("searchWeb names BOTH arms when the inner payload matches neither shape", async () => {
  // The message is the only signal an operator gets: every caller catches and
  // continues without results, so a bare "shape changed" would not say which
  // schema to update.
  const { fn } = makeMcpMock({ callEvents: sseWithInner({ mystery: true }) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  const msg = (caught as HTTPError).message
  expect(msg).toContain("inner content shape changed")
  expect(msg).toContain("legacy:")
  expect(msg).toContain("search_result_groups:")
})

test("a nested shape change is an error, not 'no results'", async () => {
  // `items` is required by the schema. With it `.nullable().optional()`, a
  // payload whose groups renamed `items` would parse and answer "No web
  // results", which is indistinguishable from a genuine miss once it reaches a
  // prompt — the same silent-empty failure the two-arm parser exists to end.
  for (const inner of [
    { search_result_groups: null },
    { search_result_groups: [{ search_result_type: "webResults" }] },
    { search_result_groups: [{ items: null }] },
  ]) {
    const { fn } = makeMcpMock({ callEvents: sseWithInner(inner) })
    // @ts-expect-error - mock fetch
    globalThis.fetch = fn

    let caught: unknown
    try {
      await searchWeb("query")
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(HTTPError)
    expect((caught as HTTPError).message).toContain("inner content shape changed")
    expect((caught as HTTPError).message).toContain("search_result_groups:")
  }
})

test("a payload with BOTH shapes whose groups arm is broken names why legacy lost", async () => {
  // The dispatch is by presence, so a groups-shaped payload that also carries a
  // usable `text.value` is routed to the groups arm. When THAT arm fails, the
  // error message must still explain itself: printing "legacy: undefined" would
  // tell an operator the legacy schema failed when it actually matched.
  const { fn } = makeMcpMock({
    callEvents: sseWithInner({
      text: { value: "a summary", annotations: null },
      search_result_groups: [{ search_result_type: "webResults" }],
    }),
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  const msg = (caught as HTTPError).message
  expect(msg).toContain("inner content shape changed")
  expect(msg).toContain("dispatched to the groups arm")
  expect(msg).not.toContain("legacy: undefined")
  expect(msg).toContain("search_result_groups:")
})

test("an empty items array is still a genuine 'no results'", async () => {
  // The live payload sends `items: []` for an empty group. That is evidence of
  // nothing, not evidence of a shape change, so it must stay a miss — otherwise
  // the required-`items` rule above would turn every empty answer into an
  // error.
  const { fn } = makeMcpMock({
    callEvents: sseWithInner({ search_result_groups: [{ items: [] }] }),
  })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toBe("No web results for this query.")
  expect(result.references).toEqual([])
})

test("rows whose fields were all renamed are an error, not placeholder hits", async () => {
  // Every item field is optional for display tolerance, so an upstream rename
  // (url -> link) parses. Rendering `N. (untitled result)` lines with an empty
  // reference list looks exactly like a successful but useless search; the
  // model then cites nothing or invents a URL. Refusing is the honest answer.
  const renamed = {
    search_result_groups: [
      {
        search_result_type: "webResults",
        items: [
          { link: "https://example.com/a", description: "passage one" },
          { link: "https://example.com/b", description: "passage two" },
        ],
      },
    ],
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(renamed) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  let caught: unknown
  try {
    await searchWeb("query")
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).message).toContain("2 result row(s) carried no")
  expect((caught as HTTPError).message).toContain("item field names changed")
})

test("an unreadable row is dropped without failing a search that has readable ones", async () => {
  // Partial drift is the ordinary case: one row lacks a URL and snippet while
  // the rest are fine. Throwing away three good hits to complain about one
  // would make the tool worse than the payload.
  const partial = {
    search_result_groups: [
      {
        search_result_type: "webResults",
        items: [
          { title: "Good", url: "https://example.com/good", snippets: ["a passage"] },
          { link: "https://example.com/drifted" },
        ],
      },
    ],
  }
  const { fn } = makeMcpMock({ callEvents: sseWithInner(partial) })
  // @ts-expect-error - mock fetch
  globalThis.fetch = fn

  const result = await searchWeb("query")
  expect(result.content).toContain("https://example.com/good")
  // Block numbering stays contiguous over rendered rows, so a dropped row does
  // not leave a gap the model would read as truncation.
  expect(result.content).toContain("1. Good")
  expect(result.content).not.toContain("untitled result")
  expect(result.references).toEqual([
    { title: "Good", url: "https://example.com/good" },
  ])
})

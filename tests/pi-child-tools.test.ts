import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  PI_DATA_READ_EXTENSION_AGENT_REF,
  PI_DATA_READ_EXTENSION_PATH,
  PI_DATA_WRITE_EXTENSION_AGENT_REF,
  PI_DATA_WRITE_EXTENSION_PATH,
  assignPiChildToolNames,
  buildPiChildDataExtensionSource,
  isPiChildSchemaDeclarable,
  normalizePiChildSchema,
  resolvePiChildDataGrants,
  type PiChildToolDescriptor,
} from "../src/lib/pi-child-tools"
import { buildPiAgentFiles, buildPiAppendSystem } from "../src/lib/pi-models-settings"
import type { NonPersonaMcpTool } from "../src/lib/peer-mcp-personas"
import { validateToolArguments } from "../src/vendor/pi/ai/utils/validation.ts"
import type { Tool, ToolCall } from "../src/vendor/pi/ai/types.ts"

// Same sandbox discipline as tests/pi-search-tools.test.ts: inside the repo
// (Bun's loader + /var/folders), pid-unique, and fetch restored after each
// test so a stub cannot leak into a real-HTTP suite sharing the process.
const SANDBOX = join(
  process.cwd(),
  "node_modules",
  ".cache",
  `gh-router-pi-child-${process.pid}`,
)
mkdirSync(SANDBOX, { recursive: true })
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

const REAL_FETCH = globalThis.fetch
const HOOK_ENV = ["GH_ROUTER_HOOK_MCP_URL", "GH_ROUTER_HOOK_NONCE", "GH_ROUTER_WORKSPACE"] as const
const SAVED_ENV = new Map(HOOK_ENV.map((key) => [key, process.env[key]]))
afterEach(() => {
  globalThis.fetch = REAL_FETCH
  for (const [key, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function fakeEntry(partial: {
  toolNameHttp: string
  group: NonPersonaMcpTool["group"]
  capability?: NonPersonaMcpTool["capability"]
  description?: string
  inputSchema?: Record<string, unknown>
}): NonPersonaMcpTool {
  return {
    toolNameHttp: partial.toolNameHttp,
    group: partial.group,
    capability: partial.capability,
    description: partial.description ?? `${partial.toolNameHttp} (fixture)`,
    inputSchema: partial.inputSchema ?? {
      type: "object",
      properties: { query: { type: "string" } },
    },
    handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  } as NonPersonaMcpTool
}

const KUSTO_Q = "mcp__gh_router_kusto__query"
const ADO_PROJECTS = "mcp__gh_router_ado__core_list_projects"

describe("pi child tool naming", () => {
  test("names mirror the lead's MCP names (mcp__gh_router_<group>__<tool>)", () => {
    const names = assignPiChildToolNames("ado", ["core.list-work items", "get_pull_request"])
    expect(names.get("core.list-work items")).toBe("mcp__gh_router_ado__core_list_work_items")
    expect(names.get("get_pull_request")).toBe("mcp__gh_router_ado__get_pull_request")
  })

  test("sanitized collisions ALL get the hash suffix", () => {
    const names = assignPiChildToolNames("kusto", ["a-b", "a_b"])
    const a = names.get("a-b")!
    const b = names.get("a_b")!
    expect(a).not.toBe(b)
    expect(a).toMatch(/^mcp__gh_router_kusto__a_b_[0-9a-f]{8}$/)
    expect(b).toMatch(/^mcp__gh_router_kusto__a_b_[0-9a-f]{8}$/)
    // Reversed input order must assign the same names to the same tools.
    const reversed = assignPiChildToolNames("kusto", ["a_b", "a-b"])
    expect(reversed.get("a-b")).toBe(a)
    expect(reversed.get("a_b")).toBe(b)
  })

  test("over-length names truncate to the 64-char provider ceiling with a hash", () => {
    const long = "x".repeat(80)
    const names = assignPiChildToolNames("cloudagent", [long])
    const name = names.get(long)!
    expect(name.length).toBe(64)
    expect(name).toMatch(/_[0-9a-f]{8}$/)
    // Same hash input as Pi's createMcpToolName (server key + wire): the
    // hashed child name is byte-identical to the lead's name for this tool.
    expect(name.endsWith("_4fc5440b")).toBe(true)
    expect(name).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  test("the 64/65 boundary: exactly 64 stays plain, 65 gets the hash", () => {
    // Prefix "mcp__gh_router_ado__" is 20 chars.
    const exactWire = "y".repeat(44)
    const overWire = "y".repeat(45)
    const names = assignPiChildToolNames("ado", [exactWire, overWire])
    expect(names.get(exactWire)).toBe(`mcp__gh_router_ado__${exactWire}`)
    expect(names.get(exactWire)!.length).toBe(64)
    expect(names.get(overWire)).not.toBe(`mcp__gh_router_ado__${overWire}`)
    expect(names.get(overWire)!.length).toBe(64)
  })
})

describe("pi child schema hygiene", () => {
  test("declarable: ordinary schemas and enum/const values pass", () => {
    expect(
      isPiChildSchemaDeclarable({
        type: "object",
        properties: {
          "a-b.c": { type: "string", enum: ["$vectorSearch", "StartTime<"] },
          nested: { type: "object", properties: { ok_name: { type: "number" } } },
        },
      }),
    ).toBe(true)
  })

  test("not declarable: a provider-rejected property name at any depth", () => {
    expect(
      isPiChildSchemaDeclarable({
        type: "object",
        properties: { $vectorSearch: { type: "string" } },
      }),
    ).toBe(false)
    expect(
      isPiChildSchemaDeclarable({
        type: "object",
        properties: {
          outer: { type: "object", properties: { "bad<name": { type: "string" } } },
        },
      }),
    ).toBe(false)
    // The provider ceiling itself: 64 chars passes, 65 does not.
    expect(
      isPiChildSchemaDeclarable({
        type: "object",
        properties: { ["a".repeat(64)]: { type: "string" } },
      }),
    ).toBe(true)
    expect(
      isPiChildSchemaDeclarable({
        type: "object",
        properties: { ["a".repeat(65)]: { type: "string" } },
      }),
    ).toBe(false)
  })

  test("normalize: type and properties are always present", () => {
    expect(normalizePiChildSchema({})).toEqual({ type: "object", properties: {} })
    expect(normalizePiChildSchema("nope")).toEqual({ type: "object", properties: {} })
    expect(normalizePiChildSchema({ type: "object", properties: { a: {} } })).toEqual({
      type: "object",
      properties: { a: {} },
    })
  })
})

describe("resolvePiChildDataGrants", () => {
  const adoEntries = [
    fakeEntry({ toolNameHttp: "core_list_projects", group: "ado", capability: "ado" }),
  ]
  const workiqEntries = [
    fakeEntry({ toolNameHttp: "ask", group: "workiq", capability: "workiq" }),
    fakeEntry({ toolNameHttp: "delete_entity", group: "workiq", capability: "workiq" }),
  ]
  const allPublished = new Set(["ado", "kusto", "workiq", "cloudagent"])

  test("read roles get kusto + cloudagent-read + workiq-read; writer adds ado/workiq full", () => {
    const grants = resolvePiChildDataGrants({
      publishedGroups: allPublished,
      adoEntries,
      workiqEntries,
      adoReadOnly: true,
    })
    expect(grants.readNames).toContain(KUSTO_Q)
    expect(grants.readNames).toContain("mcp__gh_router_cloudagent__list_jobs")
    expect(grants.readNames).not.toContain("mcp__gh_router_cloudagent__create_job")
    expect(grants.readNames).not.toContain("mcp__gh_router_cloudagent__create_pr_job")
    expect(grants.readNames).not.toContain("mcp__gh_router_cloudagent__cancel_job")
    expect(grants.readNames).toContain("mcp__gh_router_workiq__ask")
    expect(grants.readNames).not.toContain("mcp__gh_router_workiq__delete_entity")
    expect(grants.writeNames).toContain("mcp__gh_router_workiq__delete_entity")
    expect(grants.readNames).toContain(ADO_PROJECTS)
    expect(grants.anyGranted).toBe(true)
    // The extension registers the union; writer list is the superset here.
    expect(grants.union.map((d) => d.name)).toEqual(grants.writeNames)
  })

  test("ado write mode: read roles lose the ado grant entirely, writer keeps it", () => {
    const grants = resolvePiChildDataGrants({
      publishedGroups: allPublished,
      adoEntries,
      workiqEntries,
      adoReadOnly: false,
    })
    expect(grants.readNames.some((n) => n.startsWith("mcp__gh_router_ado__"))).toBe(false)
    expect(grants.writeNames).toContain(ADO_PROJECTS)
  })

  test("unpublished groups grant nothing, whatever the snapshots hold", () => {
    const grants = resolvePiChildDataGrants({
      publishedGroups: new Set(["kusto"]),
      adoEntries,
      workiqEntries,
      adoReadOnly: true,
    })
    expect(grants.readNames.some((n) => n.startsWith("mcp__gh_router_ado__"))).toBe(false)
    expect(grants.readNames.some((n) => n.startsWith("mcp__gh_router_workiq__"))).toBe(false)
    expect(grants.readNames).toContain(KUSTO_Q)

    const none = resolvePiChildDataGrants({
      publishedGroups: new Set<string>(),
      adoEntries: [],
      workiqEntries: [],
      adoReadOnly: true,
    })
    expect(none.anyGranted).toBe(false)
    expect(none.union).toEqual([])
  })

  test("workiq read grant is an ALLOWLIST: alias read tool in, unknown future tool out", () => {
    const entries = [
      // Exposed name for wire `list_agents` — the alias the allowlist must map.
      fakeEntry({ toolNameHttp: "agents", group: "workiq", capability: "workiq" }),
      // A hypothetical future mutating tool in a --workiq-write snapshot:
      // subtraction would leak it to read roles; the allowlist must not.
      fakeEntry({ toolNameHttp: "archive_entity", group: "workiq", capability: "workiq" }),
    ]
    const grants = resolvePiChildDataGrants({
      publishedGroups: new Set(["workiq"]),
      adoEntries: [],
      workiqEntries: entries,
      adoReadOnly: true,
    })
    expect(grants.readNames).toEqual(["mcp__gh_router_workiq__agents"])
    expect(grants.writeNames).toContain("mcp__gh_router_workiq__archive_entity")
  })

  test("a non-string upstream description falls back instead of throwing", () => {
    const weird = fakeEntry({
      toolNameHttp: "core_x",
      group: "ado",
      capability: "ado",
      description: 42 as unknown as string,
    })
    const grants = resolvePiChildDataGrants({
      publishedGroups: new Set(["ado"]),
      adoEntries: [weird],
      workiqEntries: [],
      adoReadOnly: true,
    })
    expect(grants.read[0]!.description).toBe("ADO core_x tool.")
  })

  test("a non-declarable upstream schema is dropped with a reason, not emitted", () => {
    const bad = fakeEntry({
      toolNameHttp: "core_search",
      group: "ado",
      capability: "ado",
      inputSchema: { type: "object", properties: { $bad: { type: "string" } } },
    })
    const grants = resolvePiChildDataGrants({
      publishedGroups: new Set(["ado"]),
      adoEntries: [bad],
      workiqEntries: [],
      adoReadOnly: true,
    })
    expect(grants.anyGranted).toBe(false)
    expect(grants.dropped).toEqual([
      { group: "ado", name: "core_search", reason: "schema has a property name no provider accepts" },
    ])
  })
})

describe("pi child data extension source", () => {
  const grants = resolvePiChildDataGrants({
    publishedGroups: new Set(["ado", "kusto"]),
    adoEntries: [fakeEntry({ toolNameHttp: "core_list_projects", group: "ado", capability: "ado" })],
    workiqEntries: [],
    adoReadOnly: true,
  })

  test("is syntactically valid and imports nothing (both forms)", () => {
    for (const defer of [false, true]) {
      const src = buildPiChildDataExtensionSource({ tools: grants.union, defer })
      expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(src)).not.toThrow()
      expect(src).not.toMatch(/^\s*import\s/m)
      expect(src).not.toContain("require(")
    }
  })

  test("tool_search is registered only in the deferred form", () => {
    const deferred = buildPiChildDataExtensionSource({ tools: grants.union, defer: true })
    const direct = buildPiChildDataExtensionSource({ tools: grants.union, defer: false })
    expect(deferred).toContain(`name: "tool_search"`)
    expect(deferred).toContain(`exposure: "deferred"`)
    expect(direct).not.toContain(`name: "tool_search"`)
  })

  test("the agent-relative refs resolve onto the write paths", () => {
    expect(PI_DATA_READ_EXTENSION_AGENT_REF).toBe("../child-extensions/gh-router-data-read/index.ts")
    expect(PI_DATA_WRITE_EXTENSION_AGENT_REF).toBe("../child-extensions/gh-router-data-write/index.ts")
    expect(join("agents", PI_DATA_READ_EXTENSION_AGENT_REF)).toBe(join(PI_DATA_READ_EXTENSION_PATH))
    expect(join("agents", PI_DATA_WRITE_EXTENSION_AGENT_REF)).toBe(join(PI_DATA_WRITE_EXTENSION_PATH))
  })
})

describe("pi child data extension: runtime behaviour", () => {
  type ToolDef = {
    name: string
    label?: string
    description: string
    parameters: Record<string, unknown>
    exposure?: string
    reachesTools?: () => string
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (partial: unknown) => void,
    ) => Promise<{ content: Array<{ type: string; text: string }>; details?: { loaded?: Array<string> }; isError?: boolean }>
  }

  async function loadTools(
    tools: Array<PiChildToolDescriptor>,
    opts: { defer?: boolean; withActivation?: boolean } = {},
  ): Promise<{ tools: Array<ToolDef>; active: Set<string> }> {
    const file = join(SANDBOX, `index-${randomUUID()}.ts`)
    writeFileSync(file, buildPiChildDataExtensionSource({ tools, defer: opts.defer === true }), "utf8")
    const mod = (await import(file)) as { default?: unknown }
    expect(typeof mod.default).toBe("function")
    const captured: Array<ToolDef> = []
    const active = new Set<string>(["read", "tool_search"])
    const stub: Record<string, unknown> = {
      registerTool: (def: ToolDef) => captured.push(def),
    }
    if (opts.withActivation !== false) {
      stub.getActiveTools = () => [...active]
      stub.setActiveTools = (names: Array<string>) => {
        active.clear()
        for (const n of names) active.add(n)
      }
    }
    ;(mod.default as (pi: unknown) => void)(stub)
    return { tools: captured, active }
  }

  const grants = resolvePiChildDataGrants({
    publishedGroups: new Set(["ado", "kusto"]),
    adoEntries: [fakeEntry({ toolNameHttp: "core_list_projects", group: "ado", capability: "ado" })],
    workiqEntries: [],
    adoReadOnly: true,
  })

  test("direct form: execute forwards the WIRE name to /mcp/<group>", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    process.env.GH_ROUTER_WORKSPACE = "/repo"
    const seen: Array<{ url: string; auth: string; ws: string; body: { params: { name: string; arguments: unknown } } }> = []
    globalThis.fetch = (async (target: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      seen.push({
        url: String(target),
        auth: headers.authorization,
        ws: headers["X-GH-Workspace"],
        body: JSON.parse(String(init.body)) as { params: { name: string; arguments: unknown } },
      })
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "HIT" }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof globalThis.fetch

    const { tools } = await loadTools(grants.union)
    const names = tools.map((t) => t.name)
    expect(names).toContain(KUSTO_Q)
    expect(names).toContain(ADO_PROJECTS)
    expect(tools.find((t) => t.name === KUSTO_Q)!.exposure).toBeUndefined()

    const query = tools.find((t) => t.name === KUSTO_Q)!
    const result = await query.execute("call-1", { csl: "T | take 1" }, undefined, () => {})
    expect(result).toEqual({ content: [{ type: "text", text: "HIT" }], details: {}, isError: false })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe("http://127.0.0.1:9/mcp/kusto")
    expect(seen[0]!.body.params.name).toBe("query")
    expect(seen[0]!.body.params.arguments).toEqual({ csl: "T | take 1" })
    expect(seen[0]!.auth).toBe("Bearer nonce-abc")
    expect(seen[0]!.ws).toBe("/repo")
  })

  test("every failure mode is an isError result, never a throw", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await loadTools(grants.union)
    const query = tools.find((t) => t.name === KUSTO_Q)!
    const cases: Array<{ label: string; respond: () => Response }> = [
      { label: "non-200", respond: () => new Response("nope", { status: 500 }) },
      { label: "unreadable", respond: () => new Response("not json", { status: 200 }) },
      {
        label: "json-rpc error",
        respond: () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "boom" } }), { status: 200 }),
      },
    ]
    for (const entry of cases) {
      globalThis.fetch = (async () => entry.respond()) as unknown as typeof globalThis.fetch
      const result = await query.execute("call-2", { csl: "x" })
      expect({ label: entry.label, isError: result.isError }).toEqual({ label: entry.label, isError: true })
      expect(result.content[0]!.text).toContain(`${KUSTO_Q} failed`)
    }
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof globalThis.fetch
    const thrown = await query.execute("call-3", { csl: "x" })
    expect(thrown.isError).toBe(true)
    expect(thrown.content[0]!.text).toContain("ECONNREFUSED")
  })

  test("result.isError propagates (the ADO handler's error shape)", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "upstream refused" }], isError: true },
        }),
        { status: 200 },
      )) as unknown as typeof globalThis.fetch
    const { tools } = await loadTools(grants.union)
    const query = tools.find((t) => t.name === KUSTO_Q)!
    const result = await query.execute("call-iserr", { csl: "x" })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe("upstream refused")
  })

  test("the caller's AbortSignal is forwarded to fetch, and request ids increment", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const seen: Array<{ signal: unknown; id: unknown }> = []
    globalThis.fetch = (async (_target: string, init: RequestInit) => {
      seen.push({
        signal: init.signal,
        id: (JSON.parse(String(init.body)) as { id: unknown }).id,
      })
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }),
        { status: 200 },
      )
    }) as unknown as typeof globalThis.fetch
    const { tools } = await loadTools(grants.union)
    const query = tools.find((t) => t.name === KUSTO_Q)!
    const controller = new AbortController()
    await query.execute("call-a", { csl: "x" }, controller.signal, () => {})
    await query.execute("call-b", { csl: "y" }, controller.signal, () => {})
    expect(seen[0]!.signal).toBe(controller.signal)
    expect(seen[0]!.id).toBe(1)
    expect(seen[1]!.id).toBe(2)
  })

  test("a __proto__ schema property survives generation (JSON.parse embedding)", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const descriptor: PiChildToolDescriptor = {
      group: "ado",
      wireName: "core_weird",
      name: "mcp__gh_router_ado__core_weird",
      label: "ADO core_weird",
      description: "weird",
      parameters: {
        type: "object",
        properties: { ["__proto__"]: { type: "string" } },
        required: ["__proto__"],
      },
    }
    const { tools } = await loadTools([descriptor])
    const props = tools[0]!.parameters["properties"] as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(props, "__proto__")).toBe(true)
  })

  test("a missing hook channel reports unavailable instead of crashing", async () => {
    delete process.env.GH_ROUTER_HOOK_MCP_URL
    delete process.env.GH_ROUTER_HOOK_NONCE
    const { tools } = await loadTools(grants.union)
    globalThis.fetch = (async () => {
      throw new Error("fetch MUST NOT be called without a hook channel")
    }) as unknown as typeof globalThis.fetch
    const result = await tools[0]!.execute("call-4", {})
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain("data tools unavailable")
  })

  test("non-text content blocks are noted, never silently dropped (text-only handlers pinned)", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "rows" }, { type: "image", data: "AA==", mimeType: "image/png" }] },
        }),
        { status: 200 },
      )) as unknown as typeof globalThis.fetch
    const { tools } = await loadTools(grants.union)
    const query = tools.find((t) => t.name === KUSTO_Q)!
    const result = await query.execute("call-5", { csl: "x" })
    expect(result.content[0]!.text).toContain("rows")
    expect(result.content[0]!.text).toContain("image content omitted")
  })

  test("emitted schemas pass Pi's own argument validator", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await loadTools(grants.union)
    const validArgs: Record<string, Record<string, unknown>> = {
      "mcp__gh_router_kusto__schema": { table: "T" },
      "mcp__gh_router_kusto__sample": { table: "T" },
      [KUSTO_Q]: { csl: "T | take 1" },
    }
    for (const tool of tools) {
      const asTool = { name: tool.name, description: "", parameters: tool.parameters } as unknown as Tool
      const call = {
        type: "toolCall",
        id: "p",
        name: tool.name,
        arguments: validArgs[tool.name] ?? {},
      } as ToolCall
      expect(() => validateToolArguments(asTool, call)).not.toThrow()
    }
    const query = tools.find((t) => t.name === KUSTO_Q)!
    const validated = validateToolArguments(
      { name: query.name, description: "", parameters: query.parameters } as unknown as Tool,
      { type: "toolCall", id: "p", name: query.name, arguments: { csl: "T | take 1" } } as unknown as ToolCall,
    )
    expect(validated).toMatchObject({ csl: "T | take 1" })
  })

  test("deferred form: tools register deferred; tool_search loads and activates matches", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const seen: Array<string> = []
    globalThis.fetch = (async (target: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { params: { name: string } }
      seen.push(`${String(target)} ${body.params.name}`)
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "HIT" }] } }),
        { status: 200 },
      )
    }) as unknown as typeof globalThis.fetch

    const { tools, active } = await loadTools(grants.union, { defer: true })
    const databases = tools.find((t) => t.name === "mcp__gh_router_kusto__databases")!
    expect(databases.exposure).toBe("deferred")
    const search = tools.find((t) => t.name === "tool_search")!
    expect(search).toBeDefined()
    expect(search.exposure).toBe("model-only")
    expect(search.reachesTools?.()).toBe("all")
    expect(active.has("mcp__gh_router_kusto__databases")).toBe(false)

    const found = await search.execute("s-1", { query: "kusto databases" })
    expect(found.isError).toBeUndefined()
    expect(found.details?.loaded).toContain("mcp__gh_router_kusto__databases")
    expect(found.content[0]!.text).toContain("mcp__gh_router_kusto__databases")
    expect(active.has("mcp__gh_router_kusto__databases")).toBe(true)

    const called = await databases.execute("s-2", {})
    expect(called.content[0]!.text).toBe("HIT")
    expect(seen).toEqual(["http://127.0.0.1:9/mcp/kusto databases"])
  })

  test("deferred form: empty query is an error result; no match loads nothing", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await loadTools(grants.union, { defer: true })
    const search = tools.find((t) => t.name === "tool_search")!
    const empty = await search.execute("s-3", { query: "  " })
    expect(empty.isError).toBe(true)
    expect(empty.content[0]!.text).toContain("query must not be empty")
    const miss = await search.execute("s-4", { query: "zzzzqqqq" })
    expect(miss.content[0]!.text).toBe("No matching tools found.")
    expect(miss.details?.loaded).toEqual([])
  })

  test("deferred form: a read catalog cannot load writer-only tools (subset isolation)", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const withWorkiq = resolvePiChildDataGrants({
      publishedGroups: new Set(["workiq"]),
      adoEntries: [],
      workiqEntries: [
        fakeEntry({ toolNameHttp: "ask", group: "workiq", capability: "workiq" }),
        fakeEntry({ toolNameHttp: "delete_entity", group: "workiq", capability: "workiq" }),
      ],
      adoReadOnly: true,
    })
    const { tools } = await loadTools(withWorkiq.read, { defer: true })
    const search = tools.find((t) => t.name === "tool_search")!
    const result = await search.execute("s-5", { query: "delete entity" })
    expect(result.content[0]!.text).toBe("No matching tools found.")
    expect(tools.some((t) => t.name === "mcp__gh_router_workiq__delete_entity")).toBe(false)
  })

  test("deferred form: repeat searches paginate, generic prefix terms do not flood, limit clamps", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await loadTools(grants.union, { defer: true })
    const search = tools.find((t) => t.name === "tool_search")!
    const first = await search.execute("s-7", { query: "kusto" })
    expect(first.details?.loaded?.length).toBeGreaterThan(0)
    const again = await search.execute("s-8", { query: "kusto" })
    for (const name of first.details?.loaded ?? []) {
      expect(again.details?.loaded ?? []).not.toContain(name)
    }
    // Every registered name shares the mcp__gh_router_ prefix; terms from it
    // must not match the whole catalog.
    const generic = await search.execute("s-9", { query: "mcp router" })
    expect(generic.content[0]!.text).toBe("No matching tools found.")
    const clamped = await search.execute("s-10", { query: "list", limit: 0.5 })
    expect(clamped.details?.loaded?.length).toBe(1)
  })

  test("deferred form without an activation API: search reports the failure instead of lying", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await loadTools(grants.union, { defer: true, withActivation: false })
    expect(tools.find((t) => t.name === KUSTO_Q)!.exposure).toBe("deferred")
    const search = tools.find((t) => t.name === "tool_search")!
    expect(search).toBeDefined()
    const result = await search.execute("s-6", { query: "kusto" })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain("tool_search failed")
  })
})

describe("pi agent files: data grant", () => {
  const READ_NAMES = [KUSTO_Q, ADO_PROJECTS]
  const WRITE_NAMES = [...READ_NAMES, "mcp__gh_router_workiq__delete_entity"]

  test("default opts grant NO data tools (search-only files unchanged)", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "local", "local2"] as const) {
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        expect(content).not.toContain(PI_DATA_READ_EXTENSION_AGENT_REF)
        expect(content).not.toContain(PI_DATA_WRITE_EXTENSION_AGENT_REF)
        expect(content).not.toMatch(/^tools:.*mcp__gh_router_/m)
        expect(content).not.toMatch(/^tools:.*\btool_search\b/m)
        expect(content).toMatch(/^tools: .*code, web$/m)
      }
    }
  })

  test("direct form: names ride tools:; per-role refs ride ONE comma-joined line", () => {
    const files = buildPiAgentFiles("cheapest", {
      readDataTools: READ_NAMES,
      writeDataTools: WRITE_NAMES,
    })
    expect(files["agents/explore.md"]).toContain(KUSTO_Q)
    expect(files["agents/explore.md"]).not.toContain("delete_entity")
    expect(files["agents/general-purpose.md"]).toContain("mcp__gh_router_workiq__delete_entity")
    expect(files["agents/reviewer.md"]).not.toContain("delete_entity")
    for (const content of Object.values(files)) {
      const lines = content.split("\n").filter((l) => l.startsWith("subagentOnlyExtensions:"))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain("../child-extensions/gh-router-search/index.ts")
      expect(lines[0]).toContain(", ")
    }
    expect(files["agents/explore.md"]).toContain(PI_DATA_READ_EXTENSION_AGENT_REF)
    expect(files["agents/explore.md"]).not.toContain(PI_DATA_WRITE_EXTENSION_AGENT_REF)
    expect(files["agents/general-purpose.md"]).toContain(PI_DATA_WRITE_EXTENSION_AGENT_REF)
    expect(files["agents/general-purpose.md"]).not.toContain(PI_DATA_READ_EXTENSION_AGENT_REF)
    // Prose lands per role's own grant.
    expect(files["agents/reviewer.md"]).toContain("Kusto: the `kusto_*` tools")
    expect(files["agents/general-purpose.md"]).toContain("Work IQ: the `workiq_*` tools")
    expect(files["agents/explore.md"]).not.toContain("Work IQ: the `workiq_*` tools")
  })

  test("deferred form: tools: gains tool_search instead of the names; discovery prose present", () => {
    const files = buildPiAgentFiles("cheapest", {
      readDataTools: READ_NAMES,
      writeDataTools: WRITE_NAMES,
      deferDataTools: true,
    })
    for (const content of Object.values(files)) {
      expect(content).toMatch(/^tools: .*tool_search$/m)
      expect(content).not.toMatch(/^tools:.*mcp__gh_router_/m)
      expect(content).toContain("call `tool_search` first")
    }
    expect(files["agents/explore.md"]).toContain(PI_DATA_READ_EXTENSION_AGENT_REF)
    expect(files["agents/general-purpose.md"]).toContain(PI_DATA_WRITE_EXTENSION_AGENT_REF)
  })

  test("prose names exactly the granted groups, on every profile family", () => {
    // Balanced bodies carry no gather steer; the data lines gate on the
    // grant alone, so they must still land there.
    const balanced = buildPiAgentFiles("balanced", { readDataTools: [KUSTO_Q], deferDataTools: true })
    expect(balanced["agents/explore.md"]).toContain("Kusto: the `kusto_*` tools")
    expect(balanced["agents/explore.md"]).not.toContain("Azure DevOps: the `ado_*`")

    const none = buildPiAgentFiles("cheapest")
    expect(none["agents/explore.md"]).not.toContain("Kusto: the `kusto_*`")
  })

  test("searchTools:false keeps the data grant and drops only the search ref", () => {
    const files = buildPiAgentFiles("cheapest", {
      searchTools: false,
      readDataTools: [KUSTO_Q],
      writeDataTools: [KUSTO_Q],
      deferDataTools: true,
    })
    const explore = files["agents/explore.md"]!
    expect(explore).toMatch(/^tools: .*tool_search$/m)
    expect(explore).not.toContain("code, web")
    expect(explore).toContain(`subagentOnlyExtensions: ${PI_DATA_READ_EXTENSION_AGENT_REF}`)
    expect(explore).not.toContain("gh-router-search")
    expect(explore).toContain("Kusto: the `kusto_*` tools")
  })

  test("asymmetric grant (writer-only): only General-Purpose gains tool_search", () => {
    const files = buildPiAgentFiles("cheapest", {
      readDataTools: [],
      writeDataTools: [ADO_PROJECTS],
      deferDataTools: true,
    })
    expect(files["agents/explore.md"]).not.toMatch(/^tools:.*\btool_search\b/m)
    expect(files["agents/general-purpose.md"]).toMatch(/^tools: .*tool_search$/m)
    expect(files["agents/explore.md"]).not.toContain(PI_DATA_READ_EXTENSION_AGENT_REF)
    expect(files["agents/general-purpose.md"]).toContain(PI_DATA_WRITE_EXTENSION_AGENT_REF)
  })

  test("the digest steers background delegation and only blocking async:false when needed", () => {
    const digest = buildPiAppendSystem("cheapest")
    expect(digest).toContain("prefer background launches")
    expect(digest).toContain("only when this turn must wait on that one result")
    const peerless = buildPiAppendSystem("cheapest", { peers: false })
    expect(peerless).not.toContain("Delegate freely")
  })

  test("the launcher wires one derivation, the version gate, and per-role writes", () => {
    const launcher = readFileSync(new URL("../src/pi.ts", import.meta.url), "utf8")
    const flat = launcher.replace(/\s+/g, " ")
    expect(flat).toContain("const childData = resolvePiChildDataGrants({")
    expect(flat).toContain("const deferChildData =")
    // Pin the gate's argument ORDER too: the inverted call (isPiNewer with
    // "1.10.0" first) shipped once and only 1.10.0 itself behaved correctly.
    expect(flat).toContain('const deferChildData = piVersionAtLeast(piCommand?.version ?? null, "1.10.0")')
    expect(flat.split("readDataTools: childData.readNames,").length - 1).toBe(2)
    expect(flat.split("writeDataTools: childData.writeNames,").length - 1).toBe(2)
    expect(flat.split("deferDataTools: deferChildData,").length - 1).toBe(2)
    expect(flat).toContain("buildPiChildDataExtensionSource({ tools: childData.read, defer: deferChildData })")
    expect(flat).toContain("buildPiChildDataExtensionSource({ tools: childData.write, defer: deferChildData })")
    expect(flat).toContain("if (peersEnabled && childData.readNames.length > 0)")
    expect(flat).toContain("if (peersEnabled && childData.writeNames.length > 0)")
    // The data write predicates are independent of the search one.
    expect(flat).toContain("if (searchState.peerSearchPublished)")
  })
})

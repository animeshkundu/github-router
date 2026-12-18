import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  PI_SEARCH_EXTENSION_AGENT_REF,
  PI_SEARCH_EXTENSION_PATH,
  buildPiSearchExtensionSource,
} from "../src/lib/pi-search-tools"
import { buildPiAgentFiles, buildPiAppendSystem } from "../src/lib/pi-models-settings"
import { piSearchPublishState, resolvePiSurfaces } from "../src/lib/pi-mcp-config"
import { profileDescriptor } from "../src/lib/launch-profile"
import { NON_PERSONA_MCP_TOOLS } from "../src/lib/peer-mcp-personas"
import { validateToolArguments } from "../src/vendor/pi/ai/utils/validation.ts"
import type { Tool, ToolCall } from "../src/vendor/pi/ai/types.ts"

// Inside the repo, not the OS temp dir: Bun's loader resolves /var/folders on
// macOS through /private/var and the module is not found (same reason
// tests/pi-paste-flat.test.ts keeps its sandbox here). The pid keeps two runs
// from deleting each other's sandbox: `afterAll` does a recursive `rm`, and an
// overlapping `bun test` in another terminal would otherwise pull the tree out
// from under this one mid-test.
const SANDBOX = join(
  process.cwd(),
  "node_modules",
  ".cache",
  `gh-router-pi-search-${process.pid}`,
)
mkdirSync(SANDBOX, { recursive: true })
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

// Bun runs every test file in one process, so a stubbed `globalThis.fetch` that
// is not restored leaks into whichever file runs next. Every real-HTTP suite in
// this repo (E2E, chaos, fleet, server lifecycle) binds `fetch`, and they fail
// with `TypeError: Expected URL scheme` instead of a useful message. Snapshot
// once and restore after EACH test, so a mid-test throw cannot leak either.
const REAL_FETCH = globalThis.fetch
const HOOK_ENV = [
  "GH_ROUTER_HOOK_MCP_URL",
  "GH_ROUTER_HOOK_NONCE",
  "GH_ROUTER_WORKSPACE",
] as const
const SAVED_ENV = new Map(HOOK_ENV.map((key) => [key, process.env[key]]))
afterEach(() => {
  globalThis.fetch = REAL_FETCH
  for (const [key, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe("pi child search extension source", () => {
  test("is syntactically valid TypeScript for both engine variants", () => {
    for (const semanticReady of [true, false]) {
      const src = buildPiSearchExtensionSource({ semanticReady })
      // A generated file that does not parse registers nothing, and the child
      // fails its own allowlist check with no clue why.
      expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(src)).not.toThrow()
    }
  })

  test("imports nothing at runtime", () => {
    // The mirror has no node_modules of its own for this package, and the plan
    // mode/statusline sections already hold this line. A stray `import { Type }
    // from "typebox"` would work (the loader aliases it) but any other
    // specifier would not, so the rule is: no imports at all.
    const src = buildPiSearchExtensionSource({ semanticReady: true })
    expect(src).not.toMatch(/^\s*import\s/m)
    expect(src).not.toContain("require(")
  })

  test("registers exactly `code` and `web`, each returning { content: [...] }", () => {
    // A bare string return renders as an EMPTY tool result — the model sees
    // nothing. This is the one bug that made the whole approach look broken.
    // The runtime test below is the real guard; this only pins the emission.
    const src = buildPiSearchExtensionSource({ semanticReady: true })
    expect(src.match(/pi\.registerTool\(\{/g)).toHaveLength(2)
    expect(src).toContain(`name: "code"`)
    expect(src).toContain(`name: "web"`)
    expect(src.match(/content: \[\{ type: "text", text \}\]/g)).toHaveLength(2)
  })

  test("posts JSON-RPC tools/call to the authenticated /mcp/search channel", () => {
    const src = buildPiSearchExtensionSource({ semanticReady: true })
    expect(src).toContain(`process.env.GH_ROUTER_HOOK_MCP_URL`)
    expect(src).toContain(`process.env.GH_ROUTER_HOOK_NONCE`)
    expect(src).toContain(`process.env.GH_ROUTER_WORKSPACE`)
    expect(src).toContain(`MCP_URL + "/mcp/search"`)
    expect(src).toContain(`"Bearer " + MCP_NONCE`)
    expect(src).toContain(`headers["X-GH-Workspace"] = PI_WORKSPACE`)
    expect(src).toContain(`method: "tools/call"`)
  })

  test("a missing hook channel is an error result, not a crash", () => {
    // Peerless/hookless launches leave the env unset. Throwing there would turn
    // a child's first search into a run failure; the prompt tells it to fall
    // back to `rg` on an unavailable search.
    const src = buildPiSearchExtensionSource({ semanticReady: true })
    expect(src).toContain("search is unavailable")
    expect(src).toContain("isError: true")
  })

  test("the description follows the launch's engine", () => {
    const semantic = buildPiSearchExtensionSource({ semanticReady: true })
    const lexical = buildPiSearchExtensionSource({ semanticReady: false })
    expect(semantic).toContain("ranks by MEANING via ColBERT")
    expect(lexical).toContain("lexical engine (BM25F-ranked")
    // The lexical variant must say the fallback is EXPECTED, or the child reads
    // a normal answer as a miss and re-greps.
    expect(lexical).toContain("expected state, not a miss")
    expect(lexical).not.toContain("ranks by MEANING")
  })

  test("the agent-relative reference points at the emitted path", () => {
    // pi-subagents resolves `.`/`..` entries against the agent FILE's dir, so
    // the ref must be exactly one level up plus the mirror-relative path.
    expect(PI_SEARCH_EXTENSION_AGENT_REF).toBe(`../${PI_SEARCH_EXTENSION_PATH}`)
    expect(PI_SEARCH_EXTENSION_AGENT_REF).toBe(
      "../child-extensions/gh-router-search/index.ts",
    )
  })

  test("resolving the ref from the agents/ dir lands exactly on the write path", () => {
    // The string identity above cannot catch a wrong DEPTH: `../../child-…`
    // still starts with "../" and still contains the path. Resolving it the way
    // pi-subagents does (`dirname(agentFile)` + ref) is the assertion that makes
    // a depth slip a test failure instead of a live 404 in every child.
    //
    // The second assertion compares against `join(...)` of the same POSIX
    // constant rather than a literal: `path.join` on Windows emits backslashes,
    // so a hardcoded `child-extensions/...` literal failed the Windows lane
    // while the depth it was checking was correct.
    expect(join("agents", PI_SEARCH_EXTENSION_AGENT_REF)).toBe(join(PI_SEARCH_EXTENSION_PATH))
    expect(PI_SEARCH_EXTENSION_PATH).toBe("child-extensions/gh-router-search/index.ts")
  })
})

/**
 * Runtime tests for the generated extension.
 *
 * Everything above reads the generated SOURCE. That cannot distinguish a live
 * `return { content: [...] }` from the same literal sitting in a comment, and it
 * cannot catch the failure this whole branch exists to end: Pi renders
 * `result.content ?? []` (`src/vendor/pi/agent/agent-loop.ts:937`), so a tool
 * that returns a bare string produces an EMPTY result while reporting success.
 * These tests load the emitted module and drive `execute()`.
 */
describe("pi child search extension: runtime behaviour", () => {
  type ToolDef = {
    name: string
    label?: string
    description: string
    parameters: Record<string, unknown>
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (partial: unknown) => void,
    ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>
  }

  type Captured = {
    tool: string
    url: string
    headers: Record<string, string>
    body: { jsonrpc: string; id: number; method: string; params: { name: string; arguments: unknown } }
  }

  /**
   * Load the emitted extension with a stub `pi` that captures registrations.
   *
   * The generated file reads `GH_ROUTER_HOOK_*` into module constants at import
   * time, so a caller must set the environment BEFORE calling this. Each call
   * writes a uniquely named file so Bun's module cache cannot hand back a
   * previous variant.
   */
  async function load(opts: { semanticReady?: boolean } = {}) {
    const file = join(SANDBOX, `index-${randomUUID()}.ts`)
    writeFileSync(file, buildPiSearchExtensionSource({ semanticReady: opts.semanticReady ?? true }), "utf8")
    const mod = (await import(file)) as { default?: unknown }
    expect(typeof mod.default).toBe("function")
    const tools: ToolDef[] = []
    ;(mod.default as (pi: unknown) => void)({
      registerTool: (def: ToolDef) => tools.push(def),
    })
    return { tools }
  }

  test("both tools register, and execute() returns the object shape Pi can render", async () => {
    const url = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_MCP_URL = url
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    process.env.GH_ROUTER_WORKSPACE = "/repo"
    const captured: Captured[] = []
    globalThis.fetch = (async (target: string, init: RequestInit) => {
      captured.push({
        tool: "(see body)",
        url: String(target),
        headers: init.headers as Record<string, string>,
        body: JSON.parse(String(init.body)) as Captured["body"],
      })
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "HIT" }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof globalThis.fetch
    const { tools } = await load({ semanticReady: true })
    expect(tools.map((t) => t.name)).toEqual(["code", "web"])
    for (const tool of tools) {
      // Pi's dispatch passes 4 args (`agent-loop.ts:832`: id, args, signal,
      // onUpdate). A generated `execute` must tolerate all four and still
      // return the envelope — a bare string here is the empty-result bug.
      const result = await tool.execute("call-1", { query: "saveUser" }, undefined, () => {})
      expect(result).toEqual({ content: [{ type: "text", text: "HIT" }], details: {}, isError: false })
      // Pi renders `result.content ?? []`, so a non-empty text part is the
      // property that decides whether the model sees anything at all.
      expect(result.content.length).toBeGreaterThan(0)
      expect(result.content[0]!.text.length).toBeGreaterThan(0)
    }
    expect(captured).toHaveLength(2)
    expect(captured[0]!.url).toBe(`${url}/mcp/search`)
    expect(captured[0]!.body.method).toBe("tools/call")
    expect(captured[0]!.body.params.name).toBe("code")
    expect(captured[1]!.body.params.name).toBe("web")
    expect(captured[0]!.headers.authorization).toBe("Bearer nonce-abc")
    expect(captured[0]!.headers["X-GH-Workspace"]).toBe("/repo")
  })

  test("every failure mode is an isError result, never a throw and never a bare string", async () => {
    process.env.GH_ROUTER_HOOK_MCP_URL = "http://127.0.0.1:9"
    process.env.GH_ROUTER_HOOK_NONCE = "nonce-abc"
    const { tools } = await load({ semanticReady: true })
    const code = tools.find((t) => t.name === "code")!

    const cases: Array<{ label: string; respond: () => Response | Promise<Response> }> = [
      { label: "non-200", respond: () => new Response("nope", { status: 500 }) },
      {
        label: "unreadable body",
        respond: () => new Response("not json", { status: 200 }),
      },
      {
        label: "json-rpc error",
        respond: () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "boom" } }), {
            status: 200,
          }),
      },
      {
        label: "network throw",
        respond: () => {
          throw new Error("ECONNREFUSED")
        },
      },
    ]
    for (const entry of cases) {
      globalThis.fetch = (async () => entry.respond()) as unknown as typeof globalThis.fetch
      const result = await code.execute("call-2", { query: "x" })
      expect({ label: entry.label, isError: result.isError }).toEqual({ label: entry.label, isError: true })
      expect(result.content[0]!.type).toBe("text")
      expect(result.content[0]!.text.length).toBeGreaterThan(0)
      expect(result.content[0]!.text).toContain("code failed")
      expect(result.details).toEqual({})
    }
  })

  test("a launch with no hook channel reports unavailable instead of crashing", async () => {
    delete process.env.GH_ROUTER_HOOK_MCP_URL
    delete process.env.GH_ROUTER_HOOK_NONCE
    const { tools } = await load({ semanticReady: true })
    globalThis.fetch = (async () => {
      throw new Error("fetch MUST NOT be called without a hook channel")
    }) as unknown as typeof globalThis.fetch
    const result = await tools[0]!.execute("call-3", { query: "x" })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain("search is unavailable")
  })

  test("both schemas are accepted by Pi's OWN argument validator", () => {
    // The stub `pi` above accepts any schema object. Pi's loader requires one,
    // and the model's arguments are run through this exact validator before
    // `execute` is called — so prove the emitted JSON-schema literals pass it,
    // not just that they are present in the source.
    const src = buildPiSearchExtensionSource({ semanticReady: true })
    // The literals are emitted verbatim into the source; re-declare them from
    // the module's own emitted text so a future edit cannot drift the test.
    const codeSchema = extractSchema(src, "CODE_PARAMETERS")
    const webSchema = extractSchema(src, "WEB_PARAMETERS")

    const validate = (name: string, parameters: unknown, args: Record<string, unknown>) =>
      validateToolArguments(
        { name, description: "", parameters } as unknown as Tool,
        { type: "toolCall", id: "p", name, arguments: args } as unknown as ToolCall,
      )

    expect(validate("code", codeSchema, { query: "saveUser" })).toEqual({ query: "saveUser" })
    expect(
      validate("code", codeSchema, {
        query: "x",
        mode: "lexical",
        file_glob: "src/**/*.ts",
        limit: 20,
        complete: true,
        multiline: false,
        scan: true,
        pattern: "async fn",
      }),
    ).toMatchObject({ mode: "lexical", limit: 20, complete: true })
    expect(validate("web", webSchema, { query: "hono 5 release" })).toEqual({
      query: "hono 5 release",
    })
  })
})

describe("pi child search extension: descriptions", () => {
  test("both `web` descriptions describe ranked results, never a grounded answer", () => {
    // Two model-facing copies of the same tool: the child extension's and the
    // `/mcp` group's. Neither had an assertion, so both could re-acquire the old
    // lie ("answer text plus source URLs") — and a divergence BETWEEN the copies
    // is the likeliest drift, since one is edited and the other forgotten.
    const mcpWeb = NON_PERSONA_MCP_TOOLS.find((t) => t.toolNameHttp === "web")!
    const childWeb = extractDescription(
      buildPiSearchExtensionSource({ semanticReady: true }),
      "Web search",
    )
    for (const [label, text] of [
      ["/mcp web", mcpWeb.description],
      ["child web", childWeb],
    ] as const) {
      expect({ label, ranked: /ranked results/i.test(text) }).toEqual({ label, ranked: true })
      // Either wording of the same promise: a list of sources to cite.
      expect({ label, refs: /reference/i.test(text) }).toEqual({ label, refs: true })
      // The payload that no longer exists: there is no prose answer to return.
      expect({ label, lie: /\banswer text\b/i.test(text) }).toEqual({ label, lie: false })
    }
    // Both point at the same division of labour: `code`/`rg` own this repo.
    for (const text of [mcpWeb.description, childWeb]) {
      expect(text).toMatch(/\bcode\b/)
    }
  })
})

/** Pull the `description:` string of the tool registered with `label`. */
function extractDescription(src: string, label: string): string {
  const at = src.indexOf(`label: ${JSON.stringify(label)}`)
  expect(at).toBeGreaterThan(-1)
  const start = src.indexOf("description: ", at)
  expect(start).toBeGreaterThan(at)
  const jsonStart = start + "description: ".length
  // The description is emitted as a JSON string literal; walk it to its end.
  let end = jsonStart + 1
  let escaped = false
  for (; end < src.length; end++) {
    const ch = src[end]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"') break
  }
  return JSON.parse(src.slice(jsonStart, end + 1)) as string
}

/** Pull `const <name> = { … };` out of the generated source and parse it. */
function extractSchema(src: string, name: string): unknown {
  const start = src.indexOf(`const ${name} = `)
  expect(start).toBeGreaterThan(-1)
  const from = start + `const ${name} = `.length
  const end = src.indexOf("\n\n", from)
  expect(end).toBeGreaterThan(from)
  return JSON.parse(src.slice(from, end).trim().replace(/;$/, ""))
}

describe("pi agent files: search grant", () => {
  test("the extension is NOT under extensions/, where Pi auto-discovers it", () => {
    // `<mirror>/extensions/<name>/index.ts` would register code/web in the
    // PARENT session, adding a second search surface next to the native MCP
    // one. The whole point of `subagentOnlyExtensions` is that it is not
    // auto-discovered.
    expect(PI_SEARCH_EXTENSION_PATH.startsWith("extensions/")).toBe(false)
  })

  for (const profileId of ["cheapest", "balanced", "local", "local2"] as const) {
    test(`${profileId}: every agent grants code+web and loads the extension`, () => {
      expect(profileDescriptor(profileId).allowedGroups?.has("search")).toBe(true)
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        expect(content).toMatch(/^tools: .*\bcode, web$/m)
        expect(content).toContain(
          `subagentOnlyExtensions: ${PI_SEARCH_EXTENSION_AGENT_REF}`,
        )
      }
    })
  }

  test("searchTools:false drops the grant AND the prose that names it", () => {
    // The launch vetoes the grant when it publishes no `search` group. The
    // steer has to follow: naming `code` in a child's own prompt while the tool
    // is absent is the dead pointer the tools line exists to prevent.
    for (const profileId of ["cheapest", "local"] as const) {
      const files = buildPiAgentFiles(profileId, { searchTools: false })
      for (const content of Object.values(files)) {
        expect(content).not.toContain("code, web")
        expect(content).not.toContain("subagentOnlyExtensions")
        expect(content).not.toContain("Search `code` first")
        expect(content).not.toContain("Reach for `web` only")
      }
      // The `grep` fallback survives the veto — it is a fact about the harness.
      expect(files["agents/explore.md"]!).toContain("the `grep` tool, which runs ripgrep")
    }
  })

  test("no stale grep/narrow sentence survives anywhere", () => {
    // The phrase the change exists to delete: it told children to narrow
    // `path`/`glob` and never shell out to `grep -r` INSTEAD of using the
    // router's own search tool. Matched case-insensitively and without
    // backticks so a reworded rescue cannot slip past on punctuation alone.
    // The no-grant fallback still says "narrow the path or glob before you
    // read" on purpose — that is reading guidance for a launch with no search
    // tool, not a substitute for one.
    for (const profileId of ["cheapest", "balanced", "local", "local2"] as const) {
      for (const searchTools of [true, false]) {
        for (const content of Object.values(buildPiAgentFiles(profileId, { searchTools }))) {
          const flat = content.replace(/[`*]/g, "").toLowerCase()
          expect(flat).not.toContain("never shell out to grep -r")
          expect(flat).not.toContain("find walks the tree")
          expect(flat).not.toContain("grep runs ripgrep")
        }
      }
    }
  })

  test("every Pi profile publishes `search`, so grant and MCP writer agree", () => {
    // The invariant is between TWO functions, so it is checked through both:
    // `src/pi.ts` writes the `gh-router-search` server iff
    // `surfaces.groups` contains `search` (and then also writes the child
    // extension), while `buildPiAgentFiles` grants `code`/`web` iff the
    // profile's allow-list allows it. Re-reading `allowedGroups` alone would
    // leave the writer's own gate untested — a profile that gained a
    // search-less allow-list would make the frontmatter name two tools the
    // launch never publishes (a 404 on every call).
    for (const profileId of [
      "cheapest",
      "cheapest2",
      "balanced",
      "balanced2",
      "local",
      "local2",
    ] as const) {
      const surfaces = resolvePiSurfaces({
        profileId,
        searchEnabled: false,
        bluebirdEnabled: false,
        adoEnabled: false,
        kustoEnabled: false,
        cloudAgentEnabled: false,
        workiqEnabled: false,
        browseAgentAvailable: false,
        directBrowserAvailable: false,
        artifactToolsAvailable: false,
        peersEnabled: true,
      })
      // This is the exact predicate `src/pi.ts` uses to decide whether to write
      // both the MCP entry and the child extension.
      expect(surfaces.groups.some((g) => g.group === "search")).toBe(true)
      expect(buildPiAgentFiles(profileId)["agents/explore.md"]!).toContain("code, web")
    }
  })

  test("local and local2 emit byte-identical agent files", () => {
    // The -2 aliases derive from the same contract; a divergence here means one
    // of them picked up a literal.
    expect(buildPiAgentFiles("local")).toEqual(buildPiAgentFiles("local2"))
  })

  test("all three surfaces name the same engine for EVERY input, including the ones the launcher never sends", () => {
    // Each builder takes the backend plus the legacy `semanticReady` boolean, so
    // three independent ternaries have to agree on precedence. They did not: the
    // child used "bluebird > (colbert || semanticReady) > plain" while the digest
    // and the extension used "named backend wins, else semanticReady", so
    // `{semanticReady: true, codeSearchBackend: "plain"}` produced a ColBERT child
    // under a plain lead. Enumerating the whole cross product is the only form of
    // this test that cannot drift, because the defect lived in inputs the real
    // call sites do not produce today.
    const armOf = (text: string, marks: [string, string, string]): string => {
      const [bluebird, colbert, plain] = marks
      return text.includes(bluebird) ? "bluebird" : text.includes(colbert) ? "colbert" : text.includes(plain) ? "plain" : "none"
    }
    const DIGEST: [string, string, string] = [
      "indexes the repository in Azure DevOps",
      "ranks the whole tree",
      "answers lexically",
    ]
    const CHILD: [string, string, string] = [
      "indexes the repository in Azure DevOps",
      "`semantic` mode for intent",
      "This launch answers lexically",
    ]
    const EXT: [string, string, string] = ["indexed in Azure DevOps", "via ColBERT", "lexical engine (BM25F"]
    const booleans = [true, false, undefined] as const
    const backends = ["colbert", "bluebird", "plain", undefined] as const
    for (const semanticReady of booleans) {
      for (const codeSearchBackend of backends) {
        const opts = {
          ...(semanticReady === undefined ? {} : { semanticReady }),
          ...(codeSearchBackend === undefined ? {} : { codeSearchBackend }),
        }
        const label = JSON.stringify(opts)
        const digest = armOf(buildPiAppendSystem("cheapest", { codeTool: true, ...opts }), DIGEST)
        const child = armOf(buildPiAgentFiles("cheapest", { searchTools: true, ...opts })["agents/explore.md"]!, CHILD)
        const extension = armOf(buildPiSearchExtensionSource(opts as { semanticReady: boolean }), EXT)
        // `child: digest` and `extension: digest`, NOT `child` on both sides: a
        // first draft of this line repeated the actual `child` value in the
        // expectation, so it compared the value with itself and passed under a
        // mutation that made exactly that child disagree with the digest.
        expect({ label, child, extension }).toEqual({ label, child: digest, extension: digest })
        // ...and the arm is the one the precedence rule names: an explicit
        // backend always wins, and `semanticReady` only decides when it is absent.
        const expected = codeSearchBackend ?? (semanticReady ? "colbert" : "plain")
        expect({ label, digest, expected }).toEqual({ label, digest: expected, expected })
      }
    }
  })

  test("the child's ordering line follows the launch's engine, not a literal", () => {    // The regex above only pins the shared prefix. Both variants must reach the
    // same conclusion the parent digest reaches for the same flag
    // (`buildPiAppendSystem`: semanticReady → PI_SEARCH_ORDER_LINE, else the
    // lexical sibling) — otherwise the common lexical-only launch tells every
    // child to ask for meaning and read its own `lexical-fallback` as a miss.
    for (const profileId of ["cheapest", "local"] as const) {
      const semantic = buildPiAgentFiles(profileId, { semanticReady: true })["agents/explore.md"]!
      const lexical = buildPiAgentFiles(profileId, { semanticReady: false })["agents/explore.md"]!
      expect(semantic).toContain("`semantic` mode for intent")
      expect(semantic).not.toContain("This launch answers lexically")
      expect(lexical).toContain("This launch answers lexically")
      expect(lexical).toContain("the answer still stands")
      expect(lexical).not.toContain("`semantic` mode for intent")
      // The default is the lexical variant for the same reason the digest
      // defaults that way: `--search` is off unless asked for.
      expect(buildPiAgentFiles(profileId)["agents/explore.md"]!).toBe(lexical)
    }
  })

  test("the launcher's write and grant predicates cannot disagree", () => {
    // Both builders are pinned above; what is not is the launch-side wiring that
    // decides whether to call them at all. Re-deriving the predicate in the test
    // would stay green through exactly the edit that breaks it, so this reads
    // the launcher, the same way the dial-pin tests do. The BEHAVIOUR of the
    // derived flags is covered by the matrix test below; this pin only checks
    // that the launcher consumes the one shared derivation rather than growing a
    // fourth independent copy of the predicate.
    const launcher = readFileSync(new URL("../src/pi.ts", import.meta.url), "utf8")
    // Whitespace-insensitive: prettier reflows this launch block on any nearby
    // edit, and a pin that breaks on a reformat teaches people to delete it.
    const flat = launcher.replace(/\s+/g, " ")
    // One derivation, used by the grants, the extension write, and the digest.
    expect(flat).toContain("const searchState = piSearchPublishState(surfaces, peersEnabled)")
    expect(flat).toContain("if (searchState.peerSearchPublished) {")
    expect(flat).toContain("buildPiAgentFiles(profileId, { searchTools: true,")
    expect(flat).toContain("codeTool: searchState.codeTool,")
    // BOTH call sites: the child grant and the digest. `toContain` alone passes
    // when one of two identical lines is replaced by a literal (verified by
    // mutation: hard-coding the grant's flag left the digest's copy matching),
    // so count them.
    // THREE call sites now: the child grant, the extension write, and the
    // digest. `toContain` alone passes when one of several identical lines is
    // replaced by a literal (verified by mutation: hard-coding the grant's flag
    // left the digest's copy matching), so count them.
    expect(flat.split("semanticReady: searchState.semanticReady,").length - 1).toBe(3)
    // The extension is written at the same path the frontmatter points at, and
    // with the same engine signal the digest uses. `codeSearchBackend` is now
    // the third arm, so it rides all three call sites too.
    expect(flat).toContain("path.join(mirror, PI_SEARCH_EXTENSION_PATH)")
    expect(flat.split("codeSearchBackend: searchState.codeSearchBackend,").length - 1).toBe(3)
    // Peerless launches write neither the extension nor the agent files.
    // The search-less branch still carries the data grants (an independent
    // predicate now — see tests/pi-child-tools.test.ts for its pins).
    expect(flat).toContain(": peersEnabled ? buildPiAgentFiles(profileId, { searchTools: false, readDataTools: childData.readNames, writeDataTools: childData.writeNames, deferDataTools: deferChildData, }) : {}")
    // No surface may decide this for itself again: a literal `true` on the
    // `codeTool` gate is the exact defect this test exists to prevent. Match the
    // call-site form (trailing comma), so the comment above may name the bug it
    // documents without tripping the guard.
    expect(flat).not.toMatch(/codeTool: true,/)
  })

  test("piSearchPublishState agrees with every consumer it feeds", () => {
    // The defect this covers, found by mutation: hard-coding `semanticReady:
    // true` at the `buildPiAgentFiles` call site failed ZERO tests, because the
    // old pin matched the source string rather than the decision. This calls the
    // real derivation over the full space and then drives the real consumers
    // with its output, so a literal anywhere in that chain turns it red.
    //
    // The space is 2x2x2x2 because the engine is a THREE-arm choice, not a
    // boolean: Bluebird, ColBERT, and plain lexical each get different prose,
    // and a published-but-unbacked seam must fall back to plain rather than
    // describe a remote index nothing routed to.
    const group = (name: string) => ({ group: name, description: `${name} tools` })
    for (const peersEnabled of [true, false]) {
      for (const hasSearch of [true, false]) {
        for (const codeSearch of [true, false]) {
          for (const codeSearchBackend of ["colbert", "bluebird"] as const) {
            const surfaces = {
              groups: hasSearch ? [group("peers"), group("search")] : [group("peers")],
              codeSearch,
              codeSearchBackend,
            }
            const state = piSearchPublishState(surfaces, peersEnabled)
            const label = `peers=${peersEnabled} search=${hasSearch} codeSearch=${codeSearch} backend=${codeSearchBackend}`
            // The published group is the only truth; peers decides only whether
            // anyone is there to use it.
            expect({ label, searchPublished: state.searchPublished }).toEqual({ label, searchPublished: hasSearch })
            expect({ label, peerSearchPublished: state.peerSearchPublished }).toEqual({
              label,
              peerSearchPublished: peersEnabled && hasSearch,
            })
            expect({ label, codeTool: state.codeTool }).toEqual({ label, codeTool: hasSearch })
            // Narrower than `codeTool`: describing an engine is only meaningful
            // when there is a tool to describe.
            expect({ label, semanticReady: state.semanticReady }).toEqual({
              label,
              semanticReady: hasSearch && codeSearch,
            })
            // The third arm: no index behind the tool means the plain lexical
            // prose, whatever `codeSearchBackend` claims.
            expect({ label, codeSearchBackend: state.codeSearchBackend }).toEqual({
              label,
              codeSearchBackend: hasSearch && codeSearch ? codeSearchBackend : "plain",
            })

            const opts = {
              semanticReady: state.semanticReady,
              codeSearchBackend: state.codeSearchBackend,
            }

            // Consumer 1: the lead digest. An unpublished `code` must omit the
            // search line entirely rather than name a tool the roster lacks.
            const digest = buildPiAppendSystem("balanced", {
              peers: peersEnabled,
              codeTool: state.codeTool,
              ...opts,
            })
            expect({ label, namesCode: digest.includes("`code`") }).toEqual({
              label,
              namesCode: hasSearch,
            })
            // ...and it names the right ENGINE. Three mutually exclusive lines,
            // so a digest that says "Azure DevOps" on a ColBERT launch fails.
            const engineIn = (text: string) =>
              text.includes("indexes the repository in Azure DevOps")
                ? "bluebird"
                : text.includes("ranks the whole tree")
                  ? "colbert"
                  : text.includes("answers lexically")
                    ? "plain"
                    : "none"
            expect({ label, digestEngine: engineIn(digest) }).toEqual({
              label,
              digestEngine: hasSearch ? state.codeSearchBackend : "none",
            })

            // Consumer 2: the child grant. Only a published group AND a child to
            // grant it to produces the tools, and the child's steer names the
            // same engine the digest does.
            const agents = buildPiAgentFiles("balanced", {
              searchTools: state.peerSearchPublished,
              ...opts,
            })
            for (const rel of ["agents/explore.md", "agents/general-purpose.md", "agents/reviewer.md"]) {
              expect({ label, rel, granted: /^tools: .*\bcode, web\b/m.test(agents[rel]!) }).toEqual({
                label,
                rel,
                granted: state.peerSearchPublished,
              })
            }

            // Consumer 3: the child extension's engine description. Three
            // distinct strings, so no two launches can share the wrong one.
            const src = (backend: "colbert" | "bluebird" | "plain") =>
              buildPiSearchExtensionSource({ semanticReady: state.semanticReady, codeSearchBackend: backend })
            const extensions = new Set([src("colbert"), src("bluebird"), src("plain")])
            expect({ label, distinct: extensions.size }).toEqual({ label, distinct: 3 })
            // The extension carries the derived arm, not a hard-coded one.
            const derived = buildPiSearchExtensionSource(opts)
            const extEngine = derived.includes("indexed in Azure DevOps")
              ? "bluebird"
              : derived.includes("via ColBERT")
                ? "colbert"
                : "plain"
            expect({ label, extEngine }).toEqual({ label, extEngine: state.codeSearchBackend })
          }
        }
      }
    }
  })
})

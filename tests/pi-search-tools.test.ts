import { describe, expect, test } from "bun:test"

import {
  PI_SEARCH_EXTENSION_AGENT_REF,
  PI_SEARCH_EXTENSION_PATH,
  buildPiSearchExtensionSource,
} from "../src/lib/pi-search-tools"
import { buildPiAgentFiles } from "../src/lib/pi-models-settings"
import { resolvePiSurfaces } from "../src/lib/pi-mcp-config"
import { profileDescriptor } from "../src/lib/launch-profile"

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
})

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
      // The `rg` fallback survives the veto — it is a fact about the harness.
      expect(files["agents/explore.md"]!).toContain("use `rg` over `grep`")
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
})

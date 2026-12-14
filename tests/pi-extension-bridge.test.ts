import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { buildPiExtensionSource, buildPiPrompts, buildPiSkills } from "~/lib/pi-extension"
import { buildMirrorBridgeSection } from "~/lib/pi-memory-bridge"
import {
  buildPiAgentFiles,
  buildPiSettingsJson,
  mergeSubagentsSettings,
} from "~/lib/pi-models-settings"

// Bun resolves imports from /var/folders through /private/var and misses the
// sandbox module; keep it inside the repo like tests/pi-paste-flat.test.ts.
const EXIT_SANDBOX = join(process.cwd(), "node_modules", ".cache", "gh-router-pi-exit")
mkdirSync(EXIT_SANDBOX, { recursive: true })
afterAll(() => rmSync(EXIT_SANDBOX, { recursive: true, force: true }))

describe("pi extension surface", () => {
  test("registers no model-facing tools: native MCP owns that surface", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      // Every scoped group reaches Pi through native MCP (`<mirror>/mcp.json`),
      // which is what brings tool_search and the mcp_servers roster. A
      // registerTool here would shadow that and pay a definition per tool.
      expect(src).not.toContain("pi.registerTool")
      expect(src).not.toContain('from "typebox"')
    }
  })

  test("cheapest family keeps the prompt-submit relay, balanced does not", () => {
    for (const profileId of ["cheapest", "cheapest2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).toContain("before_agent_start")
      expect(src).toContain('callMcp("search", "prompt_brief"')
      expect(src).toContain("GH_ROUTER_WORKSPACE")
      expect(src).toContain("X-GH-Workspace")
    }
    // Balanced is floor-free by design: no brief, and with it no MCP client
    // at all, so the generated source carries no fetch seam to fail. Plan
    // mode still registers `before_agent_start` here (it returns undefined
    // unless the user turns it on), so the assertion targets the BRIEF.
    for (const profileId of ["balanced", "balanced2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).not.toContain("prompt_brief")
      expect(src).not.toContain("gh-router-prompt-brief")
      expect(src).not.toContain("callMcp")
    }
  })

  test("gh-rebrief is a cheapest-family peer command with an additive hidden reply", () => {
    for (const profileId of ["cheapest", "cheapest2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      const cheaplocal = buildPiExtensionSource({ profileId: "cheaplocal" as never })
      expect(src).toContain('pi.registerCommand("gh-rebrief"')
      expect(src).toContain('callMcp("search", "prompt_rebrief", PI_WORKSPACE ? { ask, session_id: sid, workspace: PI_WORKSPACE } : { ask, session_id: sid }, ac.signal)')
      expect(src).toContain('if (process.env.PI_SUBAGENT_CHILD === "1") return;')
      expect(src).toContain('customType: "gh-router-rebrief"')
      expect(src).toContain("display: false")
      expect(src).toContain("triggerTurn: false")
      expect(src).toContain('const INPUT_REFUSAL = "Rebrief needs a current ask, session id, and workspace. No model spend occurred.";')
      expect(src).toContain("text === INPUT_REFUSAL")
      expect(src).toContain("text.indexOf(\"Error: \") === 0")
      expect(src).toContain("text.indexOf(\"prompt_rebrief\") === 0")
      expect(src).not.toContain("internal-rebrief")
      expect(src).toContain('callMcp("search", "prompt_brief"')
      expect(cheaplocal).toContain('pi.registerCommand("gh-rebrief"')
      expect(cheaplocal).toContain('callMcp("search", "prompt_rebrief"')
    }
    for (const profileId of ["balanced", "balanced2", "local", "local2"] as const) {
      expect(buildPiExtensionSource({ profileId })).not.toContain("gh-rebrief")
    }
    const peerless = buildPiExtensionSource({ profileId: "cheapest", peers: false })
    expect(peerless).not.toContain("gh-rebrief")
    expect(peerless).not.toContain("prompt_rebrief")
  })

  test("the statusline footer is profile-independent", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).toContain("ctx.ui.setFooter")
      expect(src).toContain("session_before_compact")
    }
  })

  test("/exit is an always-on graceful alias, absent in subagent children", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "local", "local2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).toContain('pi.registerCommand("exit"')
      expect(src).toContain('description: "Exit pi cleanly"')
      expect(src).toContain('handler: async (_args, ctx) => { ctx.shutdown(); }')
      expect(src).toContain('if (process.env.PI_SUBAGENT_CHILD !== "1") {')
    }
    const peerless = buildPiExtensionSource({ profileId: "cheapest", peers: false })
    expect(peerless).toContain('pi.registerCommand("exit"')
  })

  test("the /exit declaration really switches on PI_SUBAGENT_CHILD", async () => {
    const file = join(EXIT_SANDBOX, "exit.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "balanced" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    const registered: Array<string> = []
    const pi = {
      on: () => () => {},
      registerCommand: (name: string) => registered.push(name),
      registerTool: () => {},
      registerShortcut: () => {},
      appendEntry: () => {},
    }
    const wasChild = process.env.PI_SUBAGENT_CHILD
    try {
      delete process.env.PI_SUBAGENT_CHILD
      mod.default(pi)
      expect(registered).toContain("exit")
      registered.length = 0
      process.env.PI_SUBAGENT_CHILD = "1"
      mod.default(pi)
      expect(registered).not.toContain("exit")
    } finally {
      if (wasChild === undefined) delete process.env.PI_SUBAGENT_CHILD
      else process.env.PI_SUBAGENT_CHILD = wasChild
    }
  })
})

describe("pi bridge NUL sanitization", () => {
  test("mirror bridge section strips NUL bytes", () => {
    const { section } = buildMirrorBridgeSection(
      {
        copilotInstructions: [{ file: "a.md", content: "hel\0lo" }],
        unscopedRules: [],
        userGlobal: [],
        scopedRules: [],
        imports: [],
        skipped: [],
      },
      { repoRoot: "/re\0po" },
    )
    expect(section).not.toContain("\0")
    expect(section).toContain("hello")
  })

  test("generated bridge strips NUL on the return path", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest" })
    // stripNul covers outbound params and the inbound brief reply alike.
    expect(src).toContain("stripNul(String(reply")
  })
})

describe("pi foreign agent bridge (generated extension)", () => {
  const foreign = {
    agents: [{ name: "ceo", description: "Owns strategy", body: "You are the CEO." }],
    index: "Foreign agents available on demand:\n- ceo [copilot, project] — Owns strategy",
  }

  test("the section appears only when --foreign contributed something", () => {
    // An empty bridge must not pay for a handler that can never fire, and it
    // must not install a `session_start` listener that emits nothing.
    expect(buildPiExtensionSource({ profileId: "cheapest" })).not.toContain("foreign_agents")
    expect(
      buildPiExtensionSource({
        profileId: "cheapest",
        foreign: { agents: [], index: "" },
      }),
    ).not.toContain("foreign_agents")
    expect(buildPiExtensionSource({ profileId: "cheapest", foreign })).toContain("foreign_agents")
  })

  test("the event contract is a literal, never an import", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest", foreign })
    // The router cannot import pi-subagents (it is a peer installed into the
    // mirror, not a dependency), so the wire contract is pinned by value.
    // A version bump upstream leaves the emit unanswered and the extension
    // reports it — the failure mode is a warning, not a crash.
    expect(src).toContain('"pi-subagents:runtime-agent-register:v1"')
    expect(src).not.toContain("from \"pi-subagents")
    expect(src).not.toContain("require(\"pi-subagents")
    expect(src).toContain("const FOREIGN_VERSION = 1;")
    // The registration shape the registry validates.
    expect(src).toContain('systemPromptMode: "replace"')
    expect(src).toContain("inheritProjectContext: true")
  })

  test("children skip both registration and the index section", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest", foreign })
    // A background child runs this same extension. Registering there would
    // duplicate every foreign name in a second registry (and fight the
    // parent's), and the section would spend the child's context on a roster
    // its own discovery may not even carry.
    expect(src).toContain('if (process.env.PI_SUBAGENT_CHILD === "1") return;')
    expect(src).toContain('sections.foreign_agents = FOREIGN_INDEX')
  })

  test("shutdown disposes, because a stale registration throws next session", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest", foreign })
    // Registering the same name twice in one Pi process throws 'collides with
    // runtime agent'. `/reload` recreates the extension instance while the
    // registry may survive, so the dispose is correctness, not hygiene.
    expect(src).toContain('pi.on("session_shutdown"')
    expect(src).toContain("registrations.clear()")
    expect(src).toContain("const prior = registrations.get(spec.name);")
  })

  test("the self-heal net disposes only what the registry named", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest", foreign })
    // One colliding runtime agent breaks EVERY subagent call in the process,
    // so the net must fire on the tool result. It keys on the registry's own
    // error text and only ever disposes a handle this extension created.
    expect(src).toContain("COLLISION_RE")
    expect(src).toContain("event.toolName !== \"subagent\"")
    expect(src).toContain("COLLISION_RE.lastIndex = 0;")
    // Unrecognised errors are returned untouched: Pi's native error handling
    // is the fallback, not a rewrite.
    expect(src).toContain("if (!match) return undefined;")
  })

  test("the generated source is syntactically valid TypeScript", () => {
    const src = buildPiExtensionSource({ profileId: "cheapest", foreign })
    // The payload embeds JSON.stringify'd agent bodies; a stray backtick or
    // newline in an authored artifact would produce a file that fails to
    // load at session start, i.e. every bridged agent silently missing.
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(src)).not.toThrow()
  })
})

describe("pi native agent files (pi-subagents contract)", () => {
  for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
    test(`${profileId}: every agent advertises, pins context, drops dead keys`, () => {
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        expect(content).toContain("advertise: true")
        expect(content).toContain("inheritProjectContext: true")
        expect(content).toContain("defaultContext: fresh")
        expect(content).toContain("systemPromptMode: replace")
        // max_turns is not a known pi-subagents field (silently inert).
        expect(content).not.toContain("max_turns")
        // The child-only search extension is loaded, not assumed: a foreground
        // child never inherits the parent's ambient extensions, so this line is
        // the only thing that registers `code`/`web` there.
        expect(content).toContain(
          "subagentOnlyExtensions: ../child-extensions/gh-router-search/index.ts",
        )
        expect(content).toMatch(/^tools: .*\bcode, web$/m)
      }
    })
  }

  test("nesting grants back every allowedAgents edge", () => {
    const cheapest = buildPiAgentFiles("cheapest")
    const gp = cheapest["agents/general-purpose.md"]!
    // General-Purpose delegates to reviewer, and ONLY reviewer: the `oracle`
    // entry it used to carry named the deprecated alias, which no longer
    // exists, so the grant would advertise an agent the runtime rejects.
    expect(gp).toContain("allowNestedSubagents: true")
    expect(gp).toContain("allowedAgents: reviewer")
    expect(gp).not.toContain("allowedAgents: reviewer, oracle")
    expect(gp).toContain("tools: read, grep, find, ls, bash, edit, write, subagent, contact_supervisor")
    expect(gp).toContain("acceptanceRole: writer")
    // Background by default: the inherited `asyncByDefault` (true) is what
    // makes parallel fan-out possible, so no file may pin `async`.
    expect(gp).not.toContain("async:")
    const balancedReviewer = buildPiAgentFiles("balanced")["agents/reviewer.md"]!
    expect(balancedReviewer).toContain("allowNestedSubagents: true")
    expect(balancedReviewer).toContain("allowedAgents: Explore")
    // The grant is inert without `subagent` in the same tools list.
    expect(balancedReviewer).toContain("watchdog_diff, subagent")
    expect(balancedReviewer).not.toContain("async:")
    // The advisor-bearing families used to mirror the Claude path's protege
    // grant so the reviewer could reach the `advisor` subagent. Consults are
    // MCP tools now, so that grant has no roster target: the reviewer is a
    // leaf, keeps no `subagent` tool, and still carries the advisory-call
    // budget as a prompt-level contract.
    const cheapestReviewer = cheapest["agents/reviewer.md"]!
    expect(cheapestReviewer).not.toContain("allowedAgents")
    expect(cheapestReviewer).not.toContain("allowNestedSubagents")
    // No `subagent` TOOL, which is what a grant would require. The body may
    // still mention subagents to say there is no advisor one — that sentence is
    // the point of the change, so this asserts the tools line, not the word.
    expect(cheapestReviewer).toMatch(/^tools: read, grep, find, ls, watchdog_diff, code, web$/m)
    expect(cheapestReviewer).not.toContain("watchdog_diff, subagent")
    expect(cheapestReviewer).toContain("at most 5 advisor calls")
    // Nothing else delegates.
    expect(cheapest["agents/explore.md"]!).not.toContain("allowedAgents")
    // The -2 aliases derive their graph from the same contract: balanced2
    // keeps the reviewer→Explore edge on the 6.2 reviewer, and cheapest2's
    // reviewer is a leaf like cheapest's.
    const balanced2 = buildPiAgentFiles("balanced2")
    expect(balanced2["agents/reviewer.md"]!).toContain("allowedAgents: Explore")
    expect(balanced2["agents/reviewer.md"]!).toContain("model: gh-router/gpt-6.2-sol")
    expect(buildPiAgentFiles("cheapest2")["agents/reviewer.md"]!).not.toContain("allowedAgents")
  })

  test("aliases/allowedAgents use bare comma form, never YAML flow lists", () => {
    // The aliases/allowedAgents splitter does not understand brackets:
    // `[reviewer, oracle]` parses as `'[reviewer'` and fails the run.
    // (`tools:` is parsed by a different, bracket-tolerant parser —
    // proven live — so it keeps flow-list form.)
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      for (const content of Object.values(buildPiAgentFiles(profileId))) {
        expect(content).not.toContain("allowedAgents: [")
        expect(content).not.toContain("aliases: [")
      }
    }
  })

  test("aliases absorb disabled-builtin invocations deterministically", () => {
    const files = buildPiAgentFiles("cheapest")
    expect(files["agents/explore.md"]!).toContain("aliases: scout")
    expect(files["agents/general-purpose.md"]!).toContain(
      "aliases: worker, developer, coder, implementer, develop",
    )
  })

  test("reviewer carries the diff-anchored review contract, honestly tool-scoped", () => {
    const reviewer = buildPiAgentFiles("cheapest")["agents/reviewer.md"]!
    expect(reviewer).toContain("watchdog_diff")
    // Leaf reviewer never escalates: contact_supervisor is a blocked-child
    // channel and pings from a verdict-only leaf are pure noise/cost.
    expect(reviewer).not.toContain("contact_supervisor")
    expect(reviewer).toContain("Merge verdict")
    // No shell on reviewer: body must not promise reproduction it can't run.
    expect(reviewer).toContain("You have no shell")
    expect(reviewer).not.toContain("Reproduce failures before diagnosing")
  })

  test("no file bindings: handoff is inline, runs write nothing to the repo", () => {
    // Single-shot launches resolve relative `output:` under per-run artifact
    // dirs while `defaultReads` resolves against the child cwd and skips
    // missing files silently — a lead-mediated file handoff never fires.
    // `defaultProgress` additionally defaults into the repo cwd (litter).
    // So no emitted agent carries output:/defaultReads:/defaultProgress:.
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        expect(content).not.toContain("output:")
        expect(content).not.toContain("defaultReads:")
        expect(content).not.toContain("defaultProgress:")
      }
      // ...which restores Explore to pure read-only (the write grant existed
      // only for the reverted bindings — observed failure otherwise).
      expect(files["agents/explore.md"]!).toMatch(
        /^tools: read, grep, find, ls, bash, code, web$/m,
      )
      expect(files["agents/explore.md"]!).not.toContain("async:")
      expect(files["agents/explore.md"]!).toContain("no file changes.")
    }
  })

  test("delegate skill names only canonical roster agents", () => {
    const delegate = buildPiSkills({ profileId: "cheapest", peers: true, swe: true }).find(
      (s) => s.dir === "gh-delegate",
    )!
    expect(delegate.content).toContain("`Explore`")
    expect(delegate.content).toContain("`General-Purpose`")
    expect(delegate.content).toContain("`reviewer`")
    // Neither consultant is a roster agent: both are MCP tools, so naming them
    // here would describe a `subagent` launch the runtime rejects.
    expect(delegate.content).not.toContain("`oracle`")
    expect(delegate.content).not.toContain("advisor")
    expect(delegate.content).toContain("`subagent` tool")
    // Inline handoff (paste excerpts), not the reverted file chain.
    expect(delegate.content).toContain("paste the brief excerpts")
    expect(delegate.content).not.toContain("context.md")
    // Old phrasing mapped builtins parenthetically ("scout (Explore)"),
    // inviting literal invocation of agents that no longer exist. The only
    // remaining builtin mentions are the explicit disabled-note.
    expect(delegate.content).not.toContain("scout (Explore)")
    expect(delegate.content).not.toContain("(General-Purpose) to implement")
    expect(delegate.content).toContain("are disabled in this session")
  })

  test("no profile's delegate skill names a consultant at all", () => {
    // The roster line names agents. Consults left it for the MCP tools, so
    // every profile gets the same wording — including the advisor-free ones,
    // which used to get a special case.
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "local", "local2"] as const) {
      const delegate = buildPiSkills({ profileId, peers: true, swe: true }).find(
        (s) => s.dir === "gh-delegate",
      )!
      expect(delegate.content).not.toContain("oracle")
      expect(delegate.content).not.toContain("advisor")
      expect(delegate.content).toContain("for verification.")
    }
  })

  test("peerless+swe emits no pipeline skills", () => {
    expect(buildPiSkills({ profileId: "cheapest", peers: false, swe: true })).toEqual([])
    expect(buildPiSkills({ profileId: "balanced", peers: false, swe: true })).toEqual([])
  })

  test("peerless+swe emits no review prompts", () => {
    expect(buildPiPrompts({ profileId: "cheapest", swe: true, peers: false })).toEqual([])
    // Omitted peers preserves the legacy default (emit).
    expect(buildPiPrompts({ profileId: "cheapest", swe: true }).length).toBeGreaterThan(0)
  })
})

describe("pi settings builtin disables", () => {
  test("peers launches disable shadowed/confusable builtins, keep delegate", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const settings = buildPiSettingsJson({ profileId, searchEnabled: false, browseEnabled: false })
      const overrides = settings.subagents?.agentOverrides
      expect(overrides?.["scout"]).toEqual({ disabled: true })
      expect(overrides?.["worker"]).toEqual({ disabled: true })
      expect(overrides?.["researcher"]).toEqual({ disabled: true })
      expect(overrides?.["evidence-auditor"]).toEqual({ disabled: true })
      // External-CLI families shell out with ambient auth: off-proxy,
      // off-ledger, never in a cost-controlled launch.
      for (const name of [
        "claude-code",
        "claude-code-writer",
        "codex-exec",
        "codex-exec-writer",
        "cursor-agent",
        "cursor-agent-writer",
      ]) {
        expect(overrides?.[name]).toEqual({ disabled: true })
      }
      // delegate stays enabled (append-mode cheap path); reviewer needs no
      // entry (our same-named file shadows it).
      expect(overrides?.["delegate"]).toBeUndefined()
      expect(overrides?.["reviewer"]).toBeUndefined()
      // `oracle` is now disabled on EVERY profile: no gh-router agent file
      // shadows the bundled one any more, and that bundled agent carries
      // `read, grep, find, ls, bash`, a forked context and its own
      // `aliases: advisor`. Left enabled it would reclaim the exact slot this
      // change made tool-less and MCP-only.
      expect(overrides?.["oracle"]).toEqual({ disabled: true })
    }
  })

  test("the bundled oracle is disabled on every profile, peerless included", () => {
    // The override is emitted unconditionally rather than behind a predicate:
    // `piOracleEnabled` returns `true` everywhere, so the old conditional could
    // never fire, and correctness here cannot depend on a per-profile guess.
    for (const profileId of [
      "cheapest",
      "cheapest2",
      "balanced",
      "balanced2",
      "local",
      "local2",
    ] as const) {
      const settings = buildPiSettingsJson({
        profileId,
        searchEnabled: false,
        browseEnabled: false,
      })
      expect(settings.subagents?.agentOverrides?.["oracle"]).toEqual({ disabled: true })
      // The rest of the shared list is unchanged on every profile.
      expect(settings.subagents?.agentOverrides?.["scout"]).toEqual({ disabled: true })
      expect(settings.subagents?.agentOverrides?.["delegate"]).toBeUndefined()
    }
  })

  test("peerless launches emit no subagents key", () => {
    const settings = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
      peers: false,
    })
    expect(settings.subagents).toBeUndefined()
  })

  test("mergeSubagentsSettings deep-merges overrides, user wins", () => {
    // No inputs -> undefined (no key emitted).
    expect(mergeSubagentsSettings(undefined, undefined)).toBeUndefined()
    // Built-only passes through.
    expect(
      mergeSubagentsSettings(undefined, { agentOverrides: { scout: { disabled: true } } }),
    ).toEqual({ agentOverrides: { scout: { disabled: true } } })
    // User entries win per-agent; unrelated user subkeys survive.
    expect(
      mergeSubagentsSettings(
        { agentOverrides: { scout: { disabled: false } }, defaultModel: "x" },
        { agentOverrides: { scout: { disabled: true }, worker: { disabled: true } } },
      ),
    ).toEqual({
      defaultModel: "x",
      agentOverrides: { scout: { disabled: false }, worker: { disabled: true } },
    })
    // Corrupt user input degrades to built-only.
    expect(
      mergeSubagentsSettings("nope", { agentOverrides: { scout: { disabled: true } } }),
    ).toEqual({ agentOverrides: { scout: { disabled: true } } })
  })

  test("a user entry that never mentions disabled keeps our disable", () => {
    // The shape the `pi-subagents` admin UI writes when someone tunes a role.
    // A shallow per-agent spread would replace `{disabled: true}` outright and
    // bring the bundled tool-bearing, forked `oracle` back — along with the
    // `advisor` alias it carries.
    expect(
      mergeSubagentsSettings(
        { agentOverrides: { oracle: { thinking: "high" } } },
        { agentOverrides: { oracle: { disabled: true } } },
      ),
    ).toEqual({ agentOverrides: { oracle: { thinking: "high", disabled: true } } })
    // An explicit decision either way is preserved: turning a disable off is a
    // real choice, and the calibration is not ours to overwrite.
    expect(
      mergeSubagentsSettings(
        { agentOverrides: { oracle: { disabled: false } } },
        { agentOverrides: { oracle: { disabled: true } } },
      ),
    ).toEqual({ agentOverrides: { oracle: { disabled: false } } })
    // A user override of an agent we do NOT disable is untouched.
    expect(
      mergeSubagentsSettings(
        { agentOverrides: { reviewer: { thinking: "low" } } },
        { agentOverrides: { oracle: { disabled: true } } },
      ),
    ).toEqual({ agentOverrides: { reviewer: { thinking: "low" }, oracle: { disabled: true } } })
  })
})

describe("pi/claude isolation", () => {
  test("claude/serve/codex entry points never import lib/pi-*", async () => {
    // Guardrail: Pi alignment work must stay in the Pi surface. Shared
    // modules (launch registry, MCP handler, personas) are consumed, never
    // modified, by Pi changes.
    for (const entry of ["src/claude.ts", "src/serve.ts", "src/codex.ts"]) {
      const text = await Bun.file(entry).text()
      expect(text).not.toContain("lib/pi-")
    }
  })
})

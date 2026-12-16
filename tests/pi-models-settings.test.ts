import { describe, expect, test } from "bun:test"

import {
  buildPiExtensionSource,
  buildPiPrompts,
  buildPiSkills,
} from "~/lib/pi-extension"
import {
  bumpLocalSummarizationRequest,
  PI_LOCAL_SUMMARY_MARKER,
} from "~/lib/pi-local-compaction"
import {
  applyCosmeticUserOverrides,
  buildPiAgentFiles,
  buildPiAppendSystem,
  buildPiLaunchCard,
  buildPiModelsJson,
  buildPiSettingsJson,
  derivePiCompactionSettings,
  PI_HELPERS_AGENT_EXTENSIONS,
  PI_HELPERS_WEB_ACCESS,
  PI_IMAGE_RESIZE_MAX_BYTES,
  piAdvisorModel,
  piAdvisorToolReachable,
  piApiForEndpoints,
  piImageResizeFor,
  piLeadModel,
  piLeadThinking,
  piNativeRoles,
  piOracleEnabled,
  piOracleModel,
  piOracleThinking,
  piProfileModelIds,
  piThinkingLevelMapFor,
  piUsdCostFor,
  PI_MAX_TOKENS_FALLBACK,
  PI_LOCAL_COMPACTION_CONTEXT_WINDOW,
  PI_LOCAL_COMPACTION_MAX_TOKENS,
  PI_LOCAL_COMPACTION_RESERVE_TOKENS,
  PI_LOCAL_CONTEXT_TOKENS,
  PI_LOCAL_THINKING_BUDGETS,
  PI_PROFILE_CONTEXT_TOKENS,
} from "~/lib/pi-models-settings"
import {
  FRESH_CONSULT_CONTRACT,
  FRESH_LOCAL_CONSULT_CONTRACT,
} from "~/lib/claude-md-injection"
import { LOCAL_PROFILE_LEAD_CONTEXT_TOKENS } from "~/lib/local-profile-contract"
import { EFFORT_ORDER } from "~/lib/reasoning-effort"
import { piTierThresholdFor } from "~/lib/pi-tier-windows"

describe("pi cheapest profile", () => {
  test("Luna/max lead, all roles bare 200K", () => {
    expect(piLeadModel("cheapest")).toBe("gpt-6-luna")
    expect(piLeadThinking("cheapest")).toBe("max")
    expect(PI_PROFILE_CONTEXT_TOKENS).toBe(200_000)
    for (const id of piProfileModelIds("cheapest")) {
      expect(id).not.toContain("[1m]")
    }
  })

  test("Sol advisor present (medium), Sol oracle (high)", () => {
    expect(piAdvisorModel("cheapest")).toEqual({
      model: "gpt-5.6-sol",
      thinking: "medium",
    })
    expect(piOracleModel("cheapest")).toBe("gpt-5.6-sol")
  })

  test("three-agent roster, no Plan", () => {
    const names = piNativeRoles("cheapest").map((r) => r.name)
    expect(names).toEqual(["Explore", "General-Purpose", "reviewer"])
  })

  test("agent files are the native roster only, never a consultant", () => {
    // The consults are MCP tools now. An `agents/advisor.md` or
    // `agents/oracle.md` here would reintroduce a tool-less subagent next to a
    // tool that already does the same job, and shadow the bundled oracle on a
    // model of its own choosing.
    const files = buildPiAgentFiles("cheapest")
    expect(Object.keys(files).sort()).toEqual([
      "agents/explore.md",
      "agents/general-purpose.md",
      "agents/reviewer.md",
    ])
    // Every agent pins the gh-router provider and a thinking level.
    for (const content of Object.values(files)) {
      expect(content).toContain("model: gh-router/")
      expect(content).toContain("thinking: ")
      expect(content).not.toContain("[1m]")
    }
  })
})

describe("pi balanced profile", () => {
  test("Sol/medium lead", () => {
    expect(piLeadModel("balanced")).toBe("gpt-5.6-sol")
    expect(piLeadThinking("balanced")).toBe("medium")
  })

  test("advisor-free by design across every surface", () => {
    expect(piAdvisorModel("balanced")).toBeUndefined()
    const files = buildPiAgentFiles("balanced")
    expect(Object.keys(files).some((k) => k.includes("advisor"))).toBe(false)
    for (const content of Object.values(files)) {
      expect(content.toLowerCase()).not.toContain("advisor")
    }
    expect(
      buildPiSkills({ profileId: "balanced", peers: true, swe: true }).some((s) =>
        s.dir.includes("advisor"),
      ),
    ).toBe(false)
    expect(
      buildPiPrompts({ profileId: "balanced", swe: true }).some((p) =>
        p.name.includes("plan-review"),
      ),
    ).toBe(false)
    expect(buildPiAppendSystem("balanced")).toContain("no advisor")
    const ext = buildPiExtensionSource({ profileId: "balanced" })
    expect(ext).not.toContain("advisor")
  })

  test("MCP advisor prose follows the persona allowlist, not just the role", () => {
    for (const profileId of ["cheapest", "cheapest2", "local", "local2"] as const) {
      expect(piAdvisorModel(profileId)).toBeDefined()
      expect(piAdvisorToolReachable(profileId)).toBe(true)
      const files = buildPiAgentFiles(profileId)
      expect(files["agents/reviewer.md"]).toContain("mcp__gh_router_peers__advisor")
      const digest = buildPiAppendSystem(profileId)
      expect(digest).toContain("mcp__gh_router_peers__advisor")
      // The full consult policy still rides the digest on every
      // advisor-bearing profile, not a pointer to a file Pi never writes.
      const expected = ["local"].includes(profileId)
        ? FRESH_LOCAL_CONSULT_CONTRACT
        : FRESH_CONSULT_CONTRACT
      expect(digest).toContain(expected.trimEnd())
      if (profileId === "local") {
        expect(digest).not.toContain("each costs real time and money")
      }
    }
    for (const profileId of ["balanced", "balanced2"] as const) {
      expect(piAdvisorToolReachable(profileId)).toBe(false)
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        expect(content).not.toContain("mcp__gh_router_peers__advisor")
      }
      expect(buildPiAppendSystem(profileId)).not.toContain("mcp__gh_router_peers__advisor")
    }
  })

  test("a profile with no advisor role never advertises one", () => {
    // `cheaplocal` is deliberately absent from Pi's profile union: `pi.ts`
    // refuses that launch, so the Advisor it now serves over local egress is a
    // Claude-path fact (asserted in the MCP route suite and the launch-profile
    // suite, not here). This keeps the Pi-side contract honest: every profile
    // Pi can actually launch either names the MCP advisor or says there is
    // none.
    expect(buildPiAppendSystem("balanced")).toContain("has no advisor")
    expect(buildPiAppendSystem("local")).not.toContain("has no advisor")
    for (const profileId of ["balanced", "balanced2"] as const) {
      expect(piAdvisorModel(profileId)).toBeUndefined()
    }
  })

  test("reviewer may delegate Explore", () => {
    const files = buildPiAgentFiles("balanced")
    const reviewer = files["agents/reviewer.md"]
    expect(reviewer).toContain("allowedAgents: Explore")
  })
})

describe("pi models.json", () => {
  test("Responses provider (roster is Responses-only), tier windows, bare rows", () => {
    const windows: Record<string, number> = {
      "gpt-6-luna": 272_000,
      "gpt-5.6-sol": 272_000,
      "grok-4.6": 200_000,
    }
    for (const profile of ["cheapest", "balanced"] as const) {
      const json = buildPiModelsJson({
        serverUrl: "http://127.0.0.1:8787",
        profileId: profile,
      })
      const provider = json.providers["gh-router"]
      expect(provider.baseUrl).toBe("http://127.0.0.1:8787/v1")
      // Luna/Sol/Grok serve /v1/responses only; chat completions is a
      // Copilot 400 for them (observed live).
      expect(provider.api).toBe("openai-responses")
      expect(provider.apiKey).toBe("dummy")
      expect(provider.authHeader).toBe(true)
      expect(provider.models.length).toBeGreaterThan(0)
      for (const m of provider.models) {
        expect(m.contextWindow).toBe(windows[m.id] ?? 200_000)
        expect(m.reasoning).toBe(true)
        expect(m.id).not.toContain("[1m]")
        expect(m.maxTokens).toBeGreaterThanOrEqual(16)
        expect(m.api).toBeUndefined()
      }
    }
  })

  test("maxTokens from catalog, floored, with fallback; cost passthrough; api override", () => {
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, maxOutputTokens: 128_000, efforts: ["max"], endpoints: ["responses"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["responses"] },
      ],
      apiOverrides: { "gpt-5.6-sol": "openai-completions" },
    })
    const rows = Object.fromEntries(
      json.providers["gh-router"].models.map((m) => [m.id, m]),
    )
    expect(rows["gpt-6-luna"].maxTokens).toBe(128_000)
    expect(rows["gpt-6-luna"].cost).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    })
    expect(rows["gpt-6-luna"].api).toBeUndefined()
    // No output metadata -> documented fallback (proxy floor is 16).
    expect(rows["gpt-5.6-sol"].maxTokens).toBe(PI_MAX_TOKENS_FALLBACK)
    expect(rows["gpt-5.6-sol"].cost).toBeUndefined()
    expect(rows["gpt-5.6-sol"].api).toBe("openai-completions")
  })

  test("emitted lead triple is proxy-acceptable on /v1/responses", () => {
    // Contract: what Pi sends for the lead (model + thinking effort +
    // output cap) must pass the proxy's responses guards with no
    // translation: recognized effort tier, output floor, bare slug.
    for (const profile of ["cheapest", "balanced"] as const) {
      const json = buildPiModelsJson({
        serverUrl: "http://127.0.0.1:8787",
        profileId: profile,
        catalog: [
          { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, maxOutputTokens: 128_000, efforts: ["max"], endpoints: ["responses"] },
          { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, maxOutputTokens: 64_000, efforts: ["medium", "high"], endpoints: ["responses"] },
          { id: "grok-4.6", maxContextTokens: 500_000, maxPromptTokens: 300_000, maxOutputTokens: 128_000, efforts: ["medium"], endpoints: ["responses"] },
        ],
      })
      const provider = json.providers["gh-router"]
      expect(provider.api).toBe("openai-responses")
      for (const m of provider.models) {
        // Effort Pi will send (modelThinkingLevels/agent thinking resolve
        // to these) must be a recognized Copilot tier — direct
        // /v1/responses performs no bucketing or clamping.
        const thinking =
          m.id === provider.models[0].id
            ? piLeadThinking(profile)
            : undefined
        if (thinking !== undefined) {
          expect(EFFORT_ORDER as ReadonlyArray<string>).toContain(thinking)
        }
        expect(m.maxTokens).toBeGreaterThanOrEqual(16)
        expect(m.id).not.toContain("[1m]")
      }
    }
  })

  test("cost is all-or-nothing: partial figures omit the object", () => {
    // Pi quirk (verified live): a partial cost object silently rejects
    // the whole provider ("Unknown provider"). Never guess zero.
    const full = {
      batch_size: 1_000_000,
      input_price: 10_000_000_000,
      output_price: 50_000_000_000,
      cache_read_price: 1_000_000_000,
      cache_write_price: 12_500_000_000,
    }
    expect(piUsdCostFor(full)).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    })
    const { cache_write_price: dropped, ...partial } = full
    expect(dropped).toBe(12_500_000_000)
    expect(piUsdCostFor(partial)).toBeUndefined()
    expect(piUsdCostFor(undefined)).toBeUndefined()
    expect(piUsdCostFor({ batch_size: 0, input_price: 1 })).toBeUndefined()
  })

  test("window is capped at the advertised catalog total", () => {
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 200_000, maxPromptTokens: 150_000, efforts: ["max"], endpoints: ["responses"] },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["responses"] },
      ],
    })
    const rows = Object.fromEntries(
      json.providers["gh-router"].models.map((m) => [m.id, m.contextWindow]),
    )
    expect(rows["gpt-6-luna"]).toBe(200_000)
    expect(rows["gpt-5.6-sol"]).toBe(272_000)
  })
})

describe("pi models.json local profiles", () => {
  const SESSION = "pi-session-local-1"
  const LAUNCH_SECRET = "launch-secret-local-1"

  test("anthropic-messages provider, tier rows carry the launch session id", () => {
    for (const profile of ["local", "local2"] as const) {
      const json = buildPiModelsJson({
        serverUrl: "http://127.0.0.1:8787",
        profileId: profile,
        sessionId: SESSION,
        launchSecret: LAUNCH_SECRET,
      })
      const provider = json.providers["gh-router"]
      // The local endpoint speaks Anthropic Messages natively, so that is the
      // provider default; the Copilot-served rows override it per model.
      expect(provider.api).toBe("anthropic-messages")
      // Pi's bundled Anthropic client POSTs `{baseUrl}/v1/messages`, so the
      // local root must be the bare origin. Measured against the installed
      // Pi bundle: on the `/v1` root it requested `/v1/v1/messages` and the
      // proxy answered 404.
      expect(provider.baseUrl).toBe("http://127.0.0.1:8787")
      const rows = Object.fromEntries(provider.models.map((m) => [m.id, m]))
      // Lead and native tiers carry one session key. `local` adds the two
      // opaque consult ids to the same local transport; `local2`'s Sol
      // consults stay Copilot-served and have no local row.
      const sessionHeaders = {
        "x-claude-code-session-id": SESSION,
        "X-GH-Router-Launch-Secret": LAUNCH_SECRET,
      }
      for (const id of ["haiku", "opus", "sonnet"]) {
        expect(rows[id]?.headers).toEqual(sessionHeaders)
      }
      if (profile === "local") {
        expect(rows.advisor?.headers).toEqual(sessionHeaders)
        expect(rows.oracle?.headers).toEqual(sessionHeaders)
      } else {
        expect(rows.advisor).toBeUndefined()
        expect(rows.oracle).toBeUndefined()
      }
      for (const id of ["opus", "sonnet", "haiku"]) {
        const row = rows[id]
        expect(row).toBeDefined()
        // The endpoint 400s a request that carries no session id, and the
        // proxy needs the launch secret to know the lead traffic belongs to
        // a local launch rather than an unbound BYO caller.
        expect(row.headers).toEqual({
          "x-claude-code-session-id": SESSION,
          "X-GH-Router-Launch-Secret": LAUNCH_SECRET,
        })
        // Bare tier ids inherit the provider's Anthropic wire format.
        expect(row.api).toBeUndefined()
        // Pi's window for the local family, NOT the Claude client's 200K:
        // the endpoint was measured to accept ~720K, and 272K is the tier
        // boundary the Copilot roster already budgets against.
        expect(row.contextWindow).toBe(PI_LOCAL_CONTEXT_TOKENS)
        expect(row.contextWindow).toBeGreaterThan(LOCAL_PROFILE_LEAD_CONTEXT_TOKENS)
        // We know nothing about the endpoint's pricing or effort ladder, so
        // neither is invented here.
        expect(row.cost).toBeUndefined()
        expect(row.thinkingLevelMap).toBeUndefined()
      }
      // Only local2 has a Copilot-served row (its advisor and oracle on Sol),
      // and that row must not be sent down the Anthropic wire. `local` allows
      // no Copilot model at all, so the id must not appear.
      const sol = rows["gpt-6.2-sol"]
      if (profile === "local2") {
        expect(sol).toBeDefined()
        expect(sol.api).toBe("openai-responses")
        expect(sol.headers).toBeUndefined()
        // Pi's OpenAI client POSTs `{baseUrl}/responses`, so the Copilot-served
        // rows carry the `/v1` root the provider no longer supplies.
        expect(sol.baseUrl).toBe("http://127.0.0.1:8787/v1")
      } else {
        expect(sol).toBeUndefined()
      }
      // The local tier rows inherit the bare origin and must NOT carry one.
      for (const id of ["opus", "sonnet", "haiku"]) {
        expect(rows[id].baseUrl).toBeUndefined()
      }
    }
  })

  test("no session id means no header rather than an empty one", () => {
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "local",
    })
    for (const m of json.providers["gh-router"].models) {
      expect(m.headers).toBeUndefined()
    }
  })

  test("each header is emitted only when its value is supplied", () => {
    const secretOnly = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "local2",
      launchSecret: LAUNCH_SECRET,
    })
    const sessionOnly = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "local2",
      sessionId: SESSION,
    })
    for (const [json, expected] of [
      [secretOnly, { "X-GH-Router-Launch-Secret": LAUNCH_SECRET }],
      [sessionOnly, { "x-claude-code-session-id": SESSION }],
    ] as const) {
      const rows = Object.fromEntries(
        json.providers["gh-router"].models.map((m) => [m.id, m]),
      )
      for (const id of ["opus", "sonnet", "haiku"]) {
        expect(rows[id].headers).toEqual(expected)
      }
      // A Copilot-served row is never bound to the local launch.
      expect(rows["gpt-6.2-sol"].headers).toBeUndefined()
    }
  })

  test("roster: bare tier ids and a LOCAL-tier consultant on local", () => {
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "local",
    })
    // No Copilot-served row at all: `local` may bill no Copilot model. The
    // three tier ids plus the two opaque consult ids are all answered by the
    // local endpoint. `enabledModels` must list exactly those rows: a
    // consult id missing from the picker cannot be selected in Pi.
    const expectedIds = ["advisor", "haiku", "opus", "oracle", "sonnet"]
    expect(
      json.providers["gh-router"].models.map((m) => m.id).sort(),
    ).toEqual(expectedIds)
    expect(
      buildPiSettingsJson({ profileId: "local", searchEnabled: true, browseEnabled: true })
        .enabledModels.map((id) => id.replace(/^gh-router\//, ""))
        .sort(),
    ).toEqual(expectedIds)
    // Both opaque ids carry the same rank as the wire effort, even though
    // they are absent from the catalog table the other tiers read.
    const localSettings = buildPiSettingsJson({ profileId: "local", searchEnabled: true, browseEnabled: true })
    expect(localSettings.modelThinkingLevels?.["gh-router/advisor"]).toBe("high")
    expect(localSettings.modelThinkingLevels?.["gh-router/oracle"]).toBe("high")

    expect(piLeadModel("local")).toBe("opus")
    expect(piNativeRoles("local").map((r) => `${r.name}:${r.model}`)).toEqual([
      "Explore:haiku",
      "General-Purpose:sonnet",
      "reviewer:opus",
    ])
    expect(piAdvisorModel("local")).toEqual({
      model: "advisor",
      thinking: "high",
    })
    expect(piAdvisorModel("local2")).toEqual({
      model: "gpt-6.2-sol",
      thinking: "high",
    })
    // Both consult ids are opaque endpoint ids, not lead-tier aliases: an
    // Oracle pinned to `opus` would collapse the two roles onto one wire id.
    expect(piOracleEnabled("local")).toBe(true)
    expect(piOracleModel("local")).toBe("oracle")
    // Both frontmatter declarations match the wire: the local contract's
    // consult effort is the value passed through `sendLocalMessages` as
    // `output_config.effort`. No clamping is needed, so the declaration and
    // the request cannot disagree.
    expect(piOracleThinking("local")).toBe("high")
    // `local2` keeps the contracted Copilot consultant.
    expect(piOracleEnabled("local2")).toBe(true)
    expect(piOracleModel("local2")).toBe("gpt-6.2-sol")
    expect(piOracleThinking("local2")).toBe("high")
  })

  test("no profile publishes an oracle agent, and the bundled one is disabled", () => {
    // The Oracle is the MCP tool. A Pi agent file used to shadow the bundled
    // `oracle`; with that file gone the shadow is gone too, so the bundled
    // agent — `read, grep, find, ls, bash`, `defaultContext: fork`, and
    // `aliases: advisor` — would come back and reclaim the slot. The override
    // is what keeps the consult tool-less and cold-start on every transport.
    for (const profileId of [
      "cheapest",
      "cheapest2",
      "balanced",
      "balanced2",
      "local",
      "local2",
    ] as const) {
      const files = buildPiAgentFiles(profileId)
      expect(files["agents/oracle.md"]).toBeUndefined()
      expect(files["agents/advisor.md"]).toBeUndefined()
      // The only nesting edge left names a real roster agent. The body may
      // still name the MCP tool — that is a tool, not a roster target.
      expect(files["agents/general-purpose.md"]).toContain("allowedAgents: reviewer")
      expect(files["agents/general-purpose.md"]).not.toContain("allowedAgents: reviewer, oracle")
      const settings = buildPiSettingsJson({
        profileId,
        searchEnabled: false,
        browseEnabled: false,
      }) as { subagents?: { agentOverrides?: Record<string, { disabled?: boolean }> } }
      expect(settings.subagents?.agentOverrides?.["oracle"]).toEqual({ disabled: true })
      // `pi-subagents` resolves an alias through the SAME effective list the
      // override removes the agent from, so disabling `oracle` also takes its
      // `aliases: advisor` with it. Naming the alias was the other way back in.
      expect(settings.subagents?.agentOverrides?.["advisor"]).toBeUndefined()
    }
  })

  test("generated guidance names the MCP consults and no subagent alias", () => {
    for (const profileId of ["cheapest", "cheapest2"] as const) {
      const files = buildPiAgentFiles(profileId)
      const reviewer = files["agents/reviewer.md"]!
      // The reviewer is a leaf with a prompt-level call budget. It used to
      // carry a nesting grant naming the `advisor` alias; that target is gone.
      expect(reviewer).not.toContain("allowedAgents")
      expect(reviewer).toContain("mcp__gh_router_peers__advisor")
      expect(reviewer).toContain("at most 5 advisor calls")
      const digest = buildPiAppendSystem(profileId)
      expect(digest).toContain("mcp__gh_router_peers__oracle")
      expect(digest).toContain("mcp__gh_router_peers__advisor")
      // One sentence states the whole surface, so no prose can drift into
      // advertising an alias that no longer exists.
      expect(digest).toContain("there are no advisor or oracle subagents")
      expect(digest).not.toContain("deprecated alias")
      // Fresh context and cost/verification framing survive the transport switch.
      expect(digest).toContain("Consulting `advisor` and `oracle`")
      // ...but the "write it all yourself" sentence does not: Pi now appends a
      // bounded transcript to the consult, so the lead is told to write what
      // the transcript cannot rather than to duplicate the session.
      expect(digest).toContain("appends a bounded transcript of this session")
      expect(digest).not.toContain("make the brief self-contained")
      expect(digest).toContain("each costs real time and money")
      expect(digest).toContain("Verify, don't vote")
    }
    // The skills and prompts carry the consults too, and neither names an alias.
    const skills = buildPiSkills({ profileId: "cheapest", peers: true, swe: true })
    const oracleSkill = skills.find((s) => s.dir === "gh-oracle")!
    expect(oracleSkill.content).toContain("mcp__gh_router_peers__oracle")
    expect(oracleSkill.content).toContain("no oracle subagent")
    expect(oracleSkill.content).not.toContain("deprecated alias")
    // Only the two review prompts exist; `/plan-review` went with the alias.
    expect(buildPiPrompts({ profileId: "cheapest", swe: true }).map((p) => p.name)).toEqual([
      "review",
      "parallel-review",
    ])
  })
})

describe("pi models.json vision + thinking + api parity", () => {
  test("vision fail-open: unknown advertises image, explicit false is text-only", () => {
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["max"], endpoints: ["responses"], vision: true },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["responses"], vision: false },
      ],
    })
    const rows = Object.fromEntries(
      json.providers["gh-router"].models.map((m) => [m.id, m]),
    )
    expect(rows["gpt-6-luna"].input).toEqual(["text", "image"])
    expect(rows["gpt-5.6-sol"].input).toEqual(["text"])
    // No catalog entry at all also fails open (preflight is the backstop).
    const bare = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
    })
    for (const m of bare.providers["gh-router"].models) {
      expect(m.input).toEqual(["text", "image"])
    }
  })

  test("thinkingLevelMap mirrors the catalog effort allowlist", () => {
    expect(piThinkingLevelMapFor(["high"])).toEqual({
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    })
    expect(piThinkingLevelMapFor([])).toBeUndefined()
    expect(piThinkingLevelMapFor(undefined)).toBeUndefined()
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["max"], endpoints: ["responses"] },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: [], endpoints: ["responses"] },
      ],
    })
    const rows = Object.fromEntries(
      json.providers["gh-router"].models.map((m) => [m.id, m]),
    )
    expect(rows["gpt-6-luna"].thinkingLevelMap?.["max"]).toBe("max")
    expect(rows["gpt-6-luna"].thinkingLevelMap?.["low"]).toBeNull()
    expect(rows["gpt-5.6-sol"].thinkingLevelMap).toBeUndefined()
  })

  test("inputLimits resize is conservative and clamps to small catalog limits", () => {
    const resize = piImageResizeFor(true, 3 * 1024 * 1024)
    expect(resize?.images?.resize?.maxWidth).toBe(1568)
    expect(resize?.images?.resize?.maxBytes).toBe(PI_IMAGE_RESIZE_MAX_BYTES)
    // Text-only models carry no budget.
    expect(piImageResizeFor(false, 3 * 1024 * 1024)).toBeUndefined()
    // A tiny catalog limit clamps the encoded budget (decoded × 4/3).
    const small = piImageResizeFor(true, 3000)
    expect(small?.images?.resize?.maxBytes).toBe(4000)
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["max"], endpoints: ["responses"], vision: true, maxImageBytes: 3 * 1024 * 1024 },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["responses"], vision: false },
      ],
    })
    const rows = Object.fromEntries(
      json.providers["gh-router"].models.map((m) => [m.id, m]),
    )
    expect(rows["gpt-6-luna"].inputLimits?.images?.resize?.maxBytes).toBe(
      PI_IMAGE_RESIZE_MAX_BYTES,
    )
    expect(rows["gpt-5.6-sol"].inputLimits).toBeUndefined()
  })

  test("api override derives from catalog endpoints, explicit wins", () => {
    expect(piApiForEndpoints(["/responses"])).toBe("openai-responses")
    expect(piApiForEndpoints(["/chat/completions"])).toBe("openai-completions")
    expect(piApiForEndpoints([])).toBeUndefined()
    expect(piApiForEndpoints(undefined)).toBeUndefined()
    // Responses-capable rows omit the override (matches provider default).
    const json = buildPiModelsJson({
      serverUrl: "http://127.0.0.1:8787",
      profileId: "cheapest",
      catalog: [
        { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["max"], endpoints: ["/responses"] },
        { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["/responses"] },
      ],
    })
    for (const m of json.providers["gh-router"].models) {
      expect(m.api).toBeUndefined()
    }
  })
})

describe("pi cosmetic user overrides", () => {
  const built = () =>
    buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
    })

  test("empty user settings change nothing", () => {
    expect(applyCosmeticUserOverrides({}, built())).toEqual({})
    expect(applyCosmeticUserOverrides(undefined, built())).toEqual({})
  })

  test("user look wins for presentational keys", () => {
    const overrides = applyCosmeticUserOverrides(
      {
        hideThinkingBlock: false,
        theme: "tokyo-night",
        terminalTheme: false,
        thinkingMode: "full",
        bashIntent: "model",
        readOutputMode: "preview",
        themeAdaptive: false,
        toolBackground: "border",
        terminal: { showImages: false },
        markdown: { mermaid: "off" },
      },
      built(),
    )
    expect(overrides).toEqual({
      hideThinkingBlock: false,
      theme: "tokyo-night",
      terminalTheme: false,
      thinkingMode: "full",
      bashIntent: "model",
      readOutputMode: "preview",
      themeAdaptive: false,
      toolBackground: "border",
      terminal: { showImages: false },
      markdown: { mermaid: "off" },
    })
  })

  test("load-bearing keys never override, unknown keys ignored", () => {
    const overrides = applyCosmeticUserOverrides(
      {
        defaultModel: "gpt-5.6-sol",
        defaultTools: ["read"],
        packages: [],
        compaction: {},
        somethingElse: 1,
      },
      built(),
    )
    expect(overrides).toEqual({})
  })

  test("explicit undefined does not override", () => {
    const overrides = applyCosmeticUserOverrides(
      { hideThinkingBlock: undefined },
      built(),
    )
    expect(overrides).toEqual({})
  })

  test("rendering keys are cosmetic too", () => {
    const built = () =>
      buildPiSettingsJson({
        profileId: "cheapest",
        searchEnabled: false,
        browseEnabled: false,
      })
    const overrides = applyCosmeticUserOverrides(
      { markdown: { mermaid: "off" }, collapseChangelog: false },
      built(),
    )
    expect(overrides).toEqual({ markdown: { mermaid: "off" }, collapseChangelog: false })
  })

  test("a user who prefers fullscreen keeps it", () => {
    // Fullscreen is an opt-in, not a prohibition: a user who has set their
    // own terminal mode must not have it overwritten at launch.
    const overrides = applyCosmeticUserOverrides(
      {
        tuiMode: "fullscreen",
        quietStartup: false,
        fullscreenScrollbar: "always",
        fullscreenCopyOnSelect: false,
        fullscreenWheelScrollLines: 3,
        fullscreenExitOutput: "resume-hint",
      },
      built(),
    )
    expect(overrides).toEqual({
      tuiMode: "fullscreen",
      quietStartup: false,
      fullscreenScrollbar: "always",
      fullscreenCopyOnSelect: false,
      fullscreenWheelScrollLines: 3,
      fullscreenExitOutput: "resume-hint",
    })
  })

  test("a user who prefers regular mode keeps it", () => {
    const overrides = applyCosmeticUserOverrides(
      { tuiMode: "regular" },
      built(),
    )
    expect(overrides).toEqual({ tuiMode: "regular" })
  })
})

describe("pi tui defaults", () => {
  const built = () =>
    buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
    })

  test("regular mode is the launch default", () => {
    expect(built().tuiMode).toBe("regular")
  })

  test("the startup banner is suppressed because the router prints its own", () => {
    expect(built().quietStartup).toBe(true)
  })

  test("the fullscreen knobs are pinned for --fullscreen launches", () => {
    // These are load-bearing when fullscreen is selected: frozen to Pi's
    // defaults except the wheel, pinned to 1 so browsers cannot turn one
    // event into 6 lines.
    const s = built()
    expect(s.fullscreenExitOutput).toBe("transcript")
    expect(s.fullscreenScrollbar).toBe("auto")
    expect(s.fullscreenCopyOnSelect).toBe(true)
    expect(s.fullscreenWheelScrollLines).toBe(1)
  })

  test("project trust is never relaxed by the generated settings", () => {
    // Auto-trust would let a cloned repository load its own extensions at
    // startup. That is a security downgrade, not a convenience, so the key
    // stays absent and Pi's "ask" default applies.
    const raw = built() as unknown as Record<string, unknown>
    expect("defaultProjectTrust" in raw).toBe(false)
  })
})

describe("pi launch card", () => {
  const full = {
    version: "0.3.321",
    profileId: "cheapest" as const,
    accountType: "enterprise",
    login: "animeshkundu",
    copilotVersion: "0.48.1",
    vsCodeVersion: "1.139.0",
    lead: "gpt-6-luna",
    modelCount: 2,
    peers: true,
    helpers: true,
    ui: true,
    swe: false,
    search: true,
    browse: false,
    serverUrl: "http://127.0.0.1:59088",
  }

  test("three aligned lines, no timestamps or icons", () => {
    const card = buildPiLaunchCard(full)
    expect(card).toBe(
      [
        "github-router v0.3.321 · pi (cheapest)",
        "  enterprise · animeshkundu · copilot chat 0.48.1 · vscode 1.139.0",
        "  lead gpt-6-luna · 2 models · peers helpers ui search · http://127.0.0.1:59088",
      ].join("\n"),
    )
  })

  test("MCP groups are named only when the resolved surface carries them", () => {
    // The card receives the resolved decision, not `state`, because a group
    // reaches a Pi session only when the mirror carries it: naming one the
    // mirror does not have would be the same invisible-tool confusion the
    // card exists to prevent.
    expect(buildPiLaunchCard(full)).not.toContain("kusto")
    const card = buildPiLaunchCard({ ...full, browse: true, mcpGroups: ["ado", "kusto"] })
    expect(card.split("\n")[2]).toBe(
      "  lead gpt-6-luna · 2 models · peers helpers ui search browse ado kusto · http://127.0.0.1:59088",
    )
  })

  test("a group list carrying the flag-named groups does not repeat them", () => {
    // The real list carries `peers` and `search` too, which the booleans above
    // already printed.
    const card = buildPiLaunchCard({
      ...full,
      mcpGroups: ["peers", "search", "workers", "ado"],
    })
    expect(card.split("\n")[2]).toBe(
      "  lead gpt-6-luna · 2 models · peers helpers ui search workers ado · http://127.0.0.1:59088",
    )
  })

  test("peerless collapses the surface, missing facts omitted cleanly", () => {
    const card = buildPiLaunchCard({
      ...full,
      peers: false,
      helpers: false,
      ui: false,
      search: false,
      browse: false,
      login: undefined,
      copilotVersion: undefined,
      vsCodeVersion: undefined,
    })
    expect(card).toBe(
      [
        "github-router v0.3.321 · pi (cheapest)",
        "  enterprise",
        "  lead gpt-6-luna · 2 models · peerless · http://127.0.0.1:59088",
      ].join("\n"),
    )
  })

  test("a launch without --foreign says nothing about foreign artifacts", () => {
    // The card is the ONLY place the bridge reports itself, so an absent
    // bridge must be absent from the card rather than reported as zeros.
    expect(buildPiLaunchCard(full)).not.toContain("foreign")
  })

  test("--foreign reports counts, renames and skips", () => {
    const card = buildPiLaunchCard({
      ...full,
      foreign: {
        agents: 3,
        skills: 2,
        prompts: 1,
        renamed: [{ from: "writer", to: "writer-user" }],
        skipped: [{ name: "reviewer", reason: "name is owned by gh-router" }],
      },
    })
    expect(card.split("\n").slice(3)).toEqual([
      "  foreign: 3 foreign agents (lazy) · 1 prompts · 2 skills",
      "    renamed writer → writer-user",
      "    skipped reviewer (name taken by gh-router)",
    ])
  })

  test("zero skills or prompts drop out of the foreign line", () => {
    const card = buildPiLaunchCard({
      ...full,
      foreign: { agents: 1, skills: 0, prompts: 0, renamed: [], skipped: [] },
    })
    // No empty plural, no "0 skills": the line names only what arrived.
    expect(card).toContain("  foreign: 1 foreign agents (lazy)")
    expect(card).not.toContain("0 skills")
    expect(card).not.toContain("renamed")
  })

  test("unbridged artifacts earn one discovery line on the card", () => {
    // consola info is sunk by enableFileLogging() in TUI mode, so the card is
    // the only channel that can tell a user the flag exists.
    const card = buildPiLaunchCard({ ...full, foreignAvailable: 4 })
    expect(card.split("\n")[3]).toBe(
      "  foreign: 4 agent definition(s) found, not bridged · add --foreign",
    )
  })

  test("the discovery line never appears when artifacts are absent or bridged", () => {
    expect(buildPiLaunchCard({ ...full, foreignAvailable: 0 })).not.toContain("foreign")
    expect(
      buildPiLaunchCard({
        ...full,
        foreignAvailable: 3,
        foreign: { agents: 3, skills: 0, prompts: 0, renamed: [], skipped: [] },
      }),
    ).not.toContain("not bridged")
  })
})

describe("pi settings.json", () => {
  test("narrow scope, limited tools, retry on", () => {
    const settings = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
    })
    expect(settings.defaultProvider).toBe("gh-router")
    expect(settings.defaultModel).toBe("gpt-6-luna")
    expect(settings.enabledModels).toContain("gh-router/gpt-6-luna")
    expect(settings.defaultTools).toEqual([
      "read",
      "bash",
      "powershell",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
    ])
    expect(settings.retry).toEqual({ enabled: true, maxRetries: 3, provider: { maxRetries: 0 } })
    // Per-model startup thinking stays on catalog-supported tiers.
    expect(settings.modelThinkingLevels?.["gh-router/gpt-6-luna"]).toBe("max")
    // Native image loop switches (never blockImages).
    expect(settings.images).toEqual({ autoResize: true, blockImages: false })
    expect(settings.terminal).toEqual({ showImages: true, imageWidthCells: 60, showTerminalProgress: true })
    // Zero-token display richness: mermaid streams, changelog condensed.
    expect(settings.collapseChangelog).toBe(true)
    // Mermaid streams in the TUI (display-only, zero tokens).
    expect(settings.markdown).toEqual({ mermaid: "streaming" })
    expect(settings.transport).toBe("auto")
    // pi-subagents loads extensions ONLY (third-party skills/prompts
    // filtered out so they never reach Ctrl+O).
    expect(settings.packages).toContainEqual({
      source: "npm:pi-subagents",
      skills: [],
      prompts: [],
    })
    // Helpful bundle rides peers by default (extensions-only filters).
    // `pi-mcp-adapter` is gone: an extension that registers `/mcp` replaces
    // built-in MCP for the session, so it would suppress the native servers
    // the router publishes through `<mirror>/mcp.json`.
    expect(JSON.stringify(settings.packages)).not.toContain("pi-mcp-adapter")
    expect(settings.packages).toContainEqual(PI_HELPERS_AGENT_EXTENSIONS)
    // No third-party statusline package: the footer is built into the
    // mode's own gh-router-pi extension (the community bridge never sees
    // the launch mirror, so it cannot drive a per-launch footer).
    expect(settings.packages).not.toContain("npm:pi-statusline")
    expect(settings.packages).toContain("local:gh-router-pi")
  })

  test("helpers off drops the bundle but keeps pi-subagents + footer", () => {
    const settings = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
      helpers: false,
    })
    expect(settings.packages).toContainEqual({
      source: "npm:pi-subagents",
      skills: [],
      prompts: [],
    })
    expect(
      settings.packages.some(
        (p) => typeof p === "object" && p.source === "npm:pi-mcp-adapter",
      ),
    ).toBe(false)
    expect(settings.packages).toContain("local:gh-router-pi")
  })

  test("web-access rides helpers only when search and browse are both off", () => {
    const off = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
    })
    expect(off.packages).toContainEqual(PI_HELPERS_WEB_ACCESS)
    const onSearch = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: true,
      browseEnabled: false,
    })
    expect(onSearch.packages).not.toContainEqual(PI_HELPERS_WEB_ACCESS)
    const onBrowse = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: true,
    })
    expect(onBrowse.packages).not.toContainEqual(PI_HELPERS_WEB_ACCESS)
  })

  test("ui transcript package is default-on, pi-code stays opt-out", () => {
    const bare = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
    })
    // Presentational only (grouped rows, Shiki diffs) — zero model cost.
    expect(bare.packages).toContain("npm:pi-claude-code-ui")
    // Claude-Code look: hidden thinking, one-line tool rows (expandable via
    // Ctrl+O), and a transcript that draws live thinking then collapses it.
    expect(bare.hideThinkingBlock).toBe(true)
    // cc-ui's chrome now follows the active theme instead of a fixed palette;
    // with `theme: "system"` that means it follows the terminal too.
    expect(bare.themeAdaptive).toBe(true)
    expect(bare.groupToolCalls).toBe(true)
    expect(bare.readOutputMode).toBe("summary")
    expect(bare.searchOutputMode).toBe("count")
    expect(bare.mcpOutputMode).toBe("summary")
    expect(bare.bashOutputMode).toBe("summary")
    expect(bare.toolBackground).toBe("transparent")
    expect(bare.thinkingMode).toBe("live")
    // Cost contract: bash labels are upstream's "model" default, which adds a
    // tool field plus an instruction line to every turn. Pinned off.
    expect(bare.bashIntent).toBe("off")
    // Follow the terminal's palette rather than a fixed palette. cc-ui rewrote
    // our old `claude-code-dark` pin to `system` at session_start anyway, so
    // emitting the pin only bought a startup flash and a lying settings file.
    expect(bare.theme).toBe("system")
    expect(bare.terminalTheme).toBe(true)
    // The CC palettes still ship as data, so `/settings` can pick one.
    expect(bare.packages).toContainEqual({
      source: "npm:better-claude-code-ui",
      themes: ["theme/*.json"],
      extensions: [],
      skills: [],
      prompts: [],
    })
    // pi-code behaviors would collide with router-owned /memory + /context.
    expect(bare.packages).not.toContain("npm:pi-code")
    const noUi = buildPiSettingsJson({
      profileId: "cheapest",
      searchEnabled: false,
      browseEnabled: false,
      ui: false,
    })
    expect(noUi.packages).not.toContain("npm:pi-claude-code-ui")
    expect(noUi.packages).toContain("local:gh-router-pi")
    // UI companion keys are inert without the package, so omitted;
    // thinking stays hidden regardless (native Pi setting, not cc-ui).
    expect(noUi.themeAdaptive).toBeUndefined()
    expect(noUi.groupToolCalls).toBeUndefined()
    expect(noUi.readOutputMode).toBeUndefined()
    expect(noUi.toolBackground).toBeUndefined()
    expect(noUi.theme).toBeUndefined()
    expect(noUi.terminalTheme).toBeUndefined()
    expect(noUi.thinkingMode).toBeUndefined()
    expect(noUi.bashIntent).toBeUndefined()
    expect(
      noUi.packages.some(
        (p) => typeof p === "object" && p.source === "npm:better-claude-code-ui",
      ),
    ).toBe(false)
    expect(noUi.hideThinkingBlock).toBe(true)
  })
})

describe("pi compaction derivation", () => {
  const catalog = [
    { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["high", "max"], endpoints: ["responses"] },
    { id: "gpt-5.6-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["high"], endpoints: ["responses"] },
    { id: "grok-4.6", maxContextTokens: 500_000, maxPromptTokens: 300_000, efforts: ["medium"], endpoints: ["responses"] },
  ]

  test("reserve keeps the trigger below tier cliff and prompt ceiling", () => {
    const s = derivePiCompactionSettings(catalog, ["gpt-6-luna", "gpt-5.6-sol"])
    // windows 272K/272K; ceilings min(922000,272000)=272000 and
    // min(400000,272000)=272000 -> trigger floor(272000*0.85)=231200,
    // reserve 272000-231200=40800. Trigger sits below the 272K price
    // cliff AND every prompt ceiling.
    expect(s.reserveTokens).toBe(40_800)
    expect(s.keepRecentTokens).toBe(20_000)
    expect(s.enabled).toBe(true)
    expect(s.modelOverrides["gh-router/gpt-6-luna"].reserveTokens).toBe(40_800)
  })

  test("tight ceiling raises the reserve", () => {
    const tight = [
      { id: "gpt-6-luna", maxContextTokens: 200_000, maxPromptTokens: 150_000, efforts: ["max"], endpoints: ["responses"] },
    ]
    const s = derivePiCompactionSettings(tight, ["gpt-6-luna"])
    // floor(150000*0.85)=127500 -> reserve 200000-127500=72500
    expect(s.reserveTokens).toBe(72_500)
    expect(s.modelOverrides["gh-router/gpt-6-luna"].reserveTokens).toBe(72_500)
  })

  test("unknown catalog falls back to Pi built-in defaults (never disables)", () => {
    const s = derivePiCompactionSettings(undefined, ["gpt-6-luna"])
    expect(s).toEqual({
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 20_000,
      modelOverrides: {},
    })
  })

  test("local family triggers at 85% of the window regardless of catalog", () => {
    // The local endpoint advertises no `max_prompt_tokens`, so the price-cliff
    // derivation has nothing to read. The reserve is flat by construction; the
    // summarization request's own temporary window (see
    // `PI_LOCAL_COMPACTION_CONTEXT_WINDOW`) is what makes an 85% trigger safe.
    for (const profileId of ["local", "local2"] as const) {
      for (const variant of [undefined, [], catalog]) {
        const s = derivePiCompactionSettings(
          variant as Parameters<typeof derivePiCompactionSettings>[0],
          ["opus", "sonnet", "haiku", "advisor", "oracle"],
          profileId,
        )
        expect(s.reserveTokens).toBe(PI_LOCAL_COMPACTION_RESERVE_TOKENS)
        // 85% of the 272K window: 231 200 tokens of conversation before
        // compaction. The reserve is flat, so this trigger — not the window —
        // is the contract.
        expect(PI_LOCAL_CONTEXT_TOKENS - s.reserveTokens).toBe(231_200)
        expect(PI_LOCAL_CONTEXT_TOKENS - s.reserveTokens).toBeGreaterThan(160_000)
        expect(s.modelOverrides["gh-router/opus"].reserveTokens).toBe(
          PI_LOCAL_COMPACTION_RESERVE_TOKENS,
        )
        expect(s.modelOverrides["gh-router/haiku"].reserveTokens).toBe(
          PI_LOCAL_COMPACTION_RESERVE_TOKENS,
        )
      }
    }
  })

  test("copilot profiles never take the local reserve", () => {
    // Mutation guard: dropping the profile argument (or inverting the family
    // check) would flatten the price-cliff derivation to one constant. The
    // local family's reserve is 40 800 (window − 85%), which the price-cliff
    // derivation ALSO produces for a full-ceiling catalog, so this guard uses
    // a tight prompt ceiling whose reserve differs from the flat local one.
    const tight = [
      { id: "gpt-6-luna", maxContextTokens: 200_000, maxPromptTokens: 150_000, efforts: ["max"], endpoints: ["responses"] },
    ]
    // window 200K, prompt 150K -> trigger floor(150000*0.85)=127500 -> reserve 72500.
    const s = derivePiCompactionSettings(tight, ["gpt-6-luna"])
    expect(s.reserveTokens).toBe(72_500)
    const explicit = derivePiCompactionSettings(tight, ["gpt-6-luna"], "balanced")
    expect(explicit.reserveTokens).toBe(72_500)
    expect(explicit.reserveTokens).not.toBe(PI_LOCAL_COMPACTION_RESERVE_TOKENS)
  })
})

describe("pi local compaction headroom", () => {
  /**
   * Reimplements Pi's own arithmetic (`clampMaxTokensToContext` +
   * `adjustMaxTokensForThinking` in the installed bundle) so the assertion is
   * about the WIRE values the endpoint sees, not about a settings shape.
   *
   * Why it matters: the local endpoint caps generation at
   * `thinking.budget_tokens` when thinking is on (`max_tokens=25904,
   * budget=16384` → exactly 16384 output tokens, `stop_reason: max_tokens`),
   * and Pi turns that into "generation hit the token cap". So the budget pi
   * sends IS the summarization ceiling, and it must clear the level's budget
   * with room left for the summary text.
   */
  const CONTEXT_SAFETY_TOKENS = 4096
  const CONTEXT_SAFETY_RATIO = 0.15
  const MIN_OUTPUT_WITH_RATIO_MARGIN = 32768
  const MIN_ANSWER_TOKENS = 1024

  /**
   * The summarization request carries `trigger − keepRecentTokens` input
   * (`prepareCompaction` cuts at `keepRecentTokens` and summarizes everything
   * before it), so the budget has to survive the clamp at THAT size, not at
   * the trigger. This is the assertion the earlier draft got wrong: a 217 600
   * trigger (reserve 54 400) looks roomy but hands the summarizer 43 736 —
   * still short of the 65 536 it asks for — and at the old 40 000 reserve it
   * gets 31 744, today's ceiling.
   */
  const KEEP_RECENT_TOKENS = 20_000

  /** The window the summarization request gets from the emitted extension. */
  const SUMMARY_WINDOW = PI_LOCAL_COMPACTION_CONTEXT_WINDOW
  const SUMMARY_MAX_TOKENS = PI_LOCAL_COMPACTION_MAX_TOKENS

  function clampFor(
    window: number,
    input: number,
    maxTokens: number,
  ): number {
    const margin = Math.max(
      CONTEXT_SAFETY_TOKENS,
      Math.ceil(input * CONTEXT_SAFETY_RATIO),
    )
    let room = window - input - margin
    if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
      room = Math.min(
        MIN_OUTPUT_WITH_RATIO_MARGIN,
        window - input - CONTEXT_SAFETY_TOKENS,
      )
    }
    return Math.min(maxTokens, Math.max(1, room))
  }

  function wireCeilingFor(
    window: number,
    modelMaxTokens: number,
    input: number,
    budget: number,
  ) {
    const base = clampFor(window, input, modelMaxTokens)
    const maxTokens = clampFor(
      window,
      input,
      Math.min(base + budget, modelMaxTokens),
    )
    const sentBudget = Math.min(budget, Math.max(0, maxTokens - MIN_ANSWER_TOKENS))
    // Endpoint behaviour: with thinking on, output is capped at budget_tokens.
    return { maxTokens, sentBudget, endpointCeiling: sentBudget }
  }

  /** The summarization request as the emitted extension shapes it. */
  function summaryWire(input: number, budget: number) {
    return wireCeilingFor(SUMMARY_WINDOW, SUMMARY_MAX_TOKENS, input, budget)
  }

  /** An ordinary turn on the models.json row (272K window, 128K cap). */
  function mainWire(input: number, budget: number) {
    return wireCeilingFor(
      PI_LOCAL_CONTEXT_TOKENS,
      PI_MAX_TOKENS_FALLBACK,
      input,
      budget,
    )
  }

  test("the summarizer receives the whole 128K budget at the 85% trigger", () => {
    const level = PI_LOCAL_THINKING_BUDGETS["high"] as number
    expect(level).toBe(131_072)
    const trigger = PI_LOCAL_CONTEXT_TOKENS - PI_LOCAL_COMPACTION_RESERVE_TOKENS
    expect(trigger).toBe(231_200)
    const summarizer = summaryWire(trigger - KEEP_RECENT_TOKENS, level)
    expect(summarizer.sentBudget).toBe(131_072)
    // A history that overshoots the trigger by 5% still gets the full budget
    // (the bumped window keeps the full 131 072 up to 232 960 input).
    const overshoot = Math.round((trigger - KEEP_RECENT_TOKENS) * 1.05)
    expect(summaryWire(overshoot, level).sentBudget).toBe(131_072)
    // Real summaries in the reference session reached 21 643 output tokens;
    // the old 16384 ceiling truncated them, the new one does not.
    expect(summarizer.sentBudget).toBeGreaterThan(21_643)
  })

  test("the 272K row alone could not deliver it — the bumped summary window is what does", () => {
    const level = PI_LOCAL_THINKING_BUDGETS["high"] as number
    const inputAtTrigger = 231_200 - KEEP_RECENT_TOKENS
    // On the 272K row, the same request is clamped to Pi's 31 744 floor: the
    // old truncating ceiling, no matter what budget the launch configured.
    expect(mainWire(inputAtTrigger, level).sentBudget).toBe(31_744)
    // The extension's per-request clone is what makes the budget land.
    expect(summaryWire(inputAtTrigger, level).sentBudget).toBe(131_072)
    // The clone is per-request only: an ordinary turn at the same size still
    // sees the 272K row and its 32 768 clamp, so the ceiling stays 272K.
    expect(mainWire(inputAtTrigger, level).maxTokens).toBe(32_768)
    expect(summaryWire(inputAtTrigger, level).maxTokens).toBe(132_096)
  })

  test("tightening the trigger would have been the other way to get the budget", () => {
    const level = PI_LOCAL_THINKING_BUDGETS["high"] as number
    // Without the window bump, the 272K row can never send the full 131 072:
    // its 128 000 max_tokens cap trims the delivered budget to 126 976, and
    // only when the input is at or under ~125 217 (a 54% trigger — compacting
    // almost twice as often). The bump is what buys the 85% trigger.
    expect(mainWire(125_217, level).sentBudget).toBe(126_976)
    expect(mainWire(125_218, level).sentBudget).toBeLessThan(126_976)
    expect(mainWire(131_072 - 1, level).sentBudget).toBeLessThan(126_976)
    expect(
      PI_LOCAL_CONTEXT_TOKENS - PI_LOCAL_COMPACTION_RESERVE_TOKENS,
    ).toBe(231_200)
  })

  test("the extension carries the summary seam for the local family only", () => {
    for (const profileId of ["local", "local2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).toContain("pi.registerProvider(\"gh-router\"")
      expect(src).toContain("You are a context summarization assistant.")
      expect(src).toContain(`LOCAL_SUMMARY_WINDOW = ${SUMMARY_WINDOW};`)
      expect(src).toContain(`LOCAL_SUMMARY_MAX_TOKENS = ${SUMMARY_MAX_TOKENS};`)
      expect(src).toContain(`"high":${PI_LOCAL_THINKING_BUDGETS["high"]}`)
      // The async factory is only for the compat import; the registrations
      // above it still run synchronously.
      expect(src).toContain("export default async function (pi) {")
      expect(src).not.toContain("models:")
    }
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      expect(src).not.toContain("pi.registerProvider")
      expect(src).toContain("export default function (pi) {")
    }
  })

  test("a normal turn passes through the seam untouched", () => {
    const plan = {
      marker: PI_LOCAL_SUMMARY_MARKER,
      contextWindow: PI_LOCAL_COMPACTION_CONTEXT_WINDOW,
      maxTokens: PI_LOCAL_COMPACTION_MAX_TOKENS,
      thinkingBudgets: { ...PI_LOCAL_THINKING_BUDGETS },
    }
    const model = { id: "opus", contextWindow: 272_000, maxTokens: 128_000 }
    const options = { reasoning: "high" }
    const main = bumpLocalSummarizationRequest(
      model,
      { messages: [{ role: "system", content: "You are a coding agent." }] },
      options,
      plan,
    )
    expect(main.model).toBe(model)
    expect(main.options).toBe(options)
    const summary = bumpLocalSummarizationRequest(
      model,
      {
        messages: [
          { role: "system", content: "You are a context summarization assistant." },
        ],
      },
      options,
      plan,
    )
    expect(summary.model).toMatchObject({
      id: "opus",
      contextWindow: 400_000,
      maxTokens: 132_096,
    })
    expect(summary.options).toMatchObject({
      reasoning: "high",
      thinkingBudgets: { high: 131_072 },
    })
    // The row itself is never mutated.
    expect(model.contextWindow).toBe(272_000)
    expect(model.maxTokens).toBe(128_000)
  })

  test("settings emit thinking budgets for local only", () => {
    for (const profileId of ["local", "local2"] as const) {
      const settings = buildPiSettingsJson({
        profileId,
        searchEnabled: false,
        browseEnabled: false,
      })
      expect(settings.thinkingBudgets).toEqual({ high: 131_072 })
      expect(settings.compaction.reserveTokens).toBe(PI_LOCAL_COMPACTION_RESERVE_TOKENS)
    }
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const settings = buildPiSettingsJson({
        profileId,
        searchEnabled: false,
        browseEnabled: false,
      })
      // Absent, not `{}`: an empty object would also override nothing, but its
      // presence in the mirror is a lie about what the launch configured.
      expect(settings.thinkingBudgets).toBeUndefined()
      expect("thinkingBudgets" in settings).toBe(false)
    }
  })
})

describe("pi extension source", () => {
  test("is a seam, not a tool surface", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const src = buildPiExtensionSource({ profileId })
      // Model-facing tools come from native MCP (`<mirror>/mcp.json`) so the
      // model gets `tool_search` and the `mcp_servers` roster. A registerTool
      // here would shadow that and pay a definition per request.
      expect(src).not.toContain("pi.registerTool")
      expect(src).not.toContain('from "typebox"')
      expect(src).not.toContain("code_search")
      expect(src).not.toContain("browser_open_tab")
      // What remains is executable: the footer and the compaction observer.
      expect(src).toContain("session_before_compact")
      // No [1m] accounting anywhere.
      expect(src).not.toContain("[1m]")
    }
  })

  test("the only MCP calls left are the cheapest-family prompt brief and rebrief", () => {
    const cheapest = buildPiExtensionSource({ profileId: "cheapest" })
    expect(cheapest).toContain('callMcp("search", "prompt_brief"')
    expect(cheapest).toContain('callMcp("search", "prompt_rebrief"')
    // The brief is workspace-scoped: it reads the repository to ground the
    // note, so the relay passes the workspace in the arguments and on the
    // session header both.
    expect(cheapest).toContain("PI_WORKSPACE")
    expect(cheapest).toContain("GH_ROUTER_WORKSPACE")
    expect(cheapest).toContain("X-GH-Workspace")
    // NUL bytes are stripped before crossing the MCP boundary so strict
    // downstream JSON consumers never see a literal U+0000.
    expect(cheapest).toContain("stripNul")
    const peerless = buildPiExtensionSource({ profileId: "cheapest", peers: false })
    expect(peerless).not.toContain("prompt_brief")
    expect(peerless).not.toContain("prompt_rebrief")
    expect(peerless).not.toContain("callMcp")
    expect(buildPiExtensionSource({ profileId: "balanced" })).not.toContain("callMcp")
  })
})

describe("pi derived -2 profiles", () => {
  // The `-2` aliases are derived, not copied: every surface must equal its
  // base's output under the declared substitutions. Comparing full rendered
  // output (rather than a handful of ids) is what catches a surface that was
  // missed when the alias was added.
  const plain = (text: string): string =>
    text
      .replaceAll("gpt-5.6-sol", "gpt-6.2-sol")
      .replaceAll("grok-4.6", "grok-4.7")
      .replaceAll("Grok 4.6", "Grok 4.7")

  test("cheapest2 resolves like cheapest apart from the contracted Sol slots", () => {
    expect(piLeadModel("cheapest2")).toBe(piLeadModel("cheapest"))
    expect(piLeadThinking("cheapest2")).toBe(piLeadThinking("cheapest"))
    expect(piNativeRoles("cheapest2")).toEqual(piNativeRoles("cheapest"))
    expect(piOracleModel("cheapest2")).toBe("gpt-6.2-sol")
    expect(piOracleModel("cheapest")).toBe("gpt-5.6-sol")
    expect(piAdvisorModel("cheapest2")).toEqual({
      model: "gpt-6.2-sol",
      // The one non-id delta: cheapest declares medium, cheapest2 high.
      thinking: "high",
    })
    expect(piAdvisorModel("cheapest")).toEqual({ model: "gpt-5.6-sol", thinking: "medium" })
    expect([...piProfileModelIds("cheapest2")].sort()).toEqual(
      [...piProfileModelIds("cheapest").filter((id) => id !== "gpt-5.6-sol"), "gpt-6.2-sol"].sort(),
    )
    for (const id of piProfileModelIds("cheapest2")) expect(id).not.toContain("[1m]")
  })

  test("cheapest2 agent files are byte-identical to cheapest's", () => {
    // The two profiles now differ only in the consultant slots and the Sol
    // effort those carry — and consultants are MCP tools, not agent files — so
    // the published roster is the same three files with the same contents.
    const base = buildPiAgentFiles("cheapest")
    const derived = buildPiAgentFiles("cheapest2")
    expect(Object.keys(derived).sort()).toEqual(Object.keys(base).sort())
    for (const key of Object.keys(base)) {
      expect(derived[key]).toBe(plain(base[key]))
    }
  })

  test("cheapest2 prompt/prose surfaces differ only by the contracted identity", () => {
    expect(plain(buildPiAppendSystem("cheapest")).replace("cheapest mode", "cheapest2 mode")).toBe(
      buildPiAppendSystem("cheapest2"),
    )
    expect(
      plain(
        buildPiExtensionSource({ profileId: "cheapest" }),
      ).replace("cheapest mode", "cheapest2 mode"),
    ).toBe(buildPiExtensionSource({ profileId: "cheapest2" }))
    // Skills and prompts carry no Sol identity at all, so they are identical.
    expect(
      buildPiSkills({ profileId: "cheapest2", peers: true, swe: true }),
    ).toEqual(buildPiSkills({ profileId: "cheapest", peers: true, swe: true }))
    expect(buildPiPrompts({ profileId: "cheapest2", swe: true })).toEqual(
      buildPiPrompts({ profileId: "cheapest", swe: true }),
    )
  })

  test("balanced2 moves only the lead/reviewer Sol slots and the Grok Oracle", () => {
    expect(piLeadModel("balanced2")).toBe("gpt-6.2-sol")
    expect(piLeadModel("balanced")).toBe("gpt-5.6-sol")
    expect(piLeadThinking("balanced2")).toBe(piLeadThinking("balanced"))
    expect(piOracleModel("balanced2")).toBe("grok-4.7")
    expect(piOracleModel("balanced")).toBe("grok-4.6")
    expect(piAdvisorModel("balanced2")).toBeUndefined()
    const derivedRoles = piNativeRoles("balanced2")
    const baseRoles = piNativeRoles("balanced")
    expect(derivedRoles.map((r) => ({ ...r, model: undefined }))).toEqual(
      baseRoles.map((r) => ({ ...r, model: undefined })),
    )
    expect(derivedRoles.map((r) => r.model)).toEqual(["gpt-6-luna", "gpt-6-luna", "gpt-6.2-sol"])
    for (const id of piProfileModelIds("balanced2")) expect(id).not.toContain("[1m]")
  })

  test("balanced2 agent files keep every non-oracle line identical", () => {
    // The Oracle is an MCP tool now, so the only agent-file divergence left is
    // the 6.2 reviewer slot. Nothing else in the roster moves.
    const base = buildPiAgentFiles("balanced")
    const derived = buildPiAgentFiles("balanced2")
    expect(Object.keys(derived).sort()).toEqual(Object.keys(base).sort())
    for (const key of Object.keys(base)) {
      if (key === "agents/reviewer.md") continue
      expect(derived[key]).toBe(plain(base[key]))
    }
    expect(derived["agents/oracle.md"]).toBeUndefined()
    expect(derived["agents/reviewer.md"]).toContain("model: gh-router/gpt-6.2-sol")
  })

  test("balanced2 stays advisor-free across every surface", () => {
    expect(
      plain(buildPiAppendSystem("balanced")).replace("balanced mode", "balanced2 mode"),
    ).toBe(buildPiAppendSystem("balanced2"))
    const ext = buildPiExtensionSource({ profileId: "balanced2" })
    expect(ext).not.toContain("advisor")
    for (const content of Object.values(buildPiAgentFiles("balanced2"))) {
      expect(content.toLowerCase()).not.toContain("advisor")
    }
  })

  test("models.json renders the -2 identities as bare rows at the 200K window", () => {
    const catalog = [
      { id: "gpt-6-luna", maxContextTokens: 1_050_000, maxPromptTokens: 922_000, efforts: ["high", "max"], endpoints: ["responses"] },
      { id: "gpt-6.2-sol", maxContextTokens: 500_000, maxPromptTokens: 400_000, efforts: ["medium", "high"], endpoints: ["responses"] },
      { id: "grok-4.7", maxContextTokens: 500_000, maxPromptTokens: 300_000, efforts: ["medium"], endpoints: ["responses"] },
    ] as const
    for (const profileId of ["cheapest2", "balanced2"] as const) {
      const json = buildPiModelsJson({ serverUrl: "http://127.0.0.1:8787", profileId, catalog: [...catalog] })
      const ids = json.providers["gh-router"].models.map((m) => m.id)
      expect(ids).toContain("gpt-6.2-sol")
      if (profileId === "balanced2") expect(ids).toContain("grok-4.7")
      for (const row of json.providers["gh-router"].models) {
        expect(row.id).not.toContain("[1m]")
        // The per-model cheap-tier ceiling (Luna 1.05M, Sol 272K) capped by
        // the catalog total — Long-tier pricing stays unreachable.
        expect(row.contextWindow).toBeLessThanOrEqual(piTierThresholdFor(row.id))
        expect(row.contextWindow).toBeLessThanOrEqual(1_050_000)
      }
      // models.json rows name themselves by the bare catalog id (the display
      // form "GPT-6.2 Sol" lives in the prose surfaces, not the picker row).
      const sol = json.providers["gh-router"].models.find((m) => m.id === "gpt-6.2-sol")
      expect(sol?.name).toBe("gpt-6.2-sol")
    }
  })
})

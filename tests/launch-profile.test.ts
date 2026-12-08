import { afterEach, describe, expect, test } from "bun:test"

import {
  BALANCED_EXPLORE_ALIAS_ID,
  BALANCED_GENERAL_PURPOSE_ALIAS_ID,
  BALANCED_REVIEWER_ALIAS_ID,
  BROWSE_LOW_ALIAS_ID,
  CHEAPEST_EXPLORE_ALIAS_ID,
  CHEAPEST_GENERAL_PURPOSE_ALIAS_ID,
  CHEAPEST_IMPLEMENTER_ALIAS_ID,
  CHEAPEST_REVIEWER_ALIAS_ID,
  CHEAP_EXPLORE_ALIAS_ID,
  CHEAP_GENERAL_PURPOSE_ALIAS_ID,
  CHEAP_IMPLEMENTER_ALIAS_ID,
  CHEAP_PLAN_ALIAS_ID,
  CHEAP_REVIEWER_ALIAS_ID,
  FAST_CRITIC_ALIAS_ID,
  LUNA_DRIVER_ALIAS_ID,
  LUNA_HAIKU_ALIAS_ID,
  LUNA_REAL_MODEL_ID,
  LUNA_SONNET_ALIAS_ID,
  canonicalizeAliasModel,
  formatBalancedPrerequisiteFailure,
  formatCheapestPrerequisiteFailure,
  formatCheap1mPrerequisiteFailure,
  formatCheapPrerequisiteFailure,
  formatFastPrerequisiteFailure,
  isMaxModelAlias,
  isRetiredFastModelAlias,
  profileDescriptor,
  resolveEffortWithAliasDefault,
  resolveLaunchProfile,
  resolveModelAlias,
  validateBalancedProfilePrerequisites,
  validateCheapestProfilePrerequisites,
  validateCheap1mProfilePrerequisites,
  validateCheapProfilePrerequisites,
  validateFastProfilePrerequisites,
} from "../src/lib/launch-profile"
import {
  clearLaunchRegistry,
  registerLaunch,
} from "../src/lib/launch-registry"
import {
  LAUNCH_SECRET_HEADER,
  runMessagesIdentityPreflight,
} from "../src/lib/messages-identity-preflight"
import { state } from "../src/lib/state"
import { server } from "../src/server"
import { CHEAP_PROFILE_DELEGATION_GRAPH } from "../src/lib/cheap-profile-contract"
import {
  CHEAP_PROFILE_NATIVE_EFFORTS,
  CHEAP_PROFILE_MODELS,
  CHEAP_PROFILE_LEAD_EFFORT,
} from "../src/lib/cheap-profile-contract"
import {
  CHEAPEST_PROFILE_DELEGATION_GRAPH,
  CHEAPEST_PROFILE_NATIVE_EFFORTS,
  CHEAPEST_PROFILE_MODELS,
} from "../src/lib/cheapest-profile-contract"
import {
  BALANCED_PROFILE_NATIVE_EFFORTS,
  BALANCED_PROFILE_MODELS,
  BALANCED_PROFILE_DELEGATION_GRAPH,
  BALANCED_PROFILE_LEAD_EFFORT,
} from "../src/lib/balanced-profile-contract"
import {
  BALANCED2_PROFILE_CONTRACT,
  BALANCED2_PROFILE_MODELS,
} from "../src/lib/balanced2-profile-contract"
import {
  CHEAPEST2_PROFILE_CONTRACT,
  CHEAPEST2_PROFILE_MODELS,
} from "../src/lib/cheapest2-profile-contract"
import { FAST_PROFILE_DELEGATION_GRAPH } from "../src/lib/fast-profile-contract"

const model = (id: string, opts: {
  context?: number
  prompt?: number
  efforts?: string[]
  endpoints?: string[]
  toolCalls?: boolean
} = {}) => ({
  id,
  name: id,
  object: "model" as const,
  preview: false,
  vendor: "test",
  version: "1",
  model_picker_enabled: true,
  supported_endpoints: opts.endpoints,
  capabilities: {
    family: id,
    object: "model_capabilities" as const,
    tokenizer: "o200k_base",
    type: "chat",
    limits: {
      max_context_window_tokens: opts.context,
      max_prompt_tokens: opts.prompt,
    },
    supports: {
      tool_calls: opts.toolCalls ?? true,
      reasoning_effort: opts.efforts,
    },
  },
})

const fullCatalog = {
  object: "list" as const,
  data: [
    model("gpt-6-luna", { context: 1_050_000, efforts: ["high", "xhigh", "max"], endpoints: ["/responses"] }),
    model("gpt-5.6-sol", { context: 1_050_000, efforts: ["high", "max"], endpoints: ["/responses"] }),
    model("grok-4.6", { context: 500_000, prompt: 372_000, efforts: ["medium"], endpoints: ["/responses"] }),
    model("gemini-3.8-flash", { context: 1_000_000, efforts: ["medium", "high"], endpoints: ["/chat/completions"] }),
    {
      ...model("claude-sonnet-5", { context: 1_000_000, prompt: 872_000, efforts: ["high", "xhigh", "max"], endpoints: ["/v1/messages"] }),
      capabilities: {
        ...model("claude-sonnet-5").capabilities,
        limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 },
        supports: { tool_calls: true, reasoning_effort: ["high", "xhigh", "max"], adaptive_thinking: true },
      },
    },
    {
      ...model("claude-opus-5.5", { context: 1_000_000, prompt: 872_000, efforts: ["high", "max"], endpoints: ["/v1/messages"] }),
      capabilities: {
        ...model("claude-opus-5.5").capabilities,
        limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 },
        supports: { tool_calls: true, reasoning_effort: ["high", "max"], adaptive_thinking: true },
      },
    },
  ],
}

const savedModels = state.models

afterEach(() => {
  clearLaunchRegistry()
  state.models = savedModels
})

describe("launch profile selection", () => {
  test("only the literal fast alias selects the fast surface", () => {
    expect(resolveLaunchProfile("fast")).toBe("fast")
    expect(resolveLaunchProfile(" FAST ")).toBe("fast")
    expect(resolveLaunchProfile(undefined)).toBe("standard")
    expect(resolveLaunchProfile("")).toBe("standard")
    expect(resolveLaunchProfile("gpt-6-luna")).toBe("standard")
    expect(resolveLaunchProfile("fast-mode")).toBe("standard")
  })

  test("only the literal cheap aliases select the cheap-family surface", () => {
    expect(resolveLaunchProfile("cheap")).toBe("cheap")
    expect(resolveLaunchProfile(" CHEAP ")).toBe("cheap")
    expect(resolveLaunchProfile("cheap1m")).toBe("cheap1m")
    expect(resolveLaunchProfile("cheap1m ")).toBe("cheap1m")
    expect(resolveLaunchProfile("balanced")).toBe("balanced")
    expect(resolveLaunchProfile(" BALANCED ")).toBe("balanced")
    expect([...profileDescriptor("cheap").personaAllowlist!]).toEqual(["oracle"])
    expect([...profileDescriptor("cheap1m").personaAllowlist!]).toEqual(["oracle", "astra"])
    expect([...profileDescriptor("balanced").personaAllowlist!]).toEqual(["oracle"])
    expect([...profileDescriptor("balanced").nativeRoster!].sort()).toEqual(["Explore", "General-Purpose", "reviewer"])
    expect([...profileDescriptor("cheapest").nativeRoster!].sort()).toEqual(["Explore", "General-Purpose", "reviewer"])
  })

  test("the derived -2 aliases select their own pinned surface", () => {
    for (const [arg, id] of [
      ["cheapest2", "cheapest2"],
      [" CHEAPEST2 ", "cheapest2"],
      ["balanced2", "balanced2"],
      [" Balanced2", "balanced2"],
    ] as const) {
      expect(resolveLaunchProfile(arg)).toBe(id)
    }
    // Not prefixes of each other: a near miss stays standard.
    for (const arg of ["cheapest-2", "balanced-2", "cheapest 2", "balanced 2"]) {
      expect(resolveLaunchProfile(arg)).toBe("standard")
    }

    for (const [id, contract, oracle] of [
      ["cheapest2", CHEAPEST2_PROFILE_CONTRACT, "gpt-6.2-sol"],
      ["balanced2", BALANCED2_PROFILE_CONTRACT, "grok-4.7"],
    ] as const) {
      const descriptor = profileDescriptor(id)
      expect(descriptor.id).toBe(id)
      expect(descriptor.hasCoordinator).toBe(false)
      expect([...descriptor.nativeRoster!].sort()).toEqual(
        ["Explore", "General-Purpose", "reviewer"],
      )
      // cheapest2 inherits the cheapest family's Advisor alongside its Oracle;
      // balanced2 keeps the Oracle-only peer set.
      expect([...descriptor.personaAllowlist!]).toEqual(
        id === "cheapest2" ? ["oracle", "advisor"] : ["oracle"],
      )
      // The roster comes from the family contract, not a parallel copy.
      expect([...descriptor.nativeRoster!].sort()).toEqual(
        [...contract.nativeAgentNames].sort(),
      )
      expect(descriptor.allowedGroups).toEqual(
        profileDescriptor(id === "cheapest2" ? "cheapest" : "balanced").allowedGroups,
      )
      // Neither derived alias adds Astra; the Oracle id is the one the
      // contract names.
      expect(descriptor.personaAllowlist!.has("astra")).toBe(false)
      expect(contract.synthesizedPeers).toEqual(["oracle"])
      expect(contract.oracleModel).toBe(oracle)
    }
  })
})

describe("Luna aliases", () => {
  test("canonicalize to Luna while retaining distinct defaults", () => {
    expect(resolveModelAlias(`${LUNA_DRIVER_ALIAS_ID}[1m]`)?.absentEffortDefault).toBe("max")
    expect(resolveModelAlias(`${FAST_CRITIC_ALIAS_ID}[1m]`)).toBeUndefined()
    expect(isRetiredFastModelAlias(`${FAST_CRITIC_ALIAS_ID}[1m]`)).toBe(true)
    expect(canonicalizeAliasModel(`${FAST_CRITIC_ALIAS_ID}[1m]`)).toBe(`${FAST_CRITIC_ALIAS_ID}[1m]`)
    expect(resolveModelAlias(LUNA_SONNET_ALIAS_ID)?.absentEffortDefault).toBe("xhigh")
    expect(resolveModelAlias(LUNA_HAIKU_ALIAS_ID)?.absentEffortDefault).toBe("high")
    expect(canonicalizeAliasModel(`${LUNA_SONNET_ALIAS_ID}[1m]`)).toBe(`${LUNA_REAL_MODEL_ID}[1m]`)
    expect(canonicalizeAliasModel("gpt-5.6-sol")).toBe("gpt-5.6-sol")
  })

  test("pre-swap cheapest reviewer alias is retired (fails loudly, bare and bracketed)", () => {
    for (const wire of ["gh-router-cheapest-reviewer-high", "gh-router-cheapest-reviewer-high[1m]"]) {
      expect(isRetiredFastModelAlias(wire)).toBe(true)
      expect(resolveModelAlias(wire)).toBeUndefined()
    }
    expect(isRetiredFastModelAlias(CHEAPEST_REVIEWER_ALIAS_ID)).toBe(false)
  })

  test("effort precedence is explicit then thinking then alias default", () => {
    expect(resolveEffortWithAliasDefault({ aliasId: LUNA_DRIVER_ALIAS_ID })).toBe("max")
    expect(resolveEffortWithAliasDefault({ aliasId: LUNA_DRIVER_ALIAS_ID, thinkingBucketedEffort: "medium" })).toBe("medium")
    expect(resolveEffortWithAliasDefault({ aliasId: LUNA_DRIVER_ALIAS_ID, thinkingBucketedEffort: "medium", explicitEffort: "low" })).toBe("low")
    expect(resolveEffortWithAliasDefault({ aliasId: "gpt-5.6-sol" })).toBeUndefined()
  })
})

describe("cheap-family subagent aliases", () => {
  const cheapRows = [
    [CHEAP_EXPLORE_ALIAS_ID, CHEAP_PROFILE_MODELS.explore, "high"],
    [CHEAP_PLAN_ALIAS_ID, CHEAP_PROFILE_MODELS.plan, "high"],
    [CHEAP_GENERAL_PURPOSE_ALIAS_ID, CHEAP_PROFILE_MODELS["General-Purpose"], "max"],
    [CHEAP_IMPLEMENTER_ALIAS_ID, CHEAP_PROFILE_MODELS["General-Purpose"], "max"],
    [CHEAP_REVIEWER_ALIAS_ID, CHEAP_PROFILE_MODELS.reviewer, "max"],
  ] as const
  const cheapestRows = [
    [CHEAPEST_EXPLORE_ALIAS_ID, CHEAPEST_PROFILE_MODELS.explore, "high"],
    [CHEAPEST_GENERAL_PURPOSE_ALIAS_ID, CHEAPEST_PROFILE_MODELS["General-Purpose"], "max"],
    [CHEAPEST_IMPLEMENTER_ALIAS_ID, CHEAPEST_PROFILE_MODELS["General-Purpose"], "max"],
    [CHEAPEST_REVIEWER_ALIAS_ID, CHEAPEST_PROFILE_MODELS.reviewer, "max"],
  ] as const
  const balancedRows = [
    [BALANCED_EXPLORE_ALIAS_ID, BALANCED_PROFILE_MODELS.explore, "high"],
    [BALANCED_GENERAL_PURPOSE_ALIAS_ID, BALANCED_PROFILE_MODELS["General-Purpose"], "max"],
    [BALANCED_REVIEWER_ALIAS_ID, BALANCED_PROFILE_MODELS.reviewer, "high"],
  ] as const

  test("resolve and canonicalize (bare and bracketed) to the contract real id", () => {
    for (const [alias, real, effort] of [...cheapRows, ...cheapestRows, ...balancedRows]) {
      expect(resolveModelAlias(alias)?.realModel).toBe(real)
      expect(resolveModelAlias(alias)?.absentEffortDefault).toBe(effort)
      expect(resolveModelAlias(`${alias}[1m]`)?.realModel).toBe(real)
      expect(canonicalizeAliasModel(alias)).toBe(real)
      expect(canonicalizeAliasModel(`${alias}[1m]`)).toBe(`${real}[1m]`)
      expect(isRetiredFastModelAlias(alias)).toBe(false)
    }
  })

  test("alias efforts match the profile native-effort contracts (drift pin)", () => {
    expect(resolveModelAlias(CHEAP_EXPLORE_ALIAS_ID)?.absentEffortDefault).toBe(CHEAP_PROFILE_NATIVE_EFFORTS.Explore)
    expect(resolveModelAlias(CHEAP_PLAN_ALIAS_ID)?.absentEffortDefault).toBe(CHEAP_PROFILE_NATIVE_EFFORTS.Plan)
    expect(resolveModelAlias(CHEAP_GENERAL_PURPOSE_ALIAS_ID)?.absentEffortDefault).toBe(CHEAP_PROFILE_NATIVE_EFFORTS["General-Purpose"])
    expect(resolveModelAlias(CHEAP_REVIEWER_ALIAS_ID)?.absentEffortDefault).toBe(CHEAP_PROFILE_NATIVE_EFFORTS.reviewer)
    expect(resolveModelAlias(CHEAPEST_EXPLORE_ALIAS_ID)?.absentEffortDefault).toBe(CHEAPEST_PROFILE_NATIVE_EFFORTS.Explore)
    expect(resolveModelAlias(CHEAPEST_GENERAL_PURPOSE_ALIAS_ID)?.absentEffortDefault).toBe(CHEAPEST_PROFILE_NATIVE_EFFORTS["General-Purpose"])
    expect(resolveModelAlias(CHEAPEST_REVIEWER_ALIAS_ID)?.absentEffortDefault).toBe(CHEAPEST_PROFILE_NATIVE_EFFORTS.reviewer)
    expect(resolveModelAlias(BALANCED_EXPLORE_ALIAS_ID)?.absentEffortDefault).toBe(BALANCED_PROFILE_NATIVE_EFFORTS.Explore)
    expect(resolveModelAlias(BALANCED_GENERAL_PURPOSE_ALIAS_ID)?.absentEffortDefault).toBe(BALANCED_PROFILE_NATIVE_EFFORTS["General-Purpose"])
    expect(resolveModelAlias(BALANCED_REVIEWER_ALIAS_ID)?.absentEffortDefault).toBe(BALANCED_PROFILE_NATIVE_EFFORTS.reviewer)
  })

  test("alias real ids match the profile native-model contracts (drift pin)", () => {
    expect(resolveModelAlias(CHEAP_EXPLORE_ALIAS_ID)?.realModel).toBe(CHEAP_PROFILE_MODELS.explore)
    expect(resolveModelAlias(CHEAP_PLAN_ALIAS_ID)?.realModel).toBe(CHEAP_PROFILE_MODELS.plan)
    expect(resolveModelAlias(CHEAPEST_EXPLORE_ALIAS_ID)?.realModel).toBe(CHEAPEST_PROFILE_MODELS.explore)
    expect(resolveModelAlias(CHEAPEST_REVIEWER_ALIAS_ID)?.realModel).toBe(CHEAPEST_PROFILE_MODELS.reviewer)
  })

  test("reviewer aliases resolve per profile, base ids elsewhere", () => {
    // `balanced2` moves its reviewer to Sol 6.2, so the same wire alias must
    // canonicalize to a different real id per launch profile. Everything
    // else — including a family alias used on the wrong profile — keeps the
    // base real id, so a profile id can never silently retarget another
    // family's roster.
    expect(resolveModelAlias(BALANCED_REVIEWER_ALIAS_ID, "balanced2")?.realModel)
      .toBe(BALANCED2_PROFILE_MODELS.reviewer)
    expect(canonicalizeAliasModel(BALANCED_REVIEWER_ALIAS_ID, "balanced2"))
      .toBe("gpt-6.2-sol")
    expect(canonicalizeAliasModel(`${BALANCED_REVIEWER_ALIAS_ID}[1m]`, "balanced2"))
      .toBe("gpt-6.2-sol[1m]")
    expect(resolveModelAlias(BALANCED_REVIEWER_ALIAS_ID, "balanced")?.realModel)
      .toBe(BALANCED_PROFILE_MODELS.reviewer)
    expect(resolveModelAlias(BALANCED_REVIEWER_ALIAS_ID, "balanced2")?.absentEffortDefault)
      .toBe(BALANCED_PROFILE_NATIVE_EFFORTS.reviewer)

    // The cheapest family reviews on Luna in both siblings; the alias id and
    // its effort are unchanged, and the override is identity-equal.
    expect(resolveModelAlias(CHEAPEST_REVIEWER_ALIAS_ID, "cheapest2")?.realModel)
      .toBe(CHEAPEST2_PROFILE_MODELS.reviewer)
    expect(resolveModelAlias(CHEAPEST_REVIEWER_ALIAS_ID, "cheapest2")?.realModel)
      .toBe(CHEAPEST_PROFILE_MODELS.reviewer)

    // Cross-family use keeps the base target.
    expect(canonicalizeAliasModel(BALANCED_REVIEWER_ALIAS_ID, "cheapest2"))
      .toBe(BALANCED_PROFILE_MODELS.reviewer)
    expect(canonicalizeAliasModel(CHEAPEST_REVIEWER_ALIAS_ID, "balanced2"))
      .toBe(CHEAPEST_PROFILE_MODELS.reviewer)
    expect(canonicalizeAliasModel(BALANCED_REVIEWER_ALIAS_ID, "standard"))
      .toBe(BALANCED_PROFILE_MODELS.reviewer)
  })

  test("shared browse alias resolves Luna at low effort for every pinned non-max profile", () => {
    expect(resolveModelAlias(BROWSE_LOW_ALIAS_ID)?.realModel).toBe(LUNA_REAL_MODEL_ID)
    expect(resolveModelAlias(BROWSE_LOW_ALIAS_ID)?.absentEffortDefault).toBe("low")
    expect(resolveModelAlias(`${BROWSE_LOW_ALIAS_ID}[1m]`)?.realModel).toBe(LUNA_REAL_MODEL_ID)
    expect(canonicalizeAliasModel(BROWSE_LOW_ALIAS_ID)).toBe(LUNA_REAL_MODEL_ID)
    expect(canonicalizeAliasModel(`${BROWSE_LOW_ALIAS_ID}[1m]`)).toBe(`${LUNA_REAL_MODEL_ID}[1m]`)
    expect(isRetiredFastModelAlias(BROWSE_LOW_ALIAS_ID)).toBe(false)
    expect(isMaxModelAlias(BROWSE_LOW_ALIAS_ID)).toBe(false)
  })
  test("pinned lead-effort contracts agree with the de-facto wire behavior", () => {
    // Cheap's de-facto lead effort is `high` (preprocessor mapping + client
    // default + docs table all agree); the contract constant records exactly
    // that after reconciling the stale `medium`. Balanced's `medium` is the
    // contract the launcher seeds as session effort. Cheapest has no lead
    // constant — its max comes from the preprocessor's bare-Luna mapping plus
    // the seeded session effort — so this pins the two that exist.
    expect(CHEAP_PROFILE_LEAD_EFFORT).toBe("high")
    expect(BALANCED_PROFILE_LEAD_EFFORT).toBe("medium")
  })
})

describe("fast startup prerequisites", () => {
  test("accepts both live bare and prefixed chat endpoint spellings", () => {
    expect(validateFastProfilePrerequisites(fullCatalog as never)).toEqual({ ok: true, missing: [] })
    const prefixed = {
      ...fullCatalog,
      data: fullCatalog.data.map((entry) =>
        entry.id === "gemini-3.8-flash"
          ? { ...entry, supported_endpoints: ["/v1/chat/completions"] }
          : entry,
      ),
    }
    expect(validateFastProfilePrerequisites(prefixed as never)).toEqual({ ok: true, missing: [] })
  })

  test("reports every missing or invalid prerequisite and rollback command", () => {
    const result = validateFastProfilePrerequisites({ object: "list", data: [] } as never)
    expect(result.ok).toBe(false)
    expect(result.missing).toHaveLength(5)
    const message = formatFastPrerequisiteFailure(result.missing)
    expect(message).toContain("gpt-6-luna")
    expect(message).toContain("claude-sonnet-5")
    expect(message).toContain("gemini-3.8-flash")
    expect(message).toContain("github-router claude")
  })
})

function cheapCatalog(): typeof fullCatalog {
  return {
    object: "list" as const,
    data: [
      // Lead: 1M window, chat endpoint, high effort (same gemini as fast).
      model("gemini-3.8-flash", { context: 1_000_000, efforts: ["medium", "high"], endpoints: ["/chat/completions"] }),
      // Subagents run at the 200K default window, not the fast 1M per-role
      // windows — the whole cheap cost lever.
      model("gpt-6-luna", { context: 500_000, prompt: 372_000, efforts: ["high", "max"], endpoints: ["/responses"] }),
      model("gpt-5.6-sol", { context: 500_000, efforts: ["high"], endpoints: ["/responses"] }),
      // Reviewer shares the Luna entry above (Luna/max at the 200K default
      // window), so no separate reviewer row is needed here.
      model("grok-4.6", { context: 500_000, prompt: 372_000, efforts: ["low", "medium"], endpoints: ["/responses"] }),
    ],
  }
}

describe("cheap-family startup prerequisites", () => {
  test("accepts the bare-slug 200K subagent catalog for both cheap siblings", () => {
    expect(validateCheapProfilePrerequisites(cheapCatalog() as never)).toEqual({ ok: true, missing: [] })
    expect(validateCheap1mProfilePrerequisites(cheapCatalog() as never)).toEqual({ ok: true, missing: [] })
  })

  test("cheap1m requires the leader to keep a 1M window even though subagents run at 200K", () => {
    const below = cheapCatalog()
    below.data = below.data.map((entry) =>
      entry.id === "gemini-3.8-flash"
        ? { ...entry, capabilities: { ...entry.capabilities, limits: { ...entry.capabilities.limits, max_context_window_tokens: 400_000 } } }
        : entry,
    ) as typeof fullCatalog["data"]
    const cheap1mResult = validateCheap1mProfilePrerequisites(below as never)
    expect(cheap1mResult.ok).toBe(false)
    expect(cheap1mResult.missing).toEqual([
      "gemini-3.8-flash: advertised context window is below 1M (leader window)",
    ])
    // The same 400K leader is FINE for `-m cheap`, whose only lead gate is
    // the 200K default floor the bare slug actually runs at.
    expect(validateCheapProfilePrerequisites(below as never)).toEqual({ ok: true, missing: [] })
  })

  test("cheap requires the leader to clear the 200K default lead floor", () => {
    const below = cheapCatalog()
    below.data = below.data.map((entry) =>
      entry.id === "gemini-3.8-flash"
        ? { ...entry, capabilities: { ...entry.capabilities, limits: { ...entry.capabilities.limits, max_context_window_tokens: 100_000 } } }
        : entry,
    ) as typeof fullCatalog["data"]
    const cheapResult = validateCheapProfilePrerequisites(below as never)
    expect(cheapResult.ok).toBe(false)
    expect(cheapResult.missing).toEqual([
      "gemini-3.8-flash: advertised context window is below the 200K lead floor",
    ])
    // The same 100K leader also fails cheap1m, but on its own 1M gate.
    const cheap1mResult = validateCheap1mProfilePrerequisites(below as never)
    expect(cheap1mResult.ok).toBe(false)
    expect(cheap1mResult.missing).toEqual([
      "gemini-3.8-flash: advertised context window is below 1M (leader window)",
    ])
  })

  test("rejects a subagent whose context window falls below the 200K floor", () => {
    const below = cheapCatalog()
    below.data = below.data.map((entry) =>
      entry.id === "gpt-5.6-sol"
        ? { ...entry, capabilities: { ...entry.capabilities, limits: { ...entry.capabilities.limits, max_context_window_tokens: 150_000 } } }
        : entry,
    ) as typeof fullCatalog["data"]
    const cheapResult = validateCheapProfilePrerequisites(below as never)
    expect(cheapResult.ok).toBe(false)
    expect(cheapResult.missing).toEqual([
      "gpt-5.6-sol: advertised context window is below the 200K subagent floor",
    ])
    const cheap1mResult = validateCheap1mProfilePrerequisites(below as never)
    expect(cheap1mResult.ok).toBe(false)
    expect(cheap1mResult.missing).toEqual([
      "gpt-5.6-sol: advertised context window is below the 200K subagent floor",
    ])
  })

  test("cheap and cheap1m reject every role-specific capability failure with the exact same message", () => {
    // Both siblings share the identical roster checks in
    // `collectCheapPrerequisiteMissing`; only the LEAD's context gate differs.
    // Drive every non-lead-gate check to failure and assert both validators
    // produce byte-identical `missing` lists — so a capability regression in
    // Copilot's catalog can never be masked by the cheap1m/cheap split.
    type CheapEntry = ReturnType<typeof cheapCatalog>["data"][number]
    const cases: ReadonlyArray<{
      id: string
      mutate: (entry: CheapEntry) => CheapEntry
      expected: string | ReadonlyArray<string>
    }> = [
      {
        id: "gemini-3.8-flash",
        mutate: (entry) => ({ ...entry, capabilities: { ...entry.capabilities, supports: { ...entry.capabilities.supports, tool_calls: false } } }),
        expected: `gemini-3.8-flash: does not advertise tool_calls`,
      },
      {
        id: "gemini-3.8-flash",
        mutate: (entry) => ({ ...entry, capabilities: { ...entry.capabilities, supports: { ...entry.capabilities.supports, reasoning_effort: ["medium"] } } }),
        expected: `gemini-3.8-flash: does not advertise a "high" reasoning effort`,
      },
      {
        id: "gemini-3.8-flash",
        mutate: (entry) => ({ ...entry, supported_endpoints: ["/responses"] }),
        expected: `gemini-3.8-flash: does not advertise a supported chat-completions endpoint`,
      },
      {
        id: "gpt-6-luna",
        mutate: (entry) => ({ ...entry, capabilities: { ...entry.capabilities, supports: { ...entry.capabilities.supports, reasoning_effort: ["max"] } } }),
        expected: `gpt-6-luna: does not advertise both "high" and "max" reasoning effort`,
      },
      {
        id: "gpt-5.6-sol",
        mutate: (entry) => ({ ...entry, supported_endpoints: ["/v1/messages"] }),
        expected: `gpt-5.6-sol: does not advertise a supported Responses endpoint`,
      },
      // Reviewer shares Luna's catalog entry with Explore, so a Luna
      // regression double-reports: once for Explore, once for the reviewer.
      {
        id: "gpt-6-luna",
        mutate: (entry) => ({ ...entry, capabilities: { ...entry.capabilities, supports: { ...entry.capabilities.supports, reasoning_effort: ["high"] } } }),
        expected: [
          `gpt-6-luna: does not advertise both "high" and "max" reasoning effort`,
          `gpt-6-luna: does not advertise a "max" reasoning effort`,
        ],
      },
      {
        id: "gpt-6-luna",
        mutate: (entry) => ({ ...entry, supported_endpoints: ["/v1/messages"] }),
        expected: [
          "gpt-6-luna: does not advertise a supported Responses endpoint",
          "gpt-6-luna: does not advertise a supported Responses endpoint",
        ],
      },
    ]
    for (const { id, mutate, expected } of cases) {
      const catalog = cheapCatalog()
      catalog.data = catalog.data.map((entry) =>
        entry.id === id ? mutate(structuredClone(entry)) : entry,
      ) as typeof fullCatalog["data"]
      const want = typeof expected === "string" ? [expected] : [...expected]
      expect(validateCheapProfilePrerequisites(catalog as never).missing).toEqual(want)
      expect(validateCheap1mProfilePrerequisites(catalog as never).missing).toEqual(want)
    }
  })

  test("reports every missing role and each sibling's rollback command", () => {
    const result = validateCheapProfilePrerequisites({ object: "list", data: [] } as never)
    expect(result.ok).toBe(false)
    expect(result.missing).toHaveLength(5)
    const cheapMessage = formatCheapPrerequisiteFailure(result.missing)
    expect(cheapMessage).toContain("gemini-3.8-flash")
    expect(cheapMessage).toContain("gpt-6-luna")
    expect(cheapMessage).toContain("gpt-5.6-sol")
    // Reviewer shares Luna's entry, so Luna is reported twice on an empty catalog.
    expect(result.missing.filter((m) => m.startsWith("gpt-6-luna:"))).toHaveLength(2)
    expect(cheapMessage).toContain("grok-4.6")
    expect(cheapMessage).toContain("github-router claude -m cheap")

    const cheap1mResult = validateCheap1mProfilePrerequisites({ object: "list", data: [] } as never)
    expect(cheap1mResult.ok).toBe(false)
    expect(cheap1mResult.missing).toHaveLength(5)
    const cheap1mMessage = formatCheap1mPrerequisiteFailure(cheap1mResult.missing)
    expect(cheap1mMessage).toContain("github-router claude -m cheap1m")
  })

  test("each pinned profile owns its delegation graph with the expected shape", () => {
    // Every pinned profile owns its own graph literal (a shared alias would
    // silently retune every roster at once); fast and cheap share the same
    // shape, while cheapest and balanced have no Plan role (the lead owns
    // planning) and balanced additionally lets its reviewer invoke Explore
    // for targeted discovery.
    expect(CHEAP_PROFILE_DELEGATION_GRAPH).not.toBe(FAST_PROFILE_DELEGATION_GRAPH)
    expect(CHEAPEST_PROFILE_DELEGATION_GRAPH).not.toBe(FAST_PROFILE_DELEGATION_GRAPH)
    expect(BALANCED_PROFILE_DELEGATION_GRAPH).not.toBe(FAST_PROFILE_DELEGATION_GRAPH)
    for (const graph of [FAST_PROFILE_DELEGATION_GRAPH, CHEAP_PROFILE_DELEGATION_GRAPH]) {
      expect(Object.keys(graph).sort()).toEqual(
        ["Explore", "General-Purpose", "Plan", "reviewer"],
      )
    }
    for (const graph of [CHEAPEST_PROFILE_DELEGATION_GRAPH, BALANCED_PROFILE_DELEGATION_GRAPH]) {
      expect(Object.keys(graph).sort()).toEqual(
        ["Explore", "General-Purpose", "reviewer"],
      )
    }
    expect(CHEAP_PROFILE_DELEGATION_GRAPH).toEqual(FAST_PROFILE_DELEGATION_GRAPH)
    expect(CHEAPEST_PROFILE_DELEGATION_GRAPH).toEqual({
      Explore: [],
      "General-Purpose": ["reviewer"],
      reviewer: [],
    })
    expect(BALANCED_PROFILE_DELEGATION_GRAPH).toEqual({
      Explore: [],
      "General-Purpose": ["reviewer"],
      reviewer: ["Explore"],
    })
  })

  test("rejects the oracle when context metadata is unusable", () => {    const noPrompt = cheapCatalog()
    noPrompt.data = noPrompt.data.map((entry) =>
      entry.id === "grok-4.6"
        ? { ...entry, capabilities: { ...entry.capabilities, limits: { max_context_window_tokens: 500_000 } } }
        : entry,
    ) as typeof fullCatalog["data"]
    expect(validateCheapProfilePrerequisites(noPrompt as never).missing).toEqual([
      "grok-4.6: no usable max_prompt_tokens metadata",
    ])
    expect(validateCheap1mProfilePrerequisites(noPrompt as never).missing).toEqual([
      "grok-4.6: no usable max_prompt_tokens metadata",
    ])
  })
})

function balancedCatalog() {
  return {
    object: "list" as const,
    data: [
      model("gpt-5.6-sol", { context: 500_000, prompt: 372_000, efforts: ["medium", "high"], endpoints: ["/responses"] }),
      model("gpt-6-luna", { context: 500_000, prompt: 372_000, efforts: ["high", "max"], endpoints: ["/responses"] }),
      model("grok-4.6", { context: 500_000, prompt: 372_000, efforts: ["low", "medium"], endpoints: ["/responses"] }),
    ],
  }
}

describe("balanced startup prerequisites", () => {
  test("accepts the Sol-led 200K catalog", () => {
    expect(validateBalancedProfilePrerequisites(balancedCatalog() as never)).toEqual({ ok: true, missing: [] })
  })

  test("requires the contracted medium effort on the Sol lead", () => {
    // The launcher seeds the session effort to medium, so the gate must
    // require it: a catalog advertising only `high` would pass launch and
    // then clamp or reject every lead turn.
    const catalog = balancedCatalog()
    catalog.data = catalog.data.map((entry) =>
      entry.id === "gpt-5.6-sol"
        ? {
            ...entry,
            capabilities: {
              ...entry.capabilities,
              supports: { ...entry.capabilities.supports, reasoning_effort: ["high"] },
            },
          }
        : entry,
    ) as typeof catalog.data
    const result = validateBalancedProfilePrerequisites(catalog as never)
    expect(result.ok).toBe(false)
    expect(result.missing).toContain(
      'gpt-5.6-sol: does not advertise a "medium" reasoning effort (the contracted lead effort)',
    )
  })

  test("reports every missing role and the rollback command", () => {
    const result = validateBalancedProfilePrerequisites({ object: "list", data: [] } as never)
    expect(result.ok).toBe(false)
    expect(result.missing).toHaveLength(5)
    const message = formatBalancedPrerequisiteFailure(result.missing)
    expect(message).toContain("gpt-5.6-sol")
    expect(message).toContain("gpt-6-luna")
    expect(message).toContain("grok-4.6")
    expect(message).toContain("github-router claude -m balanced")
  })
})

describe("derived -2 startup prerequisites", () => {
  /**
   * The cheapest roster is Luna everywhere except the Sol-tier Oracle, so the
   * catalog is the same shape for both siblings — only the Sol id moves.
   */
  const cheapest2Catalog = (
    sol: string = CHEAPEST2_PROFILE_CONTRACT.oracleModel,
  ) => ({
    object: "list" as const,
    data: [
      model("gpt-6-luna", {
        context: 1_050_000,
        prompt: 872_000,
        efforts: ["high", "xhigh", "max"],
        endpoints: ["/responses"],
      }),
      model(sol, {
        context: 500_000,
        prompt: 372_000,
        efforts: ["high", "xhigh"],
        endpoints: ["/responses"],
      }),
    ],
  })

  const balanced2Catalog = (
    sol = BALANCED2_PROFILE_CONTRACT.models.lead,
    oracle = BALANCED2_PROFILE_CONTRACT.oracleModel,
  ) => ({
    object: "list" as const,
    data: [
      model(sol, { context: 500_000, prompt: 372_000, efforts: ["medium", "high"], endpoints: ["/responses"] }),
      model("gpt-6-luna", { context: 500_000, prompt: 372_000, efforts: ["high", "max"], endpoints: ["/responses"] }),
      model(oracle, { context: 500_000, prompt: 372_000, efforts: ["low", "medium"], endpoints: ["/responses"] }),
    ],
  })

  test("cheapest2 validates the 6.2 Sol Oracle and rejects the 5.6-only catalog", () => {
    expect(validateCheapestProfilePrerequisites(cheapest2Catalog() as never, {}, "cheapest2"))
      .toEqual({ ok: true, missing: [] })
    // The BASE profile is untouched: the same catalog still validates it.
    expect(
      validateCheapestProfilePrerequisites(
        cheapest2Catalog(CHEAPEST_PROFILE_MODELS.oracle) as never,
      ),
    ).toEqual({ ok: true, missing: [] })

    // A 5.6-only catalog fails cheapest2 and names the missing id, never a
    // generic "check your model".
    const fiveOnly = validateCheapestProfilePrerequisites(
      cheapest2Catalog("gpt-5.6-sol") as never,
      {},
      "cheapest2",
    )
    expect(fiveOnly.ok).toBe(false)
    expect(fiveOnly.missing).toEqual([
      "gpt-6.2-sol: absent from the live catalog",
    ])
    const message = formatCheapestPrerequisiteFailure(fiveOnly.missing, "cheapest2")
    expect(message).toContain("github-router claude -m cheapest2")
    expect(message).toContain("gpt-6.2-sol")
    expect(message).not.toContain("-m cheapest requires")
  })

  test("balanced2 validates the 6.1 lead plus the Grok 4.7 Oracle", () => {
    expect(validateBalancedProfilePrerequisites(balanced2Catalog() as never, {}, "balanced2"))
      .toEqual({ ok: true, missing: [] })
    // The base profile still expects its own identities on the base catalog.
    expect(validateBalancedProfilePrerequisites(balancedCatalog() as never))
      .toEqual({ ok: true, missing: [] })

    const baseOnly = validateBalancedProfilePrerequisites(
      balancedCatalog() as never,
      {},
      "balanced2",
    )
    expect(baseOnly.ok).toBe(false)
    expect(baseOnly.missing).toEqual([
      "gpt-6.2-sol: absent from the live catalog",
      "gpt-6.2-sol: absent from the live catalog",
      "grok-4.7: absent from the live catalog",
    ])
    const message = formatBalancedPrerequisiteFailure(baseOnly.missing, "balanced2")
    expect(message).toContain("github-router claude -m balanced2")
    expect(message).toContain("grok-4.7")
  })

  test("the Grok 4.7 Oracle must satisfy the same brief metadata gate", () => {
    const noPrompt = balanced2Catalog()
    noPrompt.data = noPrompt.data.map((entry) =>
      entry.id === "grok-4.7"
        ? {
            ...entry,
            capabilities: {
              ...entry.capabilities,
              limits: { max_context_window_tokens: 500_000 },
            },
          }
        : entry,
    ) as typeof noPrompt.data
    expect(
      validateBalancedProfilePrerequisites(noPrompt as never, {}, "balanced2").missing,
    ).toEqual(["grok-4.7: no usable max_prompt_tokens metadata"])
  })

  test("the inherited astra slot is unchanged and stays non-callable", () => {
    // Declarative only on the balanced family: no balanced launch exposes an
    // `astra` tool, so the `-2` sibling inherits the declaration verbatim
    // rather than re-pointing it at a model nothing calls.
    expect(BALANCED_PROFILE_MODELS.astra).toBe("gpt-6-astra")
    expect(BALANCED2_PROFILE_MODELS.astra).toBe("gpt-6-astra")
    expect(BALANCED2_PROFILE_MODELS.astra).toBe(BALANCED_PROFILE_MODELS.astra)
    expect([...profileDescriptor("balanced2").personaAllowlist!]).not.toContain("astra")
  })
})

describe("messages launch identity", () => {
  test("missing header remains unbound BYO traffic", () => {
    const c = { req: { header: () => undefined } }
    expect(runMessagesIdentityPreflight(c as never)).toEqual({ ok: true })
  })

  test("matching header binds its registry entry; a mismatch fails", () => {
    const launch = registerLaunch({ profileId: "fast", nonce: "n".repeat(64), secret: "s".repeat(64) })
    const matching = { req: { header: (name: string) => name === LAUNCH_SECRET_HEADER ? launch.secret : undefined } }
    const mismatch = { req: { header: (name: string) => name === LAUNCH_SECRET_HEADER ? "x".repeat(64) : undefined } }
    expect(runMessagesIdentityPreflight(matching as never)).toEqual({ ok: true, launch })
    expect(runMessagesIdentityPreflight(mismatch as never)).toEqual(expect.objectContaining({ ok: false }))
  })

  test("an invalid bound secret returns 403, never 401", async () => {
    state.models = fullCatalog as never
    const response = await server.request("/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LAUNCH_SECRET_HEADER]: "x".repeat(64),
      },
      body: JSON.stringify({ model: "gpt-6-luna", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(response.status).toBe(403)
    expect(response.status).not.toBe(401)
    expect(await response.json()).toEqual(expect.objectContaining({ type: "error" }))
  })
})

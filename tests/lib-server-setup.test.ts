import { test, expect, describe } from "bun:test"
import type { ServerHandler } from "srvx"

import { PATHS } from "../src/lib/paths"
import { PI_DEFAULT_REGISTRY } from "../src/lib/pi-version-check"
import {
  FAST_LEAD_MODEL,
  BUDGET_SMALL_FAST_SLUG,
  isBudgetClaudeLead,
  resolveLeadSlugArg,
} from "../src/lib/port"
import { state } from "../src/lib/state"
import {
  MAX_REQUEST_BODY_BYTES,
  buildServeOptions,
  parseSharedArgs,
  getClaudeCodeEnvVars,
  getCodexEnvVars,
  getPiLaunchEnvVars,
  withBodyLimit,
} from "../src/lib/server-setup"
import { piSessionsDir } from "../src/lib/pi-paths"

describe("parseSharedArgs", () => {
  test("valid port parsed correctly", () => {
    const result = parseSharedArgs({ port: "8080" })
    expect(result.port).toBe(8080)
  })

  test("port 0 rejected", () => {
    expect(() => parseSharedArgs({ port: "0" })).toThrow(
      "Invalid port. Must be between 1 and 65535.",
    )
  })

  test("port -1 rejected", () => {
    expect(() => parseSharedArgs({ port: "-1" })).toThrow(
      "Invalid port. Must be between 1 and 65535.",
    )
  })

  test("port 65535 accepted (max valid)", () => {
    const result = parseSharedArgs({ port: "65535" })
    expect(result.port).toBe(65535)
  })

  test("port 65536 rejected", () => {
    expect(() => parseSharedArgs({ port: "65536" })).toThrow(
      "Invalid port. Must be between 1 and 65535.",
    )
  })

  test("non-numeric port 'abc' rejected", () => {
    expect(() => parseSharedArgs({ port: "abc" })).toThrow(
      "Invalid port. Must be between 1 and 65535.",
    )
  })

  test("invalid account type 'bogus' rejected", () => {
    expect(() => parseSharedArgs({ "account-type": "bogus" })).toThrow(
      "Invalid account type. Must be individual, business, or enterprise.",
    )
  })

  test("negative rate limit '-1' rejected", () => {
    expect(() => parseSharedArgs({ "rate-limit": "-1" })).toThrow(
      "Invalid rate limit. Must be a positive integer.",
    )
  })

  test("GH_TOKEN env var used as fallback", () => {
    const origToken = process.env.GH_TOKEN
    try {
      process.env.GH_TOKEN = "env-token-123"
      const result = parseSharedArgs({})
      expect(result.githubToken).toBe("env-token-123")
    } finally {
      if (origToken === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = origToken
    }
  })

  test("explicit --github-token takes precedence over GH_TOKEN", () => {
    const origToken = process.env.GH_TOKEN
    try {
      process.env.GH_TOKEN = "env-token"
      const result = parseSharedArgs({ "github-token": "explicit-token" })
      expect(result.githubToken).toBe("explicit-token")
    } finally {
      if (origToken === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = origToken
    }
  })

  test("cloudagent stays tri-state so discovery can still decide", () => {
    // An absent flag must not read as "no": `undefined` is what lets an Azure
    // DevOps remote enable the whole group.
    expect(parseSharedArgs({}).cloudAgentEnabled).toBeUndefined()
    expect(parseSharedArgs({ cloudagent: true }).cloudAgentEnabled).toBe(true)
    expect(parseSharedArgs({ cloudagent: false }).cloudAgentEnabled).toBe(false)
  })
})

describe("getClaudeCodeEnvVars", () => {
  /**
   * Minimal live-catalog stand-in carrying the two limits that matter. Numbers
   * are the real advertised values at time of writing: the total window is what
   * unlocks `[1m]`, the prompt ceiling is what Copilot actually enforces, and
   * the gap between them is the whole defect this guards.
   */
  function catalogModel(
    id: string,
    totalTokens: number,
    promptTokens: number,
    outputTokens = 128_000,
  ) {
    return {
      id,
      object: "model",
      vendor: id.startsWith("claude") ? "anthropic" : "openai",
      capabilities: {
        family: id,
        object: "model_capabilities",
        tokenizer: "o200k_base",
        type: "chat",
        supports: { tool_calls: true },
        limits: {
          max_context_window_tokens: totalTokens,
          max_prompt_tokens: promptTokens,
          max_output_tokens: outputTokens,
        },
      },
      supported_endpoints: ["/responses", "/v1/messages"],
    }
  }

  function withCatalog<T>(
    entries: ReadonlyArray<ReturnType<typeof catalogModel>>,
    fn: () => T,
  ): T {
    const saved = state.models
    state.models = {
      object: "list",
      data: entries as unknown as NonNullable<typeof state.models>["data"],
    }
    try {
      return fn()
    } finally {
      state.models = saved
    }
  }

  function withoutCompactionEnv<T>(fn: () => T): T {
    // The test process itself may have been launched by `github-router claude`
    // and therefore inherit tier/custom model envs. Clear them so every fixture
    // is determined only by this call's model/profile/catalog, not by whichever
    // model the developer happened to start this test session with.
    const keys = [
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      "CLAUDE_CODE_DISABLE_1M_CONTEXT",
      "CLAUDE_CODE_EFFORT_LEVEL",
      "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_CUSTOM_MODEL_OPTION",
    ]
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    for (const key of keys) delete process.env[key]
    try {
      return fn()
    } finally {
      for (const key of keys) {
        if (prior[key] === undefined) delete process.env[key]
        else process.env[key] = prior[key]
      }
    }
  }

  /**
   * The regression that shipped and had to be caught: the env path is NOT the
   * suffix-aware `/config` parser. It is `parseInt`-based, so a value like
   * "1m" resolves to 1 and is then floored to the client's 100,000 minimum —
   * which would auto-compact a 1M-context session roughly every 52K tokens.
   * Anything but a plain decimal integer is a bug.
   */
  test("auto-compact window is a plain decimal integer (parseInt round-trips)", () => {
    const value = withCatalog(
      [
        catalogModel("gpt-6-luna", 1_050_000, 922_000),
        catalogModel("claude-opus-5.5", 1_000_000, 936_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "gh-router-luna-driver-max",
              "fast",
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )

    expect(value).toBeDefined()
    expect(value).toMatch(/^\d+$/)
    expect(String(Number.parseInt(value as string, 10))).toBe(value)
    expect(Number.parseInt(value as string, 10)).toBeGreaterThan(100_000)
  })

  /**
   * The window must respect the tightest COMPLETE derived window reachable in
   * the launch, not just the lead's. Current live Opus 5 is 936K prompt, so
   * Luna/Sol's 922K ceiling binds a normal fast launch at 816700.
   */
  test("derives the window from the tightest reachable prompt ceiling", () => {
    const lunaOnly = withCatalog(
      [catalogModel("gpt-6-luna", 1_050_000, 922_000)],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "gh-router-luna-driver-max",
              "fast",
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    // floor(922_000 * 0.85) + 20_000 + 13_000
    expect(lunaOnly).toBe("816700")

    const withOpusRow = withCatalog(
      [
        catalogModel("gpt-6-luna", 1_050_000, 922_000),
        catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "gh-router-luna-driver-max",
              "fast",
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    expect(withOpusRow).toBe("816700")
  })

  /**
   * Regression for the old aggregation. It selected the smallest PROMPT and
   * then used that row's output reserve, but output participates in the full
   * expression. Crossed inputs make the lower complete result belong to the
   * row with the larger prompt, so the old implementation returns 803000 and
   * this test fails.
   */
  test("minimizes the complete per-candidate derived window", () => {
    const value = withCatalog(
      [
        // 900K prompt + 20K client-capped output -> 798000
        catalogModel("gpt-6-luna", 1_050_000, 900_000, 128_000),
        // 905K prompt + 1K output -> 783250 (the true minimum)
        catalogModel("claude-opus-5.5", 1_000_000, 905_000, 1_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "gh-router-luna-driver-max",
              "fast",
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    expect(value).toBe("783250")
  })

  /**
   * The standard profile is covered too: this is not a fast-only defect. The
   * current live Opus 5 lead advertises 1M total against a 936K prompt ceiling.
   */
  test("applies to the standard Opus 5 lead, not just the fast profile", () => {
    const value = withCatalog(
      [catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000)],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars("http://127.0.0.1:8787", "claude-opus-5.5[1m]")
              .CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    expect(value).toBe("828600")
  })

  test("includes settings-injected 1M picker models after a standard launch", () => {
    const value = withCatalog(
      [
        // Standard Opus alone would derive 828600.
        catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
        // The settings-injected Luna row is selectable through `/model` and
        // binds lower even though it has no dedicated ANTHROPIC_DEFAULT_* env.
        catalogModel("gpt-6-luna", 1_050_000, 922_000, 128_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars("http://127.0.0.1:8787", "claude-opus-5.5[1m]")
              .CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    expect(value).toBe("816700")
  })

  test("uses preserved user modelPicker rows in the launch-global bound", () => {
    const value = withCatalog(
      [
        catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
        catalogModel("custom-low-ceiling", 1_000_000, 600_000, 64_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "claude-opus-5.5[1m]",
              "standard",
              ["custom-low-ceiling[1m]"],
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    expect(value).toBe("543000")
  })

  /**
   * A bare (undecorated) model already budgets at the client's conservative
   * 200K default, below every prompt ceiling in the lineup, so it must not
   * drag the window down. Grok 4.6 is the live instance of this.
   */
  test("undecorated models do not constrain the window", () => {
    const value = withCatalog(
      [
        catalogModel("gpt-6-luna", 1_050_000, 922_000),
        catalogModel("grok-4.6", 500_000, 372_000),
      ],
      () =>
        withoutCompactionEnv(
          () =>
            getClaudeCodeEnvVars(
              "http://127.0.0.1:8787",
              "gh-router-luna-driver-max",
              "fast",
            ).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        ),
    )
    // Grok's 372K ceiling would have produced 349_200 had it been counted.
    expect(value).toBe("816700")
  })

  test("cheap1m still derives the bound from the Luna 1M picker row; cheap does not", () => {
    // Cheap1m keeps the historical surface: the Luna row is the decorated
    // picker row, and the bound covers a later `/model` switch to it. Cheap
    // is strict-200K now (CLAUDE_CODE_DISABLE_1M_CONTEXT=1, no decorated
    // rows), so with no `[1m]`-decorated id reachable the bound is omitted
    // and the client holds its 200K default. The fixture carries the full
    // live lineup — including the Claude tier slugs, whose OPUS row decorates
    // on cheap1m but must stay bare on cheap — so the assertions exercise the
    // production seeding path, not a trivially-bare fixture.
    const catalog = [
      catalogModel("gpt-5.6-sol", 1_050_000, 922_000),
      catalogModel("gpt-6-luna", 1_050_000, 922_000),
      catalogModel("gemini-3.8-flash", 1_000_000, 983_040, 65_536),
      catalogModel("grok-4.6", 500_000, 372_000),
      catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
      catalogModel("claude-sonnet-5", 1_000_000, 936_000, 64_000),
    ]
    const cheap1m = withCatalog(catalog, () =>
      withoutCompactionEnv(() =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", undefined, "cheap1m")
          .CLAUDE_CODE_AUTO_COMPACT_WINDOW,
      ),
    )
    expect(cheap1m).toBe("816700")
    const cheap = withCatalog(catalog, () =>
      withoutCompactionEnv(() =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", undefined, "cheap"),
      ),
    )
    expect(cheap).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
    expect(cheap.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1")
    expect(cheap.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
  })

  test("cheapest lead env is bare 200K with the 1M-context disable flag", () => {
    // The cheapest picker is Sol plus one bare Luna row — no `[1m]` opt-in
    // row anywhere (a "(1M)" label would lie under the disable flag). No
    // lead-capable env var may carry `[1m]`, the compaction bound is omitted,
    // and the flag is seeded so the bare lead actually budgets 200K. No
    // explicit pickerModels are passed, so the assertions run against the
    // same router-declared fallback rows the real launch uses.
    const vars = withCatalog(
      [
        catalogModel("gpt-5.6-sol", 1_050_000, 922_000),
        catalogModel("gpt-6-luna", 1_050_000, 922_000),
        catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
        catalogModel("claude-sonnet-5", 1_000_000, 936_000, 64_000),
      ],
      () =>
        withoutCompactionEnv(() =>
          getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"),
        ),
    )
    for (const key of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_CUSTOM_MODEL_OPTION",
    ]) {
      expect(vars[key] ?? "").not.toMatch(/\[1m\]/i)
    }
    expect(vars.ANTHROPIC_MODEL).toBe("gpt-6-luna")
    expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
    expect(vars.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1")
    expect(vars).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
  })

  test("seeds the 1M-context disable flag only on pinned-200K profiles", () => {
    const catalog = [catalogModel("gpt-6-luna", 1_050_000, 922_000)]
    for (
      const profile of [
        "cheap",
        "cheapest",
        "cheapest2",
        "balanced",
        "balanced2",
      ] as const
    ) {
      const vars = withCatalog(catalog, () =>
        withoutCompactionEnv(() =>
          getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", profile),
        ),
      )
      expect(vars.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1")
    }
    // fast / cheap1m / max / standard intentionally run 1M and must not
    // receive the flag.
    for (
      const [model, profile] of [
        ["gemini-3.8-flash[1m]", "fast"],
        ["gemini-3.8-flash[1m]", "cheap1m"],
        ["gpt-5.6-sol[1m]", "max"],
        ["claude-opus-5.5[1m]", "standard"],
      ] as const
    ) {
      const vars = withCatalog(catalog, () =>
        withoutCompactionEnv(() =>
          getClaudeCodeEnvVars("http://127.0.0.1:8787", model, profile),
        ),
      )
      expect(vars).not.toHaveProperty("CLAUDE_CODE_DISABLE_1M_CONTEXT")
    }
  })

  test("preserves a parent-set 1M-context disable value", () => {
    // Presence guard: an operator-set value always wins, even on a profile
    // that would otherwise seed the flag. withoutCompactionEnv would clear
    // it, so this test manages the parent env itself. "0" is truthy in the
    // client's raw gate (disables 1M), so it must survive untouched.
    const prior = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "0"
    try {
      const vars = withCatalog([catalogModel("gpt-6-luna", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"))
      expect(vars).not.toHaveProperty("CLAUDE_CODE_DISABLE_1M_CONTEXT")
      expect(process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("0")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prior
    }
  })

  test("an empty parent disable value still gets the seed (falsy both sides)", () => {
    // "" is falsy in the client's gate AND in the router's own
    // oneMContextDisabled, i.e. semantically "unset" — letting it suppress
    // the seed would silently defeat the strict-200K pin on an `export
    // CLAUDE_CODE_DISABLE_1M_CONTEXT=""` idiom.
    const prior = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = ""
    try {
      const vars = withCatalog([catalogModel("gpt-6-luna", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"))
      expect(vars.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prior
    }
  })

  test("seeds the contracted lead effort only on cheapest and balanced", () => {
    // The client stamps its session-default `high` onto lead requests and the
    // proxy keeps explicit lead effort, so without this seed the wire would
    // run high regardless of contract. `cheap`/`cheap1m`/`fast`/`max`/
    // `standard` leads already run at the client default and must not
    // receive it. Gated explicitly per profile — never via `pinStrict200K`,
    // which also covers `cheap`.
    const catalog = [catalogModel("gpt-6-luna", 1_050_000, 922_000)]
    for (
      const [model, profile, expected] of [
        ["gpt-6-luna", "cheapest", "max"],
        ["gpt-6-luna", "cheapest2", "max"],
        ["gpt-5.6-sol", "balanced", "medium"],
        ["gpt-6.2-sol", "balanced2", "medium"],
      ] as const
    ) {
      const vars = withCatalog(catalog, () =>
        withoutCompactionEnv(() =>
          getClaudeCodeEnvVars("http://127.0.0.1:8787", model, profile),
        ),
      )
      expect(vars.CLAUDE_CODE_EFFORT_LEVEL).toBe(expected)
    }
    for (
      const [model, profile] of [
        ["gemini-3.8-flash", "cheap"],
        ["gemini-3.8-flash[1m]", "cheap1m"],
        ["gemini-3.8-flash[1m]", "fast"],
        ["gpt-5.6-sol[1m]", "max"],
        ["claude-opus-5.5[1m]", "standard"],
      ] as const
    ) {
      const vars = withCatalog(catalog, () =>
        withoutCompactionEnv(() =>
          getClaudeCodeEnvVars("http://127.0.0.1:8787", model, profile),
        ),
      )
      expect(vars).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL")
    }
  })

  test("preserves a parent-set effort level; whitespace-only reseeds", () => {
    // Any real operator value wins (the seed only fills unset/blank), and a
    // whitespace-only value is treated as unset — it would otherwise split
    // brain the session (truthy client-side, trimmed-absent proxy-side).
    // Covered for both seeded profiles (cheapest/max, balanced/medium).
    const prior = process.env.CLAUDE_CODE_EFFORT_LEVEL
    try {
      process.env.CLAUDE_CODE_EFFORT_LEVEL = "low"
      const kept = withCatalog([catalogModel("gpt-6-luna", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"))
      expect(kept).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL")
      expect(process.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("low")

      process.env.CLAUDE_CODE_EFFORT_LEVEL = "high"
      const keptBalanced = withCatalog([catalogModel("gpt-5.6-sol", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-5.6-sol", "balanced"))
      expect(keptBalanced).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL")
      expect(process.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high")

      process.env.CLAUDE_CODE_EFFORT_LEVEL = "   "
      const reseeded = withCatalog([catalogModel("gpt-6-luna", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"))
      expect(reseeded.CLAUDE_CODE_EFFORT_LEVEL).toBe("max")
      const reseededBalanced = withCatalog([catalogModel("gpt-5.6-sol", 1_050_000, 922_000)], () =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-5.6-sol", "balanced"))
      expect(reseededBalanced.CLAUDE_CODE_EFFORT_LEVEL).toBe("medium")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
      else process.env.CLAUDE_CODE_EFFORT_LEVEL = prior
    }
  })

  test("seeds lead effort without any catalog (seed is catalog-independent)", () => {
    // Unlike the `[1m]` decoration, the effort seed never consults the live
    // catalog — a thin or not-yet-populated catalog must still pin the
    // contracted lead effort.
    const vars = withCatalog([], () =>
      withoutCompactionEnv(() =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "gpt-6-luna", "cheapest"),
      ),
    )
    expect(vars.CLAUDE_CODE_EFFORT_LEVEL).toBe("max")
  })

  test("omits the window entirely when catalog limits are unusable", () => {    const vars = withCatalog([], () =>
      withoutCompactionEnv(() =>
        getClaudeCodeEnvVars("http://127.0.0.1:8787", "claude-opus-5.5[1m]"),
      ),
    )
    expect(vars).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
  })

  test("preserves a parent-set auto-compaction window", () => {
    const prior = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "500000"
    try {
      const vars = withCatalog(
        [catalogModel("gpt-6-luna", 1_050_000, 922_000)],
        () =>
          getClaudeCodeEnvVars(
            "http://127.0.0.1:8787",
            "gh-router-luna-driver-max",
            "fast",
          ),
      )
      expect(vars).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prior
    }
  })

  /**
   * The percentage override is deliberately no longer set. It interacts with a
   * separate 20% precompute buffer in the client and is a test hook; with an
   * honest window the client's own reserves are already correct.
   */
  test("never sets CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", () => {
    for (const [lead, profile] of [
      ["gh-router-luna-driver-max", "fast"],
      ["claude-opus-5.5[1m]", "standard"],
      ["gpt-6-luna", "standard"],
    ] as const) {
      const vars = withCatalog(
        [
          catalogModel("gpt-6-luna", 1_050_000, 922_000),
          catalogModel("claude-opus-5.5", 1_000_000, 936_000, 64_000),
        ],
        () =>
          withoutCompactionEnv(() =>
            getClaudeCodeEnvVars("http://127.0.0.1:8787", lead, profile),
          ),
      )
      expect(vars).not.toHaveProperty("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")
    }
  })

  test("returns minimal proxy override set", () => {
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8787")
    expect(vars.DISABLE_NON_ESSENTIAL_MODEL_CALLS).toBe("1")
    expect(vars.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1")
  })

  test("sets ENABLE_TOOL_SEARCH=auto unless the operator already set it", () => {
    const prior = process.env.ENABLE_TOOL_SEARCH
    delete process.env.ENABLE_TOOL_SEARCH
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.ENABLE_TOOL_SEARCH).toBe("auto")
      process.env.ENABLE_TOOL_SEARCH = "false"
      const kept = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      // Operator value flows through the parent env naturally; vars must
      // not override it.
      expect(kept).not.toHaveProperty("ENABLE_TOOL_SEARCH")
    } finally {
      if (prior === undefined) delete process.env.ENABLE_TOOL_SEARCH
      else process.env.ENABLE_TOOL_SEARCH = prior
    }
  })

  test("does NOT set ANTHROPIC_AUTH_TOKEN — auth flows from synthetic .credentials.json in CLAUDE_CONFIG_DIR mirror", () => {
    // Pre-fix: the proxy set ANTHROPIC_AUTH_TOKEN="dummy" so Claude
    // Code's pre-flight had an auth source. Spawned teammates dropped
    // this env var (Claude Code v2.1.140's teammate-spawn allowlist),
    // landing them at "Not logged in · Run /login".
    //
    // Post-fix: `ensureClaudeConfigMirror` writes a synthetic
    // claudeAiOauth credential to PATHS.CLAUDE_CONFIG_DIR/.credentials.json.
    // CLAUDE_CONFIG_DIR IS in the teammate-spawn allowlist, so teammates
    // inherit the path, find the credential file, and authenticate.
    // No env-source auth is needed — and dropping it silences the
    // file-managed-key vs env auth-conflict warning.
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
  })

  test("sets MCP_TIMEOUT / MCP_TOOL_TIMEOUT to the resolved default (22500000 = 6h15m) when the parent env is unset", () => {
    // Two distinct env vars at play (per binary inspection of v2.1.141
    // `y13()`, 2026-05-14):
    //
    //   - MCP_TIMEOUT — historical/general MCP timeout, may apply to
    //     server-startup or initial-handshake but NOT confirmed to reach
    //     the per-tool-call HTTP wait on v2.1.138-141 (regressions
    //     #50289 / #52137 documented this as silently-ignored on the
    //     per-call path). Kept as belt-and-suspenders.
    //
    //   - MCP_TOOL_TIMEOUT — load-bearing on v2.1.141: `y13()` reads
    //     `parseInt(process.env.MCP_TOOL_TIMEOUT)` for the per-tool-call
    //     timeout passed to `client.callTool({...}, schema, {timeout:W})`.
    //     Default `1e8` ms (~27.7 hours) when the env is unset. Setting
    //     a finite-but-large value (6h15m, `resolveMcpToolTimeoutMs()`)
    //     surfaces regressions where the SDK silently caps lower AND
    //     prevents long-tail runaway calls from holding resources
    //     indefinitely, while leaving the 6h worker wall-clock a full
    //     15-min teardown headroom under it.
    //
    // SDK detail: the `resetTimeoutOnProgress` opt-in in MCP SDK v1.29.0
    // is required for SSE notifications/progress to reset the per-call
    // timer. Claude Code v2.1.141 does NOT pass it, so SSE heartbeats
    // alone don't help — MCP_TOOL_TIMEOUT is the actual lever.
    const origTimeout = process.env.MCP_TIMEOUT
    const origToolTimeout = process.env.MCP_TOOL_TIMEOUT
    const origOverride = process.env.GH_ROUTER_MCP_TOOL_TIMEOUT_MS
    delete process.env.MCP_TIMEOUT
    delete process.env.MCP_TOOL_TIMEOUT
    delete process.env.GH_ROUTER_MCP_TOOL_TIMEOUT_MS
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.MCP_TIMEOUT).toBe("22500000")
      expect(vars.MCP_TOOL_TIMEOUT).toBe("22500000")
    } finally {
      if (origTimeout === undefined) delete process.env.MCP_TIMEOUT
      else process.env.MCP_TIMEOUT = origTimeout
      if (origToolTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = origToolTimeout
      if (origOverride === undefined) delete process.env.GH_ROUTER_MCP_TOOL_TIMEOUT_MS
      else process.env.GH_ROUTER_MCP_TOOL_TIMEOUT_MS = origOverride
    }
  })

  test("MCP_TIMEOUT / MCP_TOOL_TIMEOUT presence guard: a parent-set value is preserved (not overridden)", () => {
    // Symmetric with the ANTHROPIC_SMALL_FAST_MODEL / tier-default guards:
    // when the parent env already set the key we omit our override entirely
    // so the parent value flows through naturally (neither key is stripped).
    const origTimeout = process.env.MCP_TIMEOUT
    const origToolTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.MCP_TIMEOUT = "123"
    process.env.MCP_TOOL_TIMEOUT = "456"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("MCP_TIMEOUT")
      expect(vars).not.toHaveProperty("MCP_TOOL_TIMEOUT")
    } finally {
      if (origTimeout === undefined) delete process.env.MCP_TIMEOUT
      else process.env.MCP_TIMEOUT = origTimeout
      if (origToolTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = origToolTimeout
    }
  })

  test("sets CLAUDE_CONFIG_DIR to the router-owned snapshot mirror (not ~/.claude)", () => {
    // Per binary-grep of Claude Code 2.1.126 iN(): when CLAUDE_CONFIG_DIR
    // is set (to ANYTHING — even its default), the keychain service-name
    // gets a sha256-hash suffix. The user's existing /login credential is
    // stored under the no-suffix service "Claude Code", so the proxy's
    // hashed lookup misses → iCH() returns null.
    //
    // The PATH we point at is now PATHS.CLAUDE_CONFIG_DIR (router-owned
    // snapshot mirror in ~/.local/share/github-router/claude-config/),
    // NOT ~/.claude. ensureClaudeConfigMirror snapshot-copies the user's
    // ~/.claude into this path (excluding .credentials.json + volatile
    // state) and writes our synthetic claudeAiOauth credential. Spawned
    // teammates inherit CLAUDE_CONFIG_DIR via Claude Code's allowlist
    // and authenticate against the synthetic credential.
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars.CLAUDE_CONFIG_DIR).toBe(PATHS.CLAUDE_CONFIG_DIR)
    expect(vars.CLAUDE_CONFIG_DIR).toContain("github-router")
    expect(vars.CLAUDE_CONFIG_DIR).toContain("claude-config")
  })

  test("does NOT set ANTHROPIC_API_KEY (regression — Claude Code emits an Auth conflict warning when both AUTH_TOKEN and API_KEY are present, even with dummy values)", () => {
    // Verified live: claude 2.1.126 prints
    //   ⚠ Auth conflict: Both a token (ANTHROPIC_AUTH_TOKEN) and an API
    //     key (ANTHROPIC_API_KEY) are set. This may lead to unexpected
    //     behavior.
    // whenever both env vars exist. Stripping API_KEY from the parent env
    // (in launch.ts sanitizeParentEnv) AND not re-adding it here keeps
    // the warning silent. Inherited shell-exported real keys can't leak
    // because they're stripped at the parent level.
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars).not.toHaveProperty("ANTHROPIC_API_KEY")
  })

  test("defaults ANTHROPIC_SMALL_FAST_MODEL to claude-sonnet-5 with presence-based guard", () => {
    const prior = process.env.ANTHROPIC_SMALL_FAST_MODEL
    delete process.env.ANTHROPIC_SMALL_FAST_MODEL
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.ANTHROPIC_SMALL_FAST_MODEL).toBe("claude-sonnet-5")
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_SMALL_FAST_MODEL
      else process.env.ANTHROPIC_SMALL_FAST_MODEL = prior
    }
  })

  test("does NOT override a parent-set ANTHROPIC_SMALL_FAST_MODEL (presence guard preserves user's custom Copilot mapping)", () => {
    // Symmetric with launch.ts's STRIPPED_PARENT_ENV_KEYS comment that
    // intentionally does NOT strip ANTHROPIC_SMALL_FAST_MODEL — users
    // with custom Copilot mappings legitimately set this to a value
    // other than our claude-sonnet-5 default (gemini-2.0-flash,
    // gpt-5.5-mini, etc.).
    const prior = process.env.ANTHROPIC_SMALL_FAST_MODEL
    process.env.ANTHROPIC_SMALL_FAST_MODEL = "gemini-2.0-flash"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("ANTHROPIC_SMALL_FAST_MODEL")
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_SMALL_FAST_MODEL
      else process.env.ANTHROPIC_SMALL_FAST_MODEL = prior
    }
  })

  test("defaults CLAUDE_CODE_PLAN_V2_AGENT_COUNT to 7 with presence-based guard", () => {
    // Claude Code's getPlanModeV2AgentCount() (v2.1.158 binary, minified
    // fn `bGK`) reads CLAUDE_CODE_PLAN_V2_AGENT_COUNT first and, when set
    // to an int in 1..10, returns it unconditionally — ahead of the
    // subscription-tier branch. The synthetic credential's
    // max+default_claude_max_20x tier would yield 3 on the natural path;
    // this env override pins it to 7 regardless of tier.
    const prior = process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT
    delete process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.CLAUDE_CODE_PLAN_V2_AGENT_COUNT).toBe("7")
    } finally {
      if (prior === undefined)
        delete process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT
      else process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT = prior
    }
  })

  test("does NOT override a parent-set CLAUDE_CODE_PLAN_V2_AGENT_COUNT (presence guard preserves user's chosen count)", () => {
    const prior = process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT
    process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT = "3"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("CLAUDE_CODE_PLAN_V2_AGENT_COUNT")
    } finally {
      if (prior === undefined)
        delete process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT
      else process.env.CLAUDE_CODE_PLAN_V2_AGENT_COUNT = prior
    }
  })

  test("defaults ANTHROPIC_DEFAULT_SONNET_MODEL to claude-sonnet-5, with a bare paired label", () => {
    // Sonnet 5 is the newer, cheaper cheap-tier pick (200/1000 vs 4.6's
    // 300/1500) and is broadly available (pro..enterprise). With no catalog
    // loaded there is no 1M signal, so the row is bare — cap-awareness, not a
    // family rule. The paired _NAME seed keeps the picker label readable once
    // the catalog DOES make the row bracketed (see the next test).
    const prior = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    const priorName = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
    const savedModels = state.models
    state.models = undefined
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5")
      expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe("claude-sonnet-5")
    } finally {
      state.models = savedModels
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prior
      if (priorName === undefined)
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME = priorName
    }
  })

  test("does NOT override a parent-set ANTHROPIC_DEFAULT_SONNET_MODEL", () => {
    const prior = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "gemini-3.1-pro-preview"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_SONNET_MODEL")
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prior
    }
  })

  test("defaults ANTHROPIC_DEFAULT_HAIKU_MODEL to claude-sonnet-5 (cheap-tier pick lands on Sonnet 5, matching SMALL_FAST_MODEL)", () => {
    // The Haiku picker tier row is seeded to claude-sonnet-5 (not a haiku
    // slug) so the cheap-tier pick lands on Sonnet 5 — newer and cheaper
    // than the prior claude-haiku-4-5 default.
    const prior = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
    const priorName = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME
    const savedModels = state.models
    state.models = undefined
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-5")
      expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe("claude-sonnet-5")
    } finally {
      state.models = savedModels
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
      else process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = prior
      if (priorName === undefined)
        delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME
      else process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = priorName
    }
  })

  test("does NOT override a parent-set ANTHROPIC_DEFAULT_HAIKU_MODEL", () => {
    const prior = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "gpt-5.5-mini"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_HAIKU_MODEL")
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
      else process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = prior
    }
  })

  test("defaults ANTHROPIC_DEFAULT_OPUS_MODEL to claude-opus-5.5, bare when the catalog shows no 1M signal", () => {
    const prior = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
    const priorName = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
    delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
    delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
    const savedModels = state.models
    state.models = undefined
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
      expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("claude-opus-5.5")
    } finally {
      state.models = savedModels
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
      else process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = prior
      if (priorName === undefined)
        delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
      else process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME = priorName
    }
  })

  test("does NOT override a parent-set ANTHROPIC_DEFAULT_OPUS_MODEL", () => {
    const prior = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-opus-4-5"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
      expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_OPUS_MODEL")
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
      else process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = prior
    }
  })

  test("does NOT set the empty-string clears (handled by parent-env sanitization)", () => {
    // CLAUDE_CODE_USE_*, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_CUSTOM_HEADERS
    // are stripped from process.env in launch.ts before the spread, so we
    // don't need to set them to "" here. Setting them to "" would also be
    // wrong — see the API_KEY case above; some Claude Code versions check
    // presence not value.
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars).not.toHaveProperty("CLAUDE_CODE_USE_BEDROCK")
    expect(vars).not.toHaveProperty("CLAUDE_CODE_USE_VERTEX")
    expect(vars).not.toHaveProperty("CLAUDE_CODE_USE_FOUNDRY")
    expect(vars).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN")
    expect(vars).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS")
  })

  test("includes ANTHROPIC_MODEL when model provided", () => {
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", "claude-sonnet-4-20250514")
    expect(vars.ANTHROPIC_MODEL).toBe("claude-sonnet-4-20250514")
  })

  test("omits ANTHROPIC_MODEL when not provided", () => {
    const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
    expect(vars).not.toHaveProperty("ANTHROPIC_MODEL")
  })
})

describe("local launch Advisor env", () => {
  test("the local profile enables the experimental Advisor tool", () => {
    const prior = process.env.CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL
    const disabled = process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
    delete process.env.CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL
    delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", "opus", "local")
      expect(vars.CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL).toBe("1")
      expect(vars).not.toHaveProperty("CLAUDE_CODE_DISABLE_ADVISOR_TOOL")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL
      else process.env.CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL = prior
      if (disabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
      else process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = disabled
    }
  })

  test("an operator-set disable survives a local launch", () => {
    const prior = process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
    process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = "1"
    try {
      const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", "opus", "local")
      // The proxy does not re-emit the operator's disable: it stays in the
      // parent env, and Claude Code's own DISABLE-before-ENABLE ordering
      // wins over the experimental enable we inject.
      expect(vars.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBeUndefined()
      expect(process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1")
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
      else process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = prior
    }
  })
})

const EXPERIMENTAL_ENABLES = [
  "CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL",
  "CLAUDE_CODE_FORK_SUBAGENT",
  "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS",
  "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING",
  "CLAUDE_CODE_ENABLE_TASKS",
]

describe("experimental feature auto-enable", () => {
  test.each(EXPERIMENTAL_ENABLES)(
    "%s defaults to '1' when parent env is unset (auto-enable Anthropic experimental feature)",
    (key) => {
      const prior = process.env[key]
      delete process.env[key]
      try {
        const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
        expect(vars[key]).toBe("1")
      } finally {
        if (prior === undefined) delete process.env[key]
        else process.env[key] = prior
      }
    },
  )

  test.each(EXPERIMENTAL_ENABLES)(
    "%s does NOT override a parent-set '0' (literal opt-out honored by presence-based guard)",
    (key) => {
      const prior = process.env[key]
      process.env[key] = "0"
      try {
        const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
        expect(vars[key]).toBeUndefined()
      } finally {
        if (prior === undefined) delete process.env[key]
        else process.env[key] = prior
      }
    },
  )

  test.each(EXPERIMENTAL_ENABLES)(
    "%s does NOT override a parent-set 'false' (Anthropic SH() falsy semantics — value preserved by presence-based guard)",
    (key) => {
      const prior = process.env[key]
      process.env[key] = "false"
      try {
        const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
        expect(vars[key]).toBeUndefined()
      } finally {
        if (prior === undefined) delete process.env[key]
        else process.env[key] = prior
      }
    },
  )
})

describe("getCodexEnvVars", () => {
  test("returns OPENAI_BASE_URL with /v1 suffix", () => {
    const vars = getCodexEnvVars("http://127.0.0.1:8787")
    expect(vars.OPENAI_BASE_URL).toBe("http://127.0.0.1:8787/v1")
  })

  test("returns OPENAI_API_KEY as 'dummy'", () => {
    const vars = getCodexEnvVars("http://127.0.0.1:8787")
    expect(vars.OPENAI_API_KEY).toBe("dummy")
  })

  test("isolates CODEX_HOME to mask cached ChatGPT login (openai/codex#2733)", () => {
    // Codex caches a ChatGPT subscription login in $CODEX_HOME/auth.json
    // which can override OPENAI_API_KEY per the upstream bug. Pointing at
    // an isolated dir under our app data makes the proxy's dummy key
    // authoritative.
    const vars = getCodexEnvVars("http://127.0.0.1:8787")
    expect(vars.CODEX_HOME).toBeDefined()
    expect(vars.CODEX_HOME).not.toBe("")
    // Path lives under the github-router app dir, not the user's ~/.codex.
    expect(vars.CODEX_HOME).toContain("github-router")
    expect(vars.CODEX_HOME).not.toBe(`${process.env.HOME}/.codex`)
  })
})

describe("buildServeOptions", () => {
  const noopFetch = (() => new Response("")) as never

  // Regression guard for a bug that reads as a network fault, not a config
  // one. `Bun.serve` defaults `idleTimeout` to 10s and applies it to a
  // STREAMING response, so a >10s gap with a ReadableStream body open makes
  // Bun kill the socket. Node's srvx adapter has no equivalent default, which
  // is why this only ever hit users running the proxy under bun.
  //
  // Upstream Copilot goes quiet for longer than 10s routinely — extended
  // thinking and prompt processing on a large accumulated context both do it.
  // The client surfaces the kill as `UND_ERR_SOCKET other side closed` and
  // Claude Code reports `Unable to connect to API (ECONNRESET)`. Every retry
  // replays the same context, hits the same gap, and burns the whole backoff.
  //
  // Nothing fails loudly if this option is dropped: the proxy still starts,
  // still serves, and short responses still work. It only misbehaves on slow
  // streams, which is exactly when it is hardest to attribute. Hence a test.
  test("disables Bun's idle reaper so slow streams are not killed", () => {
    const opts = buildServeOptions(noopFetch, true)
    expect(opts.bun.idleTimeout).toBe(0)
  })

  test("binds loopback only and forwards the silent flag", () => {
    expect(buildServeOptions(noopFetch, true).hostname).toBe("127.0.0.1")
    expect(buildServeOptions(noopFetch, true).silent).toBe(true)
    expect(buildServeOptions(noopFetch, false).silent).toBe(false)
  })

  // Same class of defect as the idleTimeout guard above, and equally silent.
  // `Bun.serve` defaults `maxRequestBodySize` to 128 MB; `node:http` (the srvx
  // node adapter) has no body limit at all. Left unset, the identical request
  // 413s under bun and succeeds under node, and nothing in either response
  // tells the user the runtime was the variable.
  //
  // Asserting the literal (rather than just "is defined") is the point: this
  // is the value that decides which requests the proxy accepts, it is a
  // deliberate choice documented on MAX_REQUEST_BODY_BYTES, and drifting it
  // silently changes behaviour for every client on every runtime.
  test("pins the accepted-body limit to a deliberate, explicit value", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(128 * 1024 * 1024)
  })

  // The ceiling must be TOP-LEVEL, so it reaches every adapter. srvx's
  // `bun` namespace is bun-only; a body limit set there would put the two
  // runtimes back on different thresholds, which is the defect this closes
  // rather than a fix for it. Bun's 128 MB default has to be displaced by
  // SOMETHING, though: bun enforces at header-parse time by replying and
  // closing while the client is still uploading, so the client never reads
  // the reply (measured on a real 64 MB post: "The socket connection was
  // closed unexpectedly"). Hence a transport ceiling well above the policy,
  // leaving withBodyLimit to answer first with an explained 413.
  test("pins one transport ceiling for both runtimes, above the policy", () => {
    const opts = buildServeOptions(noopFetch, true)
    expect(opts.maxRequestBodySize).toBeGreaterThan(MAX_REQUEST_BODY_BYTES)
    // Finite: "no limit at all" is never the state on either runtime.
    expect(Number.isFinite(opts.maxRequestBodySize)).toBe(true)
    // Not a per-runtime body limit, which is the bug being fixed.
    expect(
      (opts.bun as Record<string, unknown>).maxRequestBodySize,
    ).toBeUndefined()
  })
})

describe("withBodyLimit", () => {
  const ok = (() => new Response("ok")) as ServerHandler
  const post = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1/v1/messages", {
      method: "POST",
      headers,
    }) as never

  // Without this wrapper the node adapter rejects the body READ, not the
  // request: `c.req.json()` throws ERR_BODY_TOO_LARGE, the app installs no
  // Hono `onError`, and the user gets `500 Internal Server Error` —
  // indistinguishable from a real proxy fault. That opaque failure is the
  // whole reason this layer exists, so it is worth a test.
  test("rejects an over-limit declared body with an explained 413", async () => {
    const res = await withBodyLimit(ok)(
      post({ "content-length": String(MAX_REQUEST_BODY_BYTES + 1) }),
    )
    expect(res.status).toBe(413)
    const body = (await res.json()) as {
      type: string
      error: { type: string; message: string }
    }
    // Anthropic error envelope, same shape as every other error path, so a
    // client that parses ours elsewhere parses this too.
    expect(body.type).toBe("error")
    expect(body.error.type).toBe("request_too_large")
    // Comprehensible, not an opaque socket error: it must name both the
    // actual size and the ceiling, or the user cannot tell how far over
    // they are or whether trimming would help.
    //
    // Asserted in EXACT BYTES, at exactly one byte over, because that is
    // where a rounded-MB-only message self-contradicts: an end-to-end run
    // of this case produced "128.0 MB, over the 128.0 MB limit", which
    // tells the user nothing. The MB gloss may stay; the precise figure
    // must be there too.
    expect(body.error.message).toContain(String(MAX_REQUEST_BODY_BYTES + 1))
    expect(body.error.message).toContain(String(MAX_REQUEST_BODY_BYTES))
    expect(body.error.message.length).toBeGreaterThan(40)
  })

  test("passes through a body at exactly the limit", async () => {
    const res = await withBodyLimit(ok)(
      post({ "content-length": String(MAX_REQUEST_BODY_BYTES) }),
    )
    expect(res.status).toBe(200)
  })

  // Absent or non-numeric Content-Length (chunked transfer encoding) must
  // NOT be treated as over-limit — that would reject every streamed request.
  // Enforcement in that case is srvx's streaming limit, which still bounds
  // memory; this wrapper only improves the message on the common path.
  test("passes through when Content-Length is absent or unparseable", async () => {
    expect((await withBodyLimit(ok)(post({}))).status).toBe(200)
    expect(
      (await withBodyLimit(ok)(post({ "content-length": "not-a-number" })))
        .status,
    ).toBe(200)
  })

  test("does not consume the request body", async () => {
    const req = new Request("http://127.0.0.1/v1/messages", {
      method: "POST",
      body: "hello",
    })
    const res = await withBodyLimit(
      (async (r) => new Response(await r.text())) as ServerHandler,
    )(req as never)
    expect(await res.text()).toBe("hello")
  })

  // Layer 2: a body that declares no length still has to be bounded, and
  // still has to fail legibly. Left to the runtimes this is where they
  // diverge worst — bun kills the socket, node turns the failed body read
  // into Hono's generic 500 (the app installs no onError). Enforcing it
  // here makes the chunked case return the same 413 as the declared one.
  test("rejects an over-limit chunked body with the same 413", async () => {
    const chunk = new Uint8Array(64 * 1024)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_REQUEST_BODY_BYTES) return controller.close()
        sent += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    const req = new Request("http://127.0.0.1/v1/messages", {
      method: "POST",
      body,
      // Required by undici for a streamed request body.
      duplex: "half",
    } as RequestInit)
    // No declared length, so layer 1 cannot see it.
    expect(req.headers.get("content-length")).toBeNull()

    const res = await withBodyLimit(
      (async (r) => new Response(await r.text())) as ServerHandler,
    )(req as never)
    expect(res.status).toBe(413)
    const body2 = (await res.json()) as { error: { type: string } }
    expect(body2.error.type).toBe("request_too_large")
  })

  // The overflow must not reach the app as a 500, and must not escape as
  // a raw ERR_BODY_TOO_LARGE either. This pins the catch arm: a handler
  // that lets the error propagate (rather than converting it to a 500 the
  // way Hono does) still yields the explained 413.
  test("maps a propagating ERR_BODY_TOO_LARGE to the same 413", async () => {
    const throwing = (() => {
      throw Object.assign(new Error("body too large"), {
        code: "ERR_BODY_TOO_LARGE",
      })
    }) as ServerHandler
    const res = await withBodyLimit(throwing)(post({}))
    expect(res.status).toBe(413)
  })

  // ...but an unrelated handler error must still propagate untouched,
  // rather than being laundered into a misleading 413.
  test("does not swallow unrelated handler errors", async () => {
    const boom = (() => {
      throw new Error("kaboom")
    }) as ServerHandler
    expect(withBodyLimit(boom)(post({}))).rejects.toThrow("kaboom")
  })
})

// Budget mode: `-m fast` and the Haiku small/fast tier.
describe("budget-mode lead and small/fast tier", () => {
  // Entries are either a bare id (no advertised window — the shape most of
  // these tests want, since they are about tier selection rather than context
  // accounting) or an `[id, maxContextWindowTokens]` pair for the tests that
  // are specifically about the `[1m]` decoration.
  type CatalogEntry = string | readonly [string, number]

  function withCatalog<T>(ids: Array<CatalogEntry>, fn: () => T): T {
    const saved = state.models
    state.models = {
      object: "list",
      data: ids.map((entry) => {
        const [id, ctx] = typeof entry === "string" ? [entry, undefined] : entry
        return {
          id,
          name: id,
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "1",
          model_picker_enabled: true,
          capabilities: {
            family: id,
            limits:
              ctx === undefined ? {} : { max_context_window_tokens: ctx },
            object: "model",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
        }
      }) as unknown as NonNullable<typeof state.models>["data"],
    }
    try {
      return fn()
    } finally {
      state.models = saved
    }
  }

  // Every tier key this block asserts on must be cleared, not just the ones it
  // expects to change: these tests run inside a proxy-launched session that
  // already exports the tier defaults, and the presence guard would otherwise
  // skip the assignment and make the assertion depend on the ambient shell.
  function withoutUserOverrides(fn: () => void): void {
    const keys = [
      "ANTHROPIC_SMALL_FAST_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
      "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
      "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES",
      "ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES",
      "ANTHROPIC_CUSTOM_MODEL_OPTION",
      "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
      "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES",
    ] as const
    const prior = keys.map((k) => [k, process.env[k]] as const)
    for (const k of keys) delete process.env[k]
    try {
      fn()
    } finally {
      for (const [k, v] of prior) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  // The live Copilot catalog as measured on 2026-08-13: every current Claude
  // model advertises a 1M window except Haiku 4.5, which really is 200K. These
  // tests use it rather than a bare-id fixture because a fixture with no
  // advertised window cannot tell a correct "left bare" from the bug — it makes
  // every model look 200K, which is exactly why the gap below went unnoticed.
  const LIVE_SHAPED_CATALOG = [
    ["claude-opus-5.5", 1_000_000],
    ["claude-sonnet-5", 1_000_000],
    ["claude-sonnet-4.6", 1_000_000],
    ["claude-haiku-4.5", 200_000],
  ] as const

  function withoutOneMOptOut(fn: () => void): void {
    const prior = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    try {
      fn()
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prior
    }
  }

  test("`-m fast` resolves to the fast (Gemini 3.8 Flash) lead", () => {
    withCatalog([], () => {
      expect(resolveLeadSlugArg("fast")).toBe(FAST_LEAD_MODEL)
      expect(resolveLeadSlugArg("FAST")).toBe(FAST_LEAD_MODEL)
    })
  })

  test("`-m fast` carries [1m] when the catalog says gemini-3.8-flash serves 1M", () => {
    // gemini-3.8-flash ships a single slug advertising 1M — the
    // fast lead gets local 1M accounting exactly like every other branch.
    withoutOneMOptOut(() => {
      withCatalog(
        [...LIVE_SHAPED_CATALOG, ["gemini-3.8-flash", 1_000_000]],
        () => {
          expect(resolveLeadSlugArg("fast")).toBe("gemini-3.8-flash[1m]")
        },
      )
    })
  })

  test("`-m fast` and the explicit Gemini 3.8 Flash slug agree, so both give the same session", () => {
    withoutOneMOptOut(() => {
      withCatalog(
        [...LIVE_SHAPED_CATALOG, ["gemini-3.8-flash", 1_000_000]],
        () => {
          // Identical STRING, not merely identical resolution: the context
          // budget is part of what "the same session" means.
          expect(resolveLeadSlugArg("fast")).toBe(
            resolveLeadSlugArg("gemini-3.8-flash"),
          )
          expect(isBudgetClaudeLead(resolveLeadSlugArg("fast"))).toBe(false)
          expect(isBudgetClaudeLead("gemini-3.8-flash")).toBe(false)
          expect(isBudgetClaudeLead("gemini-3.8-flash[1m]")).toBe(false)
        },
      )
    })
  })

  test("a full slug passes through, decorated only when the catalog backs it", () => {
    withoutOneMOptOut(() => {
      withCatalog([...LIVE_SHAPED_CATALOG], () => {
        expect(resolveLeadSlugArg("claude-opus-5.5")).toBe("claude-opus-5.5[1m]")
        // Haiku 4.5 genuinely is 200K, so it stays bare — the rule is the
        // catalog's advertised window, not a hardcoded family list.
        expect(resolveLeadSlugArg("claude-haiku-4-5")).toBe("claude-haiku-4-5")
        expect(isBudgetClaudeLead("claude-opus-5.5")).toBe(false)
        expect(isBudgetClaudeLead("claude-opus-5.5[1m]")).toBe(false)
      })
    })
  })

  test("a dashed Anthropic slug is decorated even though the catalog id is dotted", () => {
    // An exact-id match would answer "no 1M" here purely because it never found
    // `claude-sonnet-4-6` in a catalog that carries `claude-sonnet-4.6`. That
    // silent under-accounting is why the lead decorator resolves first.
    withoutOneMOptOut(() => {
      withCatalog([...LIVE_SHAPED_CATALOG], () => {
        expect(resolveLeadSlugArg("claude-sonnet-4-6")).toBe(
          "claude-sonnet-4-6[1m]",
        )
      })
    })
  })

  test("a hand-pinned [1m] slug is not double-decorated", () => {
    withoutOneMOptOut(() => {
      withCatalog([...LIVE_SHAPED_CATALOG], () => {
        expect(resolveLeadSlugArg("claude-sonnet-5[1m]")).toBe(
          "claude-sonnet-5[1m]",
        )
        expect(resolveLeadSlugArg("claude-opus-5.5[1m]")).toBe("claude-opus-5.5[1m]")
      })
    })
  })

  test("a 200K sonnet catalog leaves a pinned sonnet slug bare", () => {
    // Cap-awareness in the direction that matters: on a tier where sonnet-5 is
    // not 1M, claiming it would make Claude Code over-account and compact late.
    // (Not about `-m fast` — that's the Luna profile now, tested above.)
    withoutOneMOptOut(() => {
      withCatalog([["claude-sonnet-5", 200_000]], () => {
        expect(resolveLeadSlugArg("claude-sonnet-5")).toBe("claude-sonnet-5")
      })
    })
  })

  test("an unpopulated catalog leaves every branch bare", () => {
    withoutOneMOptOut(() => {
      const saved = state.models
      state.models = undefined
      try {
        expect(resolveLeadSlugArg("fast")).toBe(FAST_LEAD_MODEL)
        expect(resolveLeadSlugArg("claude-opus-5.5")).toBe("claude-opus-5.5")
      } finally {
        state.models = saved
      }
    })
  })

  test("tier rows carry [1m] when the catalog backs it, and the paired label stays bare", () => {
    // Selecting a tier row makes its env value the ACTIVE model id (Claude Code
    // `model.ts:456-465` returns `getDefaultSonnetModel()` verbatim), so a bare
    // row is the same 200K under-accounting the active default guards against,
    // one interaction later. The label is seeded bare because Claude Code falls
    // back to the RAW env value for a custom row's label
    // (`modelOptions.ts:76-90`), so an undecorated label keeps the picker
    // reading exactly as it does today while the value carries the bracket.
    withoutOneMOptOut(() => {
      withCatalog([...LIVE_SHAPED_CATALOG], () => {
        withoutUserOverrides(() => {
          const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
          expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(
            "claude-sonnet-5[1m]",
          )
          expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe(
            "claude-sonnet-5",
          )
          expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5[1m]")
          expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("claude-opus-5.5")
        })
      })
    })
  })

  test("fast Luna aliases declare their live effort/thinking capabilities", () => {
    withoutOneMOptOut(() => {
      withCatalog([["gpt-6-luna", 1_050_000]], () => {
        withoutUserOverrides(() => {
          const vars = getClaudeCodeEnvVars(
            "http://127.0.0.1:8787",
            "gh-router-luna-driver-max[1m]",
            "fast",
          )
          const expected =
            "effort,xhigh_effort,max_effort,thinking,adaptive_thinking,interleaved_thinking"
          expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe(expected)
          expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(expected)
        })
      })
    })
  })

  test("the Haiku row stays bare on a budget lead, because Haiku 4.5 really is 200K", () => {
    // The decoration is cap-aware per model, not per family: the same call that
    // brackets the Sonnet row leaves this one alone. Asserting it on the budget
    // lead is the discriminating case, since that is when the row actually
    // holds a Haiku slug rather than following Sonnet.
    withoutOneMOptOut(() => {
      withCatalog([...LIVE_SHAPED_CATALOG], () => {
        withoutUserOverrides(() => {
          const vars = getClaudeCodeEnvVars(
            "http://127.0.0.1:8787",
            "claude-sonnet-5",
          )
          expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(
            BUDGET_SMALL_FAST_SLUG,
          )
          expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).not.toContain("[1m]")
        })
      })
    })
  })

  test("a user-set tier model suppresses our label too, and a user-set label wins over ours", () => {
    // The NAME rides on the MODEL guard rather than its own. Seeding it
    // independently would print "claude-sonnet-5" as the label for a user's
    // pinned gemini model — a flatly wrong model name in the picker. When we DO
    // seed the model, a user-set label still wins.
    const priorModel = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    const priorName = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
    try {
      withoutOneMOptOut(() => {
        withCatalog([...LIVE_SHAPED_CATALOG], () => {
          process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "gemini-3.1-pro-preview"
          delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
          let vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
          expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_SONNET_MODEL")
          expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_SONNET_MODEL_NAME")

          delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
          process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME = "My Sonnet"
          vars = getClaudeCodeEnvVars("http://127.0.0.1:8787")
          expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(
            "claude-sonnet-5[1m]",
          )
          expect(vars).not.toHaveProperty("ANTHROPIC_DEFAULT_SONNET_MODEL_NAME")
        })
      })
    } finally {
      if (priorModel === undefined)
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = priorModel
      if (priorName === undefined)
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME = priorName
    }
  })

  test("CLAUDE_CODE_DISABLE_1M_CONTEXT suppresses the decoration on every branch", () => {
    const prior = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "1"
    try {
      withCatalog([...LIVE_SHAPED_CATALOG, ["gemini-3.8-flash", 1_000_000]], () => {
        expect(resolveLeadSlugArg("fast")).toBe("gemini-3.8-flash")
        expect(resolveLeadSlugArg("claude-opus-5.5")).toBe("claude-opus-5.5")
        expect(resolveLeadSlugArg("claude-sonnet-4-6")).toBe(
          "claude-sonnet-4-6",
        )
      })
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prior
    }
  })

  test("a budget lead drops the small/fast tier and the Haiku row to Haiku", () => {
    withCatalog(["claude-sonnet-5", "claude-haiku-4.5"], () => {
      withoutUserOverrides(() => {
        const vars = getClaudeCodeEnvVars(
          "http://127.0.0.1:8787",
          "claude-sonnet-5",
        )
        // The Anthropic DASHED slug, not Copilot's dotted catalog id: Claude
        // Code's /model registry is keyed on Anthropic slugs.
        expect(vars.ANTHROPIC_SMALL_FAST_MODEL).toBe(BUDGET_SMALL_FAST_SLUG)
        expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(BUDGET_SMALL_FAST_SLUG)
        // The Sonnet tier row is untouched: it is not the cheap tier.
        expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5")
      })
    })
  })

  test("an opus lead keeps today's Sonnet small/fast tier", () => {
    withCatalog(["claude-opus-5.5", "claude-haiku-4.5"], () => {
      withoutUserOverrides(() => {
        const vars = getClaudeCodeEnvVars(
          "http://127.0.0.1:8787",
          "claude-opus-5.5",
        )
        expect(vars.ANTHROPIC_SMALL_FAST_MODEL).toBe("claude-sonnet-5")
        expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-5")
      })
    })
  })

  test("a catalog without Haiku falls back to Sonnet rather than naming an absent model", () => {
    withCatalog(["claude-sonnet-5"], () => {
      withoutUserOverrides(() => {
        const vars = getClaudeCodeEnvVars(
          "http://127.0.0.1:8787",
          "claude-sonnet-5",
        )
        expect(vars.ANTHROPIC_SMALL_FAST_MODEL).toBe("claude-sonnet-5")
        expect(vars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-5")
      })
    })
  })

  test("cheap/cheapest/balanced tier rows stay bare even with a full 1M catalog", () => {
    // A live catalog advertises 1M on Luna AND the Claude tier slugs. The
    // pinned-200K profiles must still seed every tier row bare — including
    // ANTHROPIC_DEFAULT_OPUS_MODEL (seeded for every non-max profile) and
    // balanced's Sonnet/Haiku rows — or the launch guarantee check fires and
    // the compaction bound derives from a row the profile claims is bare.
    withoutOneMOptOut(() => {
      withCatalog([
        ["gpt-6-luna", 1_050_000],
        ["gpt-5.6-sol", 1_050_000],
        ["gemini-3.8-flash", 1_048_576],
        ["claude-opus-5.5", 1_000_000],
        ["claude-sonnet-5", 1_000_000],
      ], () => {
        withoutUserOverrides(() => {
          for (const profile of ["cheap", "cheapest", "balanced"] as const) {
            const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", undefined, profile)
            for (const key of [
              "ANTHROPIC_SMALL_FAST_MODEL",
              "ANTHROPIC_DEFAULT_SONNET_MODEL",
              "ANTHROPIC_DEFAULT_HAIKU_MODEL",
              "ANTHROPIC_DEFAULT_OPUS_MODEL",
              "ANTHROPIC_CUSTOM_MODEL_OPTION",
            ] as const) {
              if (vars[key] === undefined) continue
              expect(vars[key]).not.toContain("[1m]")
            }
            expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
            expect(vars.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1")
            expect(vars).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
          }
        })
      })
    })
  })

  test("cheap1m keeps the decorated Opus tier row for its 1M lead", () => {
    // Cheap1m intentionally runs 1M (no disable flag): its Opus tier row
    // stays catalog-decorated like standard/fast.
    withoutOneMOptOut(() => {
      withCatalog([
        ["gpt-6-luna", 1_050_000],
        ["claude-opus-5.5", 1_000_000],
      ], () => {
        withoutUserOverrides(() => {
          const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", undefined, "cheap1m")
          expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5[1m]")
          expect(vars).not.toHaveProperty("CLAUDE_CODE_DISABLE_1M_CONTEXT")
        })
      })
    })
  })

  test("pinned tier rows override a parent-shell override; standard preserves it", () => {
    withoutOneMOptOut(() => {
      withCatalog([["gpt-6-luna", 1_050_000]], () => {
        const priorModel = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
        const priorCustom = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION
        const priorSmall = process.env.ANTHROPIC_SMALL_FAST_MODEL
        try {
          process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "my-foreign-sonnet"
          process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = "my-foreign-custom"
          process.env.ANTHROPIC_SMALL_FAST_MODEL = "my-foreign-small"
          for (const profile of ["fast", "cheap", "cheap1m", "cheapest"] as const) {
            const vars = getClaudeCodeEnvVars("http://127.0.0.1:8787", undefined, profile)
            expect(vars.ANTHROPIC_DEFAULT_SONNET_MODEL).not.toBe("my-foreign-sonnet")
            expect(vars.ANTHROPIC_CUSTOM_MODEL_OPTION).not.toBe("my-foreign-custom")
            expect(vars.ANTHROPIC_SMALL_FAST_MODEL).not.toBe("my-foreign-small")
          }
          const standard = getClaudeCodeEnvVars("http://127.0.0.1:8787")
          expect(standard).not.toHaveProperty("ANTHROPIC_DEFAULT_SONNET_MODEL")
          expect(standard).not.toHaveProperty("ANTHROPIC_CUSTOM_MODEL_OPTION")
          expect(standard).not.toHaveProperty("ANTHROPIC_SMALL_FAST_MODEL")
        } finally {
          if (priorModel === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
          else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = priorModel
          if (priorCustom === undefined) delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION
          else process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = priorCustom
          if (priorSmall === undefined) delete process.env.ANTHROPIC_SMALL_FAST_MODEL
          else process.env.ANTHROPIC_SMALL_FAST_MODEL = priorSmall
        }
      })
    })
  })

  test("a user-set small/fast model survives budget mode", () => {
    withCatalog(["claude-sonnet-5", "claude-haiku-4.5"], () => {
      const prior = process.env.ANTHROPIC_SMALL_FAST_MODEL
      process.env.ANTHROPIC_SMALL_FAST_MODEL = "gemini-3.6-flash"
      try {
        const vars = getClaudeCodeEnvVars(
          "http://127.0.0.1:8787",
          "claude-sonnet-5",
        )
        expect(vars.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined()
      } finally {
        if (prior === undefined) delete process.env.ANTHROPIC_SMALL_FAST_MODEL
        else process.env.ANTHROPIC_SMALL_FAST_MODEL = prior
      }
    })
  })
})

describe("getPiLaunchEnvVars npm quiet", () => {
  test("mirror npm installs run quiet by default, errors still visible", () => {
    const prior = process.env.GH_ROUTER_PI_VERBOSE_NPM
    delete process.env.GH_ROUTER_PI_VERBOSE_NPM
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars.PI_CODING_AGENT_DIR).toBe("/tmp/mirror")
      // loglevel=error keeps genuine failures visible; audit/fund/notifier
      // are pure boot noise (and audit costs time on every launch).
      expect(vars.npm_config_loglevel).toBe("error")
      expect(vars.npm_config_audit).toBe("false")
      expect(vars.npm_config_fund).toBe("false")
      expect(vars.npm_config_update_notifier).toBe("false")
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_PI_VERBOSE_NPM
      else process.env.GH_ROUTER_PI_VERBOSE_NPM = prior
    }
  })

  test("GH_ROUTER_PI_VERBOSE_NPM=1 restores stock npm output", () => {
    const prior = process.env.GH_ROUTER_PI_VERBOSE_NPM
    process.env.GH_ROUTER_PI_VERBOSE_NPM = "1"
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars.PI_CODING_AGENT_DIR).toBe("/tmp/mirror")
      expect(vars).not.toHaveProperty("npm_config_loglevel")
      expect(vars).not.toHaveProperty("npm_config_audit")
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_PI_VERBOSE_NPM
      else process.env.GH_ROUTER_PI_VERBOSE_NPM = prior
    }
  })

  test("an inherited npm_config_allow_scripts is emptied for the Pi child", () => {
    // npm >= 11.19 throws EALLOWSCRIPTS when allow-scripts arrives from the
    // CLI/env layer of a project-scoped install, which is exactly what Pi's
    // per-boot `npm install <pkg> --prefix <mirror>/npm` is. Emitting `''`
    // (rather than inheriting the value) lets npm fall through to the
    // .npmrc cascade. Measured on npm 11.19.1: with the export present the
    // install fails; with it emptied the same install succeeds.
    const prior = process.env.npm_config_allow_scripts
    process.env.npm_config_allow_scripts = "koffi"
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars.npm_config_allow_scripts).toBe("")
    } finally {
      if (prior === undefined) delete process.env.npm_config_allow_scripts
      else process.env.npm_config_allow_scripts = prior
    }
  })

  test("the allow-scripts neutralization is independent of the verbosity opt-out", () => {
    // GH_ROUTER_PI_VERBOSE_NPM is about log noise, not about whether Pi can
    // install its packages at all - a regression that folded this into the
    // verbosity block would reintroduce a launch-killing failure exactly for
    // operators who asked for stock npm output.
    const prior = process.env.GH_ROUTER_PI_VERBOSE_NPM
    process.env.GH_ROUTER_PI_VERBOSE_NPM = "1"
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars.npm_config_allow_scripts).toBe("")
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_PI_VERBOSE_NPM
      else process.env.GH_ROUTER_PI_VERBOSE_NPM = prior
    }
  })
})

describe("getPiLaunchEnvVars session durability", () => {
  test("the session root is stable across launches and outside the mirror", () => {
    // The mirror is per-launch and removed on shutdown. Pi's default session
    // root lives inside it, which is why a quit used to erase the history and
    // leave `--continue` with nothing to resume.
    const first = getPiLaunchEnvVars("/tmp/mirror-a")
    const second = getPiLaunchEnvVars("/tmp/mirror-b")
    expect(first.PI_CODING_AGENT_SESSION_DIR).toBeDefined()
    expect(second.PI_CODING_AGENT_SESSION_DIR).toBe(first.PI_CODING_AGENT_SESSION_DIR)
    expect(first.PI_CODING_AGENT_SESSION_DIR).toBe(piSessionsDir())
    expect(first.PI_CODING_AGENT_DIR).not.toBe(second.PI_CODING_AGENT_DIR)
    // Same parent as the mirrors, but a sibling: never swept with them.
    expect(first.PI_CODING_AGENT_SESSION_DIR.startsWith("/tmp/mirror")).toBe(false)
  })

  test("a user-set session dir does not leak through the strip", () => {
    // PI_CODING_AGENT_SESSION_DIR is in STRIPPED_PARENT_ENV_KEYS for the same
    // isolation reason PI_CODING_AGENT_DIR is, so the child env value is ours
    // regardless of what the operator exported. `--session-dir` is the
    // per-launch override, and Pi gives it the highest precedence.
    const prior = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = "/tmp/their-sessions"
    try {
      expect(getPiLaunchEnvVars("/tmp/mirror").PI_CODING_AGENT_SESSION_DIR).toBe(piSessionsDir())
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = prior
    }
  })
})

describe("getPiLaunchEnvVars npm registry", () => {
  test("the Pi child resolves through npmjs with no publish-age gate", () => {
    // A corporate feed lags behind npmjs, so the version floor Pi enforces is
    // unreachable there. The router already installs Pi itself through
    // resolvePiRegistry(); this is the same recovery for the `npm install` a
    // model runs inside a session, expressed as child env so nothing is
    // written to the user's .npmrc.
    const priorRegistry = process.env.GH_ROUTER_NPM_REGISTRY
    const priorAge = process.env.npm_config_min_release_age
    delete process.env.GH_ROUTER_NPM_REGISTRY
    process.env.npm_config_min_release_age = "1440"
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars.npm_config_registry).toBe(PI_DEFAULT_REGISTRY)
      // `0` is the env form of `npm config delete min-release-age`: a cooldown
      // window that holds back fresh versions breaks a package whose floor is
      // newer than the window.
      expect(vars.npm_config_min_release_age).toBe("0")
    } finally {
      if (priorRegistry === undefined) delete process.env.GH_ROUTER_NPM_REGISTRY
      else process.env.GH_ROUTER_NPM_REGISTRY = priorRegistry
      if (priorAge === undefined) delete process.env.npm_config_min_release_age
      else process.env.npm_config_min_release_age = priorAge
    }
  })

  test("GH_ROUTER_NPM_REGISTRY is honored and normalized", () => {
    const prior = process.env.GH_ROUTER_NPM_REGISTRY
    try {
      process.env.GH_ROUTER_NPM_REGISTRY = "https://npm.example.internal"
      expect(getPiLaunchEnvVars("/tmp/mirror").npm_config_registry).toBe(
        "https://npm.example.internal/",
      )
      process.env.GH_ROUTER_NPM_REGISTRY = "https://npm.example.internal/"
      expect(getPiLaunchEnvVars("/tmp/mirror").npm_config_registry).toBe(
        "https://npm.example.internal/",
      )
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_NPM_REGISTRY
      else process.env.GH_ROUTER_NPM_REGISTRY = prior
    }
  })

  test("a non-http override degrades to npmjs rather than bricking npm", () => {
    const prior = process.env.GH_ROUTER_NPM_REGISTRY
    process.env.GH_ROUTER_NPM_REGISTRY = "npm.example.internal"
    try {
      expect(getPiLaunchEnvVars("/tmp/mirror").npm_config_registry).toBe(
        PI_DEFAULT_REGISTRY,
      )
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_NPM_REGISTRY
      else process.env.GH_ROUTER_NPM_REGISTRY = prior
    }
  })

  test("the registry is set regardless of the verbosity opt-out", () => {
    // Same reasoning as allow-scripts: verbosity is about log noise. Folding
    // the registry into that block would point an operator who asked for stock
    // npm output back at the feed that cannot serve the install.
    const prior = process.env.GH_ROUTER_PI_VERBOSE_NPM
    process.env.GH_ROUTER_PI_VERBOSE_NPM = "1"
    try {
      const vars = getPiLaunchEnvVars("/tmp/mirror")
      expect(vars).not.toHaveProperty("npm_config_loglevel")
      expect(vars.npm_config_registry).toBe(PI_DEFAULT_REGISTRY)
      expect(vars.npm_config_min_release_age).toBe("0")
    } finally {
      if (prior === undefined) delete process.env.GH_ROUTER_PI_VERBOSE_NPM
      else process.env.GH_ROUTER_PI_VERBOSE_NPM = prior
    }
  })
})

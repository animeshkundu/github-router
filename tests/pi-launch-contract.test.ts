import { describe, expect, test } from "bun:test"
import path from "node:path"

import { collectPiPassthroughArgs, passthroughHasTuiMode, piArgs } from "~/pi"
import { piMirrorDir, piSessionsDir } from "~/lib/pi-paths"
import {
  buildPiAgentFiles,
  buildPiModelsJson,
  buildPiSettingsJson,
  piProfileModelIds,
  type PiCatalogModel,
  type PiProfileId,
} from "~/lib/pi-models-settings"
import { piTierThresholdFor } from "~/lib/pi-tier-windows"

/**
 * Launch contract: cross-cutting invariants over every profile × flag
 * combination the `pi` launcher can emit. These are the "everything
 * just works" assertions — each guards a live-observed failure:
 *
 * - third-party prose reaching Ctrl+O (pi-subagents skills/prompts)
 * - footer fights (statusline packages vs the router-owned AIC footer)
 * - picker offering models with no models.json row (unroutable)
 * - text-only advertisement killing native images
 * - forced-foreground subagents blocking every parallel fan-out
 * - supervisor pings from leaves (noise + cost)
 * - Long-tier pricing leaking in via contextWindow
 */
const PROFILES: ReadonlyArray<PiProfileId> = [
  "cheapest",
  "cheapest2",
  "balanced",
  "balanced2",
]

const VISION_CATALOG: ReadonlyArray<PiCatalogModel> = [
  {
    id: "gpt-6-luna",
    maxContextTokens: 1_050_000,
    maxPromptTokens: 922_000,
    maxOutputTokens: 128_000,
    efforts: ["high", "max"],
    endpoints: ["responses"],
    vision: true,
    maxImageBytes: 3 * 1024 * 1024,
  },
  {
    id: "gpt-5.6-sol",
    maxContextTokens: 500_000,
    maxPromptTokens: 400_000,
    maxOutputTokens: 64_000,
    efforts: ["medium", "high"],
    endpoints: ["responses"],
    vision: true,
    maxImageBytes: 3 * 1024 * 1024,
  },
  {
    id: "grok-4.6",
    maxContextTokens: 500_000,
    maxPromptTokens: 300_000,
    maxOutputTokens: 128_000,
    efforts: ["medium"],
    endpoints: ["responses"],
    vision: false,
  },
  {
    id: "gpt-6.2-sol",
    maxContextTokens: 500_000,
    maxPromptTokens: 400_000,
    maxOutputTokens: 64_000,
    efforts: ["medium", "high"],
    endpoints: ["responses"],
    vision: true,
    maxImageBytes: 3 * 1024 * 1024,
  },
  {
    id: "grok-4.7",
    maxContextTokens: 500_000,
    maxPromptTokens: 300_000,
    maxOutputTokens: 128_000,
    efforts: ["low", "medium", "high", "xhigh"],
    endpoints: ["responses"],
    vision: false,
  },
]

const FLAG_COMBOS = [
  { peers: true, helpers: true, ui: true, searchEnabled: false, browseEnabled: false },
  { peers: true, helpers: true, ui: false, searchEnabled: true, browseEnabled: false },
  { peers: true, helpers: false, ui: false, searchEnabled: false, browseEnabled: true },
  { peers: false, helpers: true, ui: true, searchEnabled: false, browseEnabled: false },
  { peers: false, helpers: false, ui: false, searchEnabled: false, browseEnabled: false },
] as const

describe("pi launch contract: tui mode", () => {
  for (const profileId of PROFILES) {
    for (const flags of FLAG_COMBOS) {
      const tag = `${profileId} peers=${flags.peers} helpers=${flags.helpers} ui=${flags.ui}`
      test(`${tag}: regular default with unaccelerated fullscreen wheel`, () => {
        const settings = buildPiSettingsJson({
          profileId,
          catalog: [...VISION_CATALOG],
          ...flags,
        })
        expect(settings.tuiMode).toBe("regular")
        expect(settings.fullscreenWheelScrollLines).toBe(1)
      })
    }
  }
})

describe("pi launch contract: packages", () => {
  for (const profileId of PROFILES) {
    for (const flags of FLAG_COMBOS) {
      const tag = `${profileId} peers=${flags.peers} helpers=${flags.helpers} ui=${flags.ui}`
      test(`${tag}: third-party prose never reaches Ctrl+O`, () => {
        const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], ...flags })
        for (const entry of settings.packages) {
          if (typeof entry === "string") continue
          // Object-form entries must narrow skills AND prompts: bare
          // strings load everything a package declares.
          expect(entry.skills ?? "absent").toEqual([])
          expect(entry.prompts ?? "absent").toEqual([])
          // Pi matches filter patterns with minimatch against
          // root-relative paths: a `./` prefix matches NOTHING and the
          // resource type silently loads empty (observed live as a
          // missing theme + zero helper extensions).
          for (const values of [
            entry.extensions,
            entry.skills,
            entry.prompts,
            entry.themes,
          ]) {
            for (const v of values ?? []) {
              expect(v.startsWith("./")).toBe(false)
            }
          }
        }
      })

      test(`${tag}: no statusline package fights the router footer`, () => {
        const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], ...flags })
        for (const entry of settings.packages) {
          const source = typeof entry === "string" ? entry : entry.source
          expect(source.toLowerCase()).not.toContain("statusline")
        }
        expect(settings.packages).toContain("local:gh-router-pi")
      })

      test(`${tag}: no ctrl+shift+o shortcut conflict (files picker stays out)`, () => {
        const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], ...flags })
        // extensions/files/index.ts registers ctrl+shift+o (file browser),
        // colliding with pi-claude-code-ui's ctrl+shift+o (extra tool
        // detail). Pi warns and the files binding dies — so it is never
        // wired; Ctrl+Shift+O unambiguously belongs to the UI bundle.
        for (const entry of settings.packages) {
          if (typeof entry === "string") continue
          for (const ext of entry.extensions ?? []) {
            expect(ext).not.toContain("extensions/files/index.ts")
          }
        }
        if (flags.ui) {
          expect(settings.packages).toContain("npm:pi-claude-code-ui")
        }
      })

      test(`${tag}: theme field and theme package agree`, () => {
        const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], ...flags })
        const themePkg = settings.packages.find(
          (p) => typeof p === "object" && p.source === "npm:better-claude-code-ui",
        )
        if (flags.ui) {
          // The terminal's palette, not a pinned CC palette: cc-ui rewrote the
          // old pin to `system` at session_start regardless, so the pin only
          // bought a startup flash. The CC palettes still ship as data.
          expect(settings.theme).toBe("system")
          expect(settings.terminalTheme).toBe(true)
          expect(themePkg).toBeDefined()
          // Themes-only: any code in this package would fight the
          // footer and tool rendering the router already owns.
          expect(themePkg).toMatchObject({ extensions: [], skills: [], prompts: [] })
        } else {
          expect(settings.theme).toBeUndefined()
          expect(themePkg).toBeUndefined()
        }
      })

      test(`${tag}: picker models exactly match models.json rows`, () => {
        const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], ...flags })
        const json = buildPiModelsJson({
          serverUrl: "http://127.0.0.1:8787",
          profileId,
          catalog: [...VISION_CATALOG],
          peers: flags.peers,
        })
        const enabled = new Set(
          settings.enabledModels.map((m) => m.replace(/^gh-router\//, "")),
        )
        const rows = new Set(json.providers["gh-router"].models.map((m) => m.id))
        expect(enabled).toEqual(rows)
        expect(enabled).toEqual(new Set(piProfileModelIds(profileId, { peers: flags.peers })))
      })
    }
  }
})

describe("pi launch contract: vision", () => {
  for (const profileId of PROFILES) {
    test(`${profileId}: vision rows advertise image input + resize budget`, () => {
      const json = buildPiModelsJson({
        serverUrl: "http://127.0.0.1:8787",
        profileId,
        catalog: [...VISION_CATALOG],
      })
      const rows = Object.fromEntries(
        json.providers["gh-router"].models.map((m) => [m.id, m]),
      )
      for (const [id, row] of Object.entries(rows)) {
        const entry = VISION_CATALOG.find((m) => m.id === id)
        if (entry?.vision === false) {
          expect(row.input).toEqual(["text"])
          expect(row.inputLimits).toBeUndefined()
        } else {
          // Fail-open: unknown models advertise image (preflight backstops).
          expect(row.input).toContain("image")
          if (entry?.vision) {
            expect(row.inputLimits?.images?.resize?.maxBytes).toBeGreaterThan(0)
            expect(row.inputLimits?.images?.resize?.maxBytes).toBeLessThanOrEqual(
              4 * 1024 * 1024,
            )
          }
        }
      }
    })
  }
})

describe("pi launch contract: cost ceiling", () => {
  for (const profileId of PROFILES) {
    test(`${profileId}: context windows stay inside cheap tiers, no 1m accounting`, () => {
      const json = buildPiModelsJson({
        serverUrl: "http://127.0.0.1:8787",
        profileId,
        catalog: [...VISION_CATALOG],
      })
      for (const row of json.providers["gh-router"].models) {
        // Tier threshold capped by the catalog total: Long-tier (2x)
        // pricing is structurally unreachable.
        expect(row.contextWindow).toBeLessThanOrEqual(piTierThresholdFor(row.id))
        expect(row.id).not.toContain("[1m]")
        expect(row.maxTokens).toBeGreaterThanOrEqual(16)
      }
      const settings = buildPiSettingsJson({ profileId, catalog: [...VISION_CATALOG], searchEnabled: false, browseEnabled: false })
      expect(settings.compaction.enabled).toBe(true)
      expect(JSON.stringify(settings)).not.toContain("[1m]")
    })
  }
})

describe("pi launch contract: sessions survive a quit", () => {
  test("the session root is a sibling of the mirror, never inside it", () => {
    // The mirror is per-launch and removed on shutdown, so anything under it
    // is history the user loses. Pi's own default root is `<agent dir>/
    // sessions`, which is exactly why quitting used to erase every transcript
    // and leave `--continue` with nothing to resume.
    const root = piSessionsDir()
    const mirror = piMirrorDir()
    expect(root).not.toBe(mirror)
    expect(path.relative(mirror, root).startsWith("..")).toBe(true)
    // Siblings under the app dir: `pi-sessions` next to the `pi-mirrors` root,
    // so the mirror sweep never walks into the history.
    expect(path.dirname(root)).toBe(path.dirname(path.dirname(mirror)))
  })

  test("--fullscreen is a router flag, not a passthrough", () => {
    // Pi does not define --fullscreen. We consume it and translate it to
    // --tui-mode fullscreen only when the caller did not pass an explicit
    // mode; explicit Pi flags always win over the router shortcut.
    expect(piArgs["fullscreen"]).toMatchObject({ type: "boolean", default: false })
    expect(collectPiPassthroughArgs(["--fullscreen"], piArgs)).toEqual([])
    expect(collectPiPassthroughArgs(["--", "--fullscreen"], piArgs)).toEqual([
      "--fullscreen",
    ])
    expect(passthroughHasTuiMode(["--fullscreen"])).toBe(false)
    expect(passthroughHasTuiMode(["--tui-mode", "regular"])).toBe(true)
    expect(passthroughHasTuiMode(["--tui-mode=fullscreen"])).toBe(true)
    expect(passthroughHasTuiMode(["--tui-mode=bad"])).toBe(false)
    // After `--` everything is verbatim Pi input; it must not suppress the
    // router shortcut by being mistaken for the router's own mode choice.
    expect(passthroughHasTuiMode(["--", "--tui-mode", "regular"])).toBe(false)
    expect(collectPiPassthroughArgs(["--", "--tui-mode", "regular"], piArgs)).toEqual([
      "--tui-mode",
      "regular",
    ])
  })

  test("resume flags are forwarded untouched", () => {
    // The flag plumbing was never the bug, so it must not become one: none of
    // these are declared in piArgs, and declaring one later would swallow the
    // value and silently turn `--resume <id>` into a router flag.
    expect(collectPiPassthroughArgs(["--continue"], piArgs)).toEqual(["--continue"])
    expect(collectPiPassthroughArgs(["-c"], piArgs)).toEqual(["-c"])
    expect(collectPiPassthroughArgs(["--resume"], piArgs)).toEqual(["--resume"])
    expect(collectPiPassthroughArgs(["--resume", "abc123"], piArgs)).toEqual([
      "--resume",
      "abc123",
    ])
    expect(collectPiPassthroughArgs(["--session-dir", "/tmp/s"], piArgs)).toEqual([
      "--session-dir",
      "/tmp/s",
    ])
    expect(collectPiPassthroughArgs(["--fork", "abc123"], piArgs)).toEqual([
      "--fork",
      "abc123",
    ])
  })

  test("--foreign is a router flag, not a passthrough", () => {
    // It configures the mirror, so Pi must never see it: a forwarded
    // `--foreign` would be an unknown-option error at launch.
    expect(piArgs["foreign"]).toMatchObject({ type: "boolean", default: false })
    expect(collectPiPassthroughArgs(["--foreign"], piArgs)).toEqual([])
    // ...but a literal `--` still hands it to Pi (the escape hatch for a
    // future Pi option of the same name). The separator itself is consumed.
    expect(collectPiPassthroughArgs(["--", "--foreign"], piArgs)).toEqual(["--foreign"])
  })

  test("the declared flags still stay with the router", () => {
    // The mirror-image assertion: a passthrough that forwarded everything
    // would hand `-m` to Pi and lose the profile resolution.
    expect(collectPiPassthroughArgs(["-m", "balanced2"], piArgs)).toEqual([])
    expect(collectPiPassthroughArgs(["--no-ui"], piArgs)).toEqual([])
    expect(collectPiPassthroughArgs(["-m", "cheapest2", "--continue"], piArgs)).toEqual([
      "--continue",
    ])
  })
})

describe("pi launch contract: agent files", () => {
  for (const profileId of PROFILES) {
    test(`${profileId}: background-by-default nesting, honest tools, bare lists`, () => {
      const files = buildPiAgentFiles(profileId)
      for (const content of Object.values(files)) {
        // No `async` key: omission inherits pi-subagents' `asyncByDefault`
        // (true), which is what lets a fan-out run in parallel. A per-call
        // `async: false` is still available when the parent must block.
        expect(content).not.toContain("async:")
        // Bracket form misparses in splitters; bare form everywhere.
        expect(content).not.toMatch(/^(tools|aliases|allowedAgents): \[/m)
        // No file bindings: handoff is inline prose, runs stay clean.
        expect(content).not.toContain("output:")
        expect(content).not.toContain("defaultReads:")
        expect(content).not.toContain("defaultProgress:")
        // Pinned provider on every delegation edge (cost control).
        expect(content).toContain("model: gh-router/")
      }
      // contact_supervisor is a blocked-writer escalation channel: only
      // the single writer thread may page the supervisor.
      for (const [agentRel, agentContent] of Object.entries(files)) {
        if (agentRel === "agents/general-purpose.md") {
          expect(agentContent).toContain("contact_supervisor")
          expect(agentContent).toContain("allowNestedSubagents: true")
        } else {
          expect(agentContent).not.toContain("contact_supervisor")
        }
      }
      // allowedAgents never dangles without its nesting grant.
      for (const content of Object.values(files)) {
        if (content.includes("allowedAgents:")) {
          expect(content).toContain("allowNestedSubagents: true")
          expect(content).toMatch(/tools: .*\bsubagent\b/)
        }
      }
    })
  }
})

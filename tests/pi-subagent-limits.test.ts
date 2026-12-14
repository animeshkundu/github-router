import { readFileSync } from "node:fs"

import { describe, expect, test } from "bun:test"

import {
  PI_SUBAGENT_CONFIG_PATH,
  PI_SUBAGENT_DEADLINE_FRONTMATTER,
  PI_SUBAGENT_DEFAULT_TIMEOUT_MS,
  buildPiSubagentConfig,
  buildPiSubagentEnvVars,
} from "~/lib/pi-subagent-limits"
import { buildPiAgentFiles } from "~/lib/pi-models-settings"

describe("pi-subagents generated run deadline", () => {
  test("no existing config yields just the 3h deadline", () => {
    expect(buildPiSubagentConfig()).toEqual({ timeoutMs: 10800000 })
    expect(buildPiSubagentConfig(undefined)).toEqual({ timeoutMs: 10800000 })
  })

  test("unrelated user keys survive the merge", () => {
    expect(
      buildPiSubagentConfig({
        asyncByDefault: false,
        waitTool: { name: "x" },
      }),
    ).toEqual({
      asyncByDefault: false,
      waitTool: { name: "x" },
      timeoutMs: 10800000,
    })
  })

  test("our deadline wins over an existing timeoutMs", () => {
    expect(buildPiSubagentConfig({ timeoutMs: 1_800_000 })).toEqual({
      timeoutMs: 10800000,
    })
  })

  test("garbage existing values are ignored", () => {
    for (const garbage of [null, [], "str", 42]) {
      expect(buildPiSubagentConfig(garbage)).toEqual({ timeoutMs: 10800000 })
    }
  })

  test("the value passes pi-subagents' own validator semantics", () => {
    // resolveConfigDefaultTimeoutMs accepts only a positive integer at or
    // below 2147483647; invalid values are silently ignored and the built-in
    // 30-minute deadline wins. Pin the rule, not just the constant's value.
    expect(
      Number.isInteger(PI_SUBAGENT_DEFAULT_TIMEOUT_MS)
      && PI_SUBAGENT_DEFAULT_TIMEOUT_MS > 0
      && PI_SUBAGENT_DEFAULT_TIMEOUT_MS <= 2147483647,
    ).toBe(true)
  })

  test("the config path is not auto-discovered as an extension", () => {
    // discoverExtensionsInDir only takes a file named index.ts/index.js (or a
    // dir containing one); a config-only directory is skipped.
    expect(PI_SUBAGENT_CONFIG_PATH.endsWith("index.ts")).toBe(false)
    expect(PI_SUBAGENT_CONFIG_PATH.endsWith("index.js")).toBe(false)
    expect(PI_SUBAGENT_CONFIG_PATH).toBe("extensions/subagent/config.json")
  })

  test("the same deadline rides every agent frontmatter, verbatim", () => {
    // The config file does NOT reach the runner children of an async composite:
    // `buildAsyncRunnerSteps` resolves `a.defaultTimeoutMs ?? 30m` and never
    // reads the config default. The frontmatter is the only seam for them, so
    // every generated agent must carry it and it must be the same number.
    expect(PI_SUBAGENT_DEADLINE_FRONTMATTER).toBe(`timeoutMs: ${PI_SUBAGENT_DEFAULT_TIMEOUT_MS}`)
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "local", "local2"] as const) {
      for (const [, content] of Object.entries(buildPiAgentFiles(profileId))) {
        expect(content).toContain(`\n${PI_SUBAGENT_DEADLINE_FRONTMATTER}\n`)
      }
      // Peers-off still writes agents (a --no-peers launch writes none); the
      // grant is orthogonal to the deadline, so pin it independent of search.
      for (const [, content] of Object.entries(buildPiAgentFiles(profileId, { searchTools: false }))) {
        expect(content).toContain(`\n${PI_SUBAGENT_DEADLINE_FRONTMATTER}\n`)
      }
    }
  })

  test("the frontmatter line is valid for pi-subagents' frontmatter parser", () => {
    // agents.js parses `Number(frontmatter.timeoutMs)` and THROWS on a
    // non-positive-integer, which would fail the whole launch rather than
    // quietly reverting to 30 minutes. Pin the parsed value, not the text.
    const parsed = Number(PI_SUBAGENT_DEADLINE_FRONTMATTER.replace("timeoutMs: ", ""))
    expect(Number.isInteger(parsed)).toBe(true)
    expect(parsed).toBe(PI_SUBAGENT_DEFAULT_TIMEOUT_MS)
  })

  test("the generated frontmatter parses the way pi-subagents reads it", () => {
    // pi-subagents does NOT use a YAML parser: `parseFrontmatter`
    // (src/agents/frontmatter.js:113) is a flat scan whose only rule is
    // `^([\w-]+):\s*(.*)$` with the value trimmed, and `agents.js:2014` then
    // does `Number(frontmatter.timeoutMs)` and THROWS unless it is a positive
    // integer. That is why an unquoted colon in `description:` is legal here
    // and why a bare-string mistake in the deadline would break the whole
    // launch instead of quietly reverting to 30 minutes. Mirror both rules.
    const files = buildPiAgentFiles("local", { searchTools: true })
    expect(Object.keys(files).length).toBeGreaterThan(0)
    for (const [, content] of Object.entries(files)) {
      const frontmatter = content.split("\n---")[0]
      expect(frontmatter.startsWith("---")).toBe(true)
      const fields: Record<string, string> = {}
      for (const line of frontmatter.split("\n")) {
        const match = line.match(/^([\w-]+):\s*(.*)$/)
        if (match) fields[match[1]!] = match[2]!.trim()
      }
      expect(fields.timeoutMs).toBe(String(PI_SUBAGENT_DEFAULT_TIMEOUT_MS))
      const parsed = Number(fields.timeoutMs)
      expect(Number.isInteger(parsed)).toBe(true)
      expect(parsed).toBe(PI_SUBAGENT_DEFAULT_TIMEOUT_MS)
    }
  })

  test("the launcher raises the per-run child admission cap", () => {
    // pi-subagents admits 64 logical children per top-level run tree and then
    // fails the dispatch with RunFanoutLimitError. A long lead run fans out
    // past that, so the launcher lifts it. Asserted on the exported builder, not
    // on launcher source text: the previous pin matched a string, so it passed
    // even when the value was never wired anywhere. A missing key is now a real
    // failure.
    const env = buildPiSubagentEnvVars()
    expect(env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN).toBe("1000000")
    // pi-subagents parses it with the same positive-integer rule the config
    // default uses; a non-numeric or zero value would be silently ignored and
    // the 64 ceiling would come back.
    const parsed = Number(env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN)
    expect(Number.isInteger(parsed)).toBe(true)
    expect(parsed).toBeGreaterThan(64)
    // Depth must stay 3: balanced nests lead -> General-Purpose -> reviewer ->
    // Explore, and the built-in guard is 2.
    expect(env.PI_SUBAGENT_MAX_DEPTH).toBe("3")
  })

  test("the launcher actually spreads those env vars into the child", () => {
    // The value lives in one exported object; this checks the launcher consumes
    // it rather than growing its own copy again (the defect the string pin hid).
    const launcher = readFileSync(new URL("../src/pi.ts", import.meta.url), "utf8")
      .replace(/\s+/g, " ")
    expect(launcher).toContain("...buildPiSubagentEnvVars(),")
    expect(launcher).not.toContain('PI_SUBAGENT_MAX_SPAWNS_PER_RUN: "1000000"')
  })

  test("the launcher writes the merged config at that path", () => {
    // Style of the source-read pins in pi-gating.test.ts: flatten whitespace
    // so deleting the write while keeping the constant cannot keep this green.
    const launcher = readFileSync(new URL("../src/pi.ts", import.meta.url), "utf8")
      .replace(/\s+/g, " ")
    expect(launcher).toContain(
      "subagentConfigPath = path.join(mirror, PI_SUBAGENT_CONFIG_PATH)",
    )
    expect(launcher).toContain(
      "buildPiSubagentConfig(existingSubagentConfig)",
    )
    expect(launcher).toContain("writeJsonFile( subagentConfigPath,")
  })
})

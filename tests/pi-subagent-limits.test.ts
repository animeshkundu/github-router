import { readFileSync } from "node:fs"

import { describe, expect, test } from "bun:test"

import {
  buildPiSubagentConfig,
  PI_SUBAGENT_CONFIG_PATH,
  PI_SUBAGENT_DEFAULT_TIMEOUT_MS,
} from "~/lib/pi-subagent-limits"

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

  test("the launcher raises the per-run child admission cap", () => {
    // pi-subagents admits 64 logical children per top-level run tree and then
    // fails the dispatch with RunFanoutLimitError. A long lead run fans out
    // past that, so the launcher lifts it. Read from source, whitespace
    // flattened, so deleting the env line cannot keep this green.
    const launcher = readFileSync(new URL("../src/pi.ts", import.meta.url), "utf8")
      .replace(/\s+/g, " ")
    expect(launcher).toContain('PI_SUBAGENT_MAX_SPAWNS_PER_RUN: "1000000",')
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

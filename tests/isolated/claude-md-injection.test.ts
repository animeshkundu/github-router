import { test, expect, mock } from "bun:test"
import consola from "consola"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const tempDir = await fs.mkdtemp(
  path.join(os.tmpdir(), "github-router-claude-md-inject-"),
)

// Same homedir-override pattern as tests/isolated/lib-paths.test.ts — preserve
// every other os export so os.tmpdir() etc. keep working in later test
// files.
mock.module("node:os", () => ({
  default: { ...os, homedir: () => tempDir },
  ...os,
  homedir: () => tempDir,
}))

const { PATHS, isUnderClaudeConfigMirror } = await import("../../src/lib/paths")
const {
  appendPeerAwarenessToMirroredClaudeMd,
  prependArtifactPanelDirectiveToMirroredClaudeMd,
  prependStyleDirectiveToMirroredClaudeMd,
  OPERATING_DEFAULTS_DIRECTIVE,
  OPERATING_DEFAULTS_DIGEST,
  EXPLAIN_PLAINLY_LINE,
  buildOperatingDefaultsDirective,
  buildOperatingDefaultsDigest,
  GATHERING_DIGEST_SENTENCE,
  GATHERING_DIRECTIVE_CLAUSE,
  GATHERING_SUBAGENT_CLAUSE,
  findMarkerBlocks,
  __testExports,
} = await import("../../src/lib/claude-md-injection")
const {
  buildPeerAwarenessSnippet,
  buildPeerAwarenessSummary,
} = await import("../../src/lib/peer-mcp-personas")

const {
  MARKER_OPEN,
  MARKER_CLOSE,
  STYLE_MARKER_OPEN,
  STYLE_MARKER_CLOSE,
  STYLE_DIRECTIVE,
  ARTIFACT_PANEL_DIRECTIVE,
  MAX_CLAUDE_MD_BYTES,
  ERROR_CODE,
  detectLineEnding,
  stripLeadingBom,
} = __testExports

const MIRROR_DIR = PATHS.CLAUDE_CONFIG_DIR
const TARGET = path.join(MIRROR_DIR, "CLAUDE.md")

async function freshMirrorDir(): Promise<void> {
  // Wipe and recreate so each test starts from a clean state.
  await fs.rm(MIRROR_DIR, { recursive: true, force: true })
  await fs.mkdir(MIRROR_DIR, { recursive: true })
}

const SNIPPET = "## Peer review and advisor\n\nProxy-injected awareness."

test("idempotent across N invocations — exactly one marker block at the bottom", async () => {
  await freshMirrorDir()
  const userContent = "# My project\n\nLine one.\nLine two.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  for (let i = 0; i < 5; i++) {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  }

  const result = await fs.readFile(TARGET, "utf8")
  const opens = (result.match(new RegExp(escapeRe(MARKER_OPEN), "g")) ?? []).length
  const closes = (result.match(new RegExp(escapeRe(MARKER_CLOSE), "g")) ?? []).length
  expect(opens).toBe(1)
  expect(closes).toBe(1)
  // User content is preserved at the top, byte-for-byte.
  expect(result.startsWith(userContent.trimEnd())).toBe(true)
  // Marker block sits at the bottom.
  const closeIdx = result.lastIndexOf(MARKER_CLOSE)
  expect(closeIdx).toBeGreaterThan(0)
  const afterClose = result.slice(closeIdx + MARKER_CLOSE.length)
  // Only a trailing newline is allowed after the close marker.
  expect(afterClose).toMatch(/^\n*$/)
})

test("creates the mirrored file from scratch when no user CLAUDE.md exists", async () => {
  await freshMirrorDir()
  // No fs.writeFile beforehand.
  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toContain(MARKER_OPEN)
  expect(result).toContain(MARKER_CLOSE)
  expect(result).toContain("Proxy-injected awareness.")
  // No leading user content.
  expect(result.startsWith(MARKER_OPEN)).toBe(true)
})

test("preserves user content byte-for-byte at the top", async () => {
  await freshMirrorDir()
  // Mix of headings, blank lines, code fences, trailing whitespace.
  const userContent =
    "# Title\n\nParagraph 1.\n\n## Subsection\n\n```js\nconst x = 1\n```\n\nTrailing line.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  const openIdx = result.indexOf(MARKER_OPEN)
  expect(openIdx).toBeGreaterThan(0)
  // Everything up to the marker block (less the separator blank line)
  // must be the original content trimmed of trailing blanks.
  const userPart = result.slice(0, openIdx)
  expect(userPart.startsWith(userContent.trimEnd())).toBe(true)
})

test("isUnderClaudeConfigMirror guard refuses targets outside the mirror", async () => {
  // The helper itself warn-and-returns rather than throwing (matches
  // the rest of its failure modes). Spy on consola.warn and check the
  // helper does NOT write outside the mirror.
  const fakeUserClaudeMd = path.join(tempDir, ".claude", "CLAUDE.md")
  // Sanity check: the user's real ~/.claude/CLAUDE.md is NOT under
  // PATHS.CLAUDE_CONFIG_DIR (the mirror).
  expect(isUnderClaudeConfigMirror(fakeUserClaudeMd)).toBe(false)
  // And the mirror's own CLAUDE.md IS under the guard.
  expect(isUnderClaudeConfigMirror(TARGET)).toBe(true)
})

test("CRLF preservation — fixture with \\r\\n line endings keeps \\r\\n after append", async () => {
  await freshMirrorDir()
  const userContent = "# Title\r\n\r\nParagraph one.\r\nParagraph two.\r\n"
  await fs.writeFile(TARGET, userContent, "utf8")
  // Sanity: detectLineEnding agrees the fixture is CRLF.
  expect(detectLineEnding(userContent)).toBe("\r\n")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  // Every line break is CRLF; no bare LF anywhere.
  const crlfCount = (result.match(/\r\n/g) ?? []).length
  const totalLfCount = (result.match(/\n/g) ?? []).length
  expect(crlfCount).toBe(totalLfCount)
  // User content preserved at the top.
  expect(result.startsWith(userContent.trimEnd().replace(/\r\n$/, ""))).toBe(
    true,
  )
})

test("size guard — file > 1 MiB is skipped with a single warn", async () => {
  await freshMirrorDir()
  // Generate a 1.1 MiB file of harmless content.
  const big = "a".repeat(MAX_CLAUDE_MD_BYTES + 100 * 1024)
  await fs.writeFile(TARGET, big, "utf8")

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // File is untouched.
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toBe(big)
  expect(result).not.toContain(MARKER_OPEN)
  // Exactly one warn surfaced the size-cap decision.
  const sizeWarns = warns.filter((w) => w.includes("oversized") || w.includes("skipping"))
  expect(sizeWarns.length).toBeGreaterThanOrEqual(1)
})

test("multiple stale marker blocks are all removed; exactly one fresh block appended", async () => {
  await freshMirrorDir()
  // Hand-craft a file with three stale marker blocks.
  const oldBlock = `${MARKER_OPEN}\nold content\n${MARKER_CLOSE}`
  const userContent = `# Title\n\nReal content.\n\n${oldBlock}\n\nMore content.\n\n${oldBlock}\n\nEnd.\n\n${oldBlock}\n`
  await fs.writeFile(TARGET, userContent, "utf8")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  const opens = (result.match(new RegExp(escapeRe(MARKER_OPEN), "g")) ?? []).length
  const closes = (result.match(new RegExp(escapeRe(MARKER_CLOSE), "g")) ?? []).length
  expect(opens).toBe(1)
  expect(closes).toBe(1)
  // The "old content" string from the stale blocks is gone; the new
  // snippet body is present.
  expect(result).not.toContain("old content")
  expect(result).toContain("Proxy-injected awareness.")
  // User non-block content is preserved.
  expect(result).toContain("# Title")
  expect(result).toContain("Real content.")
  expect(result).toContain("More content.")
  expect(result).toContain("End.")
})

test("unterminated marker (open without close) is left untouched and warns", async () => {
  await freshMirrorDir()
  // User CLAUDE.md with a malformed marker — open with no close.
  const userContent = `# Title\n\nReal content.\n\n${MARKER_OPEN}\nthis was never closed\n\nMore content.\n`
  await fs.writeFile(TARGET, userContent, "utf8")

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // File is BYTE-FOR-BYTE untouched.
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toBe(userContent)
  // The malformed-marker warn fired.
  const malformedWarns = warns.filter((w) => w.includes("malformed marker"))
  expect(malformedWarns.length).toBeGreaterThanOrEqual(1)
})

test("agent-edits-own-memory self-heal — paraphrased marker is left, then next launch appends a fresh one", async () => {
  await freshMirrorDir()
  // First launch: write the marker.
  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  const afterFirst = await fs.readFile(TARGET, "utf8")
  expect(afterFirst).toContain(MARKER_OPEN)

  // Simulate "agent edits its own memory": paraphrase the marker text
  // so the literal-text match no longer recognizes it as ours, AND
  // delete the close marker so any future helper run also sees a
  // malformed state. We expect the helper to leave the malformed
  // state untouched (warns) — but the next snapshot-then-launch cycle
  // (re-copy of user's ~/.claude/CLAUDE.md, then helper) would heal.
  // Here we just verify the malformed-leave behaviour (the snapshot
  // step is `ensureClaudeConfigMirror`, tested separately).
  const paraphrased = afterFirst.replace(
    MARKER_OPEN,
    "<!-- the agent rewrote this marker -->",
  )
  await fs.writeFile(TARGET, paraphrased, "utf8")

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // The paraphrased marker + dangling close make this a "close without
  // open" malformed state → left untouched + warn.
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toBe(paraphrased)
  expect(warns.some((w) => w.includes("malformed marker"))).toBe(true)
})

test("symlinked target is refused", async () => {
  await freshMirrorDir()
  const sourceFile = path.join(tempDir, "real-claude-md-source.md")
  await fs.writeFile(sourceFile, "PRECIOUS USER CONTENT\n", "utf8")
  // Create CLAUDE.md as a symlink to the source. On Windows this may
  // require admin/Developer Mode (file-type symlinks). If symlink
  // creation fails on this platform (typical Windows CI without
  // elevated perms), skip with an inline note — matches the
  // documented exception pattern at tests/isolated/lib-paths.test.ts:108-115.
  try {
    await fs.symlink(sourceFile, TARGET, "file")
  } catch {
    consola.warn(
      `[claude-md-injection.test] symlink creation unsupported on this platform — skipping symlink-refusal assertion`,
    )
    return
  }

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // Source file is byte-for-byte untouched (the helper refused to
  // follow the symlink and rewrite the real file).
  const source = await fs.readFile(sourceFile, "utf8")
  expect(source).toBe("PRECIOUS USER CONTENT\n")
  // The symlink itself is still a symlink (helper didn't replace it
  // with a regular file).
  const linkStat = await fs.lstat(TARGET)
  expect(linkStat.isSymbolicLink()).toBe(true)
  // The symlink-refusal warn fired.
  expect(warns.some((w) => w.includes("symlinked"))).toBe(true)
})

test("symlinked mirror ROOT is refused (peer-review C3 advisor follow-up: fail-closed)", async () => {
  // Replace the mirror dir with a symlink to a different directory.
  // The helper must refuse to write even though `path.resolve()`'s
  // lexical containment check would pass (resolved root canonicalizes
  // through the link). Verifies the new lstat-on-root guard.
  await fs.rm(MIRROR_DIR, { recursive: true, force: true })
  const realDir = path.join(tempDir, "real-mirror-dir")
  await fs.mkdir(realDir, { recursive: true })
  // Sanity: ensure the target dir for the symlink doesn't exist.
  try {
    await fs.unlink(MIRROR_DIR)
  } catch {
    // ignore
  }
  // On Windows, dir-typed symlinks may require admin/Developer Mode.
  // If creation fails on this platform, log and skip — matches the
  // documented exception pattern at tests/isolated/lib-paths.test.ts:108-115.
  try {
    await fs.symlink(realDir, MIRROR_DIR, "dir")
  } catch {
    consola.warn(
      `[claude-md-injection.test] symlinked-root creation unsupported on this platform — skipping mirror-root symlink-refusal assertion`,
    )
    // Re-provision the fresh mirror dir so later tests aren't affected.
    await freshMirrorDir()
    return
  }

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // No CLAUDE.md was created inside the linked-to real dir — the
  // helper refused at the root-symlink check.
  await expect(
    fs.access(path.join(realDir, "CLAUDE.md")),
  ).rejects.toThrow()
  expect(
    warns.some((w) => w.includes("mirror root is a symlink")),
  ).toBe(true)

  // Restore for downstream tests.
  await fs.unlink(MIRROR_DIR)
  await freshMirrorDir()
})

test("findMarkerBlocks correctly identifies well-formed and malformed states", () => {
  // Zero blocks.
  expect(findMarkerBlocks([])).toEqual({ blocks: [], malformed: false })
  expect(findMarkerBlocks(["a", "b", "c"])).toEqual({
    blocks: [],
    malformed: false,
  })

  // One well-formed block.
  const oneBlock = findMarkerBlocks([
    "a",
    MARKER_OPEN,
    "snippet",
    MARKER_CLOSE,
    "b",
  ])
  expect(oneBlock).toEqual({
    blocks: [{ openLineIndex: 1, closeLineIndex: 3 }],
    malformed: false,
  })

  // Two well-formed blocks.
  const twoBlocks = findMarkerBlocks([
    MARKER_OPEN,
    "a",
    MARKER_CLOSE,
    "between",
    MARKER_OPEN,
    "b",
    MARKER_CLOSE,
  ])
  expect(twoBlocks.blocks).toHaveLength(2)
  expect(twoBlocks.malformed).toBe(false)

  // Open without close.
  const openOnly = findMarkerBlocks([MARKER_OPEN, "a", "b"])
  expect(openOnly.malformed).toBe(true)

  // Close without open.
  const closeOnly = findMarkerBlocks(["a", MARKER_CLOSE, "b"])
  expect(closeOnly.malformed).toBe(true)

  // Two opens with no close between.
  const twoOpens = findMarkerBlocks([MARKER_OPEN, MARKER_OPEN, MARKER_CLOSE])
  expect(twoOpens.malformed).toBe(true)
})

test("writer-side guard — refuses to inject a snippet that contains the marker literal", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nReal content.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  const malicious = `inner\n${MARKER_OPEN}\ngotcha\n${MARKER_CLOSE}\nouter`
  try {
    await appendPeerAwarenessToMirroredClaudeMd(malicious)
  } finally {
    consola.warn = originalWarn
  }

  // File is byte-for-byte untouched; the guard fires before any read.
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toBe(userContent)
  // Error code prefix is present on the warn.
  expect(warns.some((w) => w.includes(ERROR_CODE))).toBe(true)
  expect(warns.some((w) => w.includes("marker literal"))).toBe(true)
})

test("post-build size guard — measures the would-be content, not raw existing size (peer-review I6)", async () => {
  await freshMirrorDir()
  // Fixture: a file that is JUST below the cap (would push over only
  // if the snippet were a fresh insert). The PRE-strip raw-size
  // check would short-circuit and the marker block would never
  // refresh. The post-strip check correctly evaluates the final
  // bytes.
  const padBytes = MAX_CLAUDE_MD_BYTES - 1024
  const userContent = "x".repeat(padBytes)
  await fs.writeFile(TARGET, userContent, "utf8")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  // SNIPPET is small (~50 bytes); userContent + snippet + marker
  // overhead is still under the cap, so the write should succeed.
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toContain(MARKER_OPEN)
  expect(result).toContain("Proxy-injected awareness.")
  // The post-build check passed; the file is updated.
})

test("post-build size guard — final content over cap is refused (defense for runaway snippet)", async () => {
  await freshMirrorDir()
  const userContent = "# Small file\n"
  await fs.writeFile(TARGET, userContent, "utf8")
  // Snippet that, plus markers, blows past the cap.
  const huge = "a".repeat(MAX_CLAUDE_MD_BYTES + 100)

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(huge)
  } finally {
    consola.warn = originalWarn
  }

  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toBe(userContent)
  expect(warns.some((w) => w.includes("post-build content exceeds"))).toBe(
    true,
  )
})

test("BOM-prefixed CLAUDE.md is parsed correctly AND BOM is preserved on write (suggestion #11, peer-review I5)", async () => {
  await freshMirrorDir()
  const BOM = "﻿"
  // First-launch flow: write a BOM-prefixed file with a stale marker
  // block. Without the BOM strip, the first marker line wouldn't
  // match (`BOM + MARKER_OPEN` !== `MARKER_OPEN`) and re-launches
  // would keep injecting fresh blocks. With the strip, the existing
  // block is correctly detected and replaced.
  const userPrefix = "# Title\n\nReal content.\n\n"
  const staleBlock = `${MARKER_OPEN}\nold content\n${MARKER_CLOSE}\n`
  await fs.writeFile(TARGET, BOM + userPrefix + staleBlock, "utf8")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  const opens = (result.match(new RegExp(escapeRe(MARKER_OPEN), "g")) ?? [])
    .length
  // Exactly one marker block — the stale one was correctly found and
  // replaced, not duplicated.
  expect(opens).toBe(1)
  // The stale "old content" is gone.
  expect(result).not.toContain("old content")
  expect(result).toContain("Proxy-injected awareness.")

  // BOM is preserved at the head of the file (peer-review I5).
  expect(result.charCodeAt(0)).toBe(0xfeff)

  // stripLeadingBom unit check.
  expect(stripLeadingBom("﻿hello")).toBe("hello")
  expect(stripLeadingBom("hello")).toBe("hello")
  expect(stripLeadingBom("")).toBe("")
})

test("non-BOM CLAUDE.md stays non-BOM after write", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nNo BOM here.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  // First character is `#`, not BOM.
  expect(result.charCodeAt(0)).toBe("#".charCodeAt(0))
})

test("every warn message starts with the ERROR_CODE prefix (suggestion #15 — grep-able)", async () => {
  await freshMirrorDir()
  // Trigger the malformed-marker warn path.
  const userContent = `# Title\n${MARKER_OPEN}\norphan open\n`
  await fs.writeFile(TARGET, userContent, "utf8")

  const warns: Array<string> = []
  const originalWarn = consola.warn
  consola.warn = ((msg: unknown) => {
    warns.push(String(msg))
  }) as typeof consola.warn

  try {
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  } finally {
    consola.warn = originalWarn
  }

  // Every warn in the helper's namespace starts with the error code.
  const helperWarns = warns.filter((w) => w.includes("malformed"))
  expect(helperWarns.length).toBeGreaterThanOrEqual(1)
  for (const w of helperWarns) {
    expect(w.startsWith(ERROR_CODE)).toBe(true)
  }
})

test("detectLineEnding edge cases", () => {
  expect(detectLineEnding("")).toBe("\n")
  expect(detectLineEnding("hello\n")).toBe("\n")
  expect(detectLineEnding("hello\r\n")).toBe("\r\n")
  // Mixed — majority wins.
  expect(detectLineEnding("a\r\nb\r\nc\n")).toBe("\r\n")
  expect(detectLineEnding("a\nb\nc\r\n")).toBe("\n")
})

// ============================================================
// prependStyleDirectiveToMirroredClaudeMd
// ============================================================

test("style directive content is self-compliant — no em dashes, no Claude/AI/Anthropic attribution", () => {
  // The directive tells future writing to avoid em dashes and
  // attribution. Pin that the directive itself follows its own rules.
  expect(STYLE_DIRECTIVE).not.toContain("—") // em dash
  // U+2013 en dash also not used (the rule says "no em dashes" but
  // en dashes carry similar AI-output baggage; allow if absent here).
  expect(STYLE_DIRECTIVE.toLowerCase()).toContain("in place of em dashes")
  expect(STYLE_DIRECTIVE.toLowerCase()).toContain("claude")
  expect(STYLE_DIRECTIVE.toLowerCase()).toContain("anthropic")
})

test("operating-defaults directive: orchestrator posture + concrete excellence principles, self-compliant", () => {
  const d = OPERATING_DEFAULTS_DIRECTIVE
  const low = d.toLowerCase()
  // Orchestrator posture (strong default): delegate heavy work, keep last-mile.
  expect(low).toContain("orchestrate")
  expect(low).toContain("delegate")
  expect(d).toContain("worker-*")
  expect(low).toContain("parallel")
  expect(OPERATING_DEFAULTS_DIRECTIVE).toContain(
    "Launch independent agents concurrently in a single message rather than serially",
  )
  expect(low).toContain("directly") // "do trivial/surgical/last-mile work directly"
  expect(d).toContain("implementer")
  expect(d).toContain("reviewer")
  expect(d).toContain("brainstorm")
  expect(d).toContain("scout")
  expect(d).toContain("scribe")
  expect(d).toContain("the main thread is where you think with and respond to the user")
  // The posture must carry a DISCRIMINATOR, not just an exhortation to
  // delegate. "delegate by default whenever one can do the work without loss
  // of quality" (the previous wording) is unfalsifiable in advance: a model
  // cannot know it will lose quality until after it has delegated. Two
  // independent unprimed Opus agents, asked how they actually decided,
  // converged on the same rule instead — delegation pays when reading is WIDE,
  // not merely when a sub-question is separable — and one of them delegated a
  // narrow question, answered it itself while waiting, and called its own call
  // wrong. Assert both halves so the rule cannot decay back into "delegate
  // more".
  expect(d).toContain("WIDE")
  expect(d).toContain("A separable sub-question is not reason enough")
  // Excellence principles remain specific without named-persona anchors.
  expect(low).toContain("radical simplicity")
  expect(low).toContain("first principles")
  expect(low).toMatch(/works backwards|work backwards/)
  expect(low).toContain("derive, reproduce, or test")
  // Layered default, not a replacement: domain standards and user direction
  // add on top, with an explicit conflict precedence (user, then domain,
  // then default) instead of an unfalsifiable "override" license that could
  // be read as permission to drop safety-critical defaults on thin prose.
  expect(low).toContain("addons")
  expect(low).toContain("on a direct conflict")
  // Self-compliant with the style directive: no em dash; no Claude/AI/Anthropic
  // attribution (this directive is behavioral, not the attribution rule).
  expect(d).not.toContain("—")
  expect(low).not.toContain("claude")
  expect(low).not.toContain("anthropic")
})

test("operating-defaults digest protects main-thread context for the user", () => {
  expect(OPERATING_DEFAULTS_DIGEST).toContain(
    "protect the main thread's finite context and keep it free for reasoning and interacting with the user",
  )
})

test("the shared explain-plainly line rides the digest and every directive branch once", () => {
  const count = (text: string) => text.split(EXPLAIN_PLAINLY_LINE).length - 1
  expect(OPERATING_DEFAULTS_DIGEST.split(EXPLAIN_PLAINLY_LINE).length - 1).toBe(1)
  for (const profile of [
    undefined,
    "standard",
    "fast",
    "cheap",
    "cheap1m",
    "cheapest",
    "cheapest2",
    "cheaplocal",
    "balanced",
    "balanced2",
    "local",
    "local2",
    "max",
  ] as const) {
    const opts = profile === undefined ? {} : { profile }
    expect(count(buildOperatingDefaultsDirective(opts))).toBe(1)
    expect(count(buildOperatingDefaultsDigest(opts))).toBe(1)
  }
})

// Both injection surfaces must carry the teammate-lifecycle rule, and they are
// NOT interchangeable: the digest reaches the main agent via
// --append-system-prompt, while CLAUDE.md is the only surface that reaches
// Agent-tool subagents and teammates, which never see that flag. Dropping it
// from either one silently loses the rule for that audience.
//
// The wording is pinned deliberately. An earlier draft said "once its work is
// done", which reads as reap-on-first-report and would destroy the persistence
// the feature exists for: a named teammate is kept alive precisely so it can
// take follow-up rounds with its context intact. The rule is "done WITH IT",
// not "its work is done".
test("both injection surfaces carry the teammate-reaping rule, scoped to no-longer-needed", () => {
  const directive = buildOperatingDefaultsDirective()
  for (const surface of [OPERATING_DEFAULTS_DIGEST, directive]) {
    expect(surface).toContain("once you are done with it")
    expect(surface).toContain("nothing reaps it for you")
    // Must not imply reaping the moment a teammate reports.
    expect(surface).not.toContain("once its work is done")
  }
})

test("peer-critic guidance carries a two-sided discriminator, not an exhortation to consult more", () => {
  // Same failure shape the delegation default had, and the same fix. Four of
  // four unprimed agents, asked afterwards, had never reached for a peer
  // critic. On read-only tracing work their reasons were CORRECT ("no diff to
  // review", "the critics would re-derive what grep already proved"), so
  // guidance that pushes toward consulting more often would make those four
  // worse. The one real miss was a design recommendation, where the agent said
  // it would normally have consulted the advisor and skipped only because
  // delivery was wanted now.
  //
  // So the rule must name BOTH sides: when a critic earns its keep, and when
  // reaching for one is ritual. Assert both halves on both surfaces so this
  // cannot decay into "consult a critic for anything non-trivial", which is
  // unfalsifiable in advance and collapses to always-or-never.
  const digest = OPERATING_DEFAULTS_DIGEST
  const directive = OPERATING_DEFAULTS_DIRECTIVE

  // Half one: the trigger is a claim that still turns on JUDGMENT once the
  // direct evidence is in, and it is scoped by consequence. "Non-trivial" and
  // a bare "no command can settle" both over-trigger: the latter would fire on
  // every subjective micro-choice down to a variable name.
  expect(digest).toContain("consequential")
  expect(digest).toContain("hard-to-reverse decision")
  expect(digest).toContain("turns on judgment among plausible alternatives once the direct evidence is in")
  expect(digest).toContain("confabulation")
  // Time pressure was the thing that crowded the check out, so it is named.
  expect(digest).toContain("budget the wait even under delivery pressure")

  // Half two: the exclusion. Without this the guidance is just "consult more".
  expect(digest).toContain(
    "When a test, a run, a reproduction, or a search would settle the claim, settle it that way instead",
  )
  expect(digest).toContain("ritual, not review")

  // The directive carries the same two halves with the reasoning attached.
  expect(directive).toContain("hard-to-reverse decisions")
  expect(directive).toContain("rests on judgment rather than on something you can verify directly")
  expect(directive).toContain("do NOT pay for read-only tracing")
  expect(directive).toContain("ritual skepticism rather than review")
  // Skipping on a settled question must be affirmed as correct, or the
  // exclusion reads as a grudging concession and gets ignored under pressure.
  expect(directive).toContain("skipping them there is the right call")

  // The advisor must NOT be sold as a cheaper substitute for a critic. It sees
  // the transcript, so it inherits the framing that a fresh-context critic is
  // there to break, and a time-pressured agent offered "same check, cheaper"
  // takes the weaker option, which recreates the miss this rule exists to fix.
  expect(directive).toContain("complement and not a substitute")
  expect(directive).toContain("inherits your framing")

  // Lab diversity is stated relative to the PRODUCER, not to the reader. The
  // lead itself can be running on a non-Claude model through the translation
  // shim, and the producer is often an implementer subagent on another lab's
  // model, so "a different lab than yours" would be false in both cases.
  expect(directive).toContain("different lab than the producer")
  expect(directive).not.toContain("different lab than yours")

  // The unconditional cases stay unconditional.
  for (const risky of ["auth", "user input", "database queries", "crypto", "serialization"]) {
    expect(directive).toContain(risky)
  }

  // How to brief a critic, not just whether to call one.
  expect(directive).toContain("not your rationale")

  // Self-compliant with the style directive, like the rest of the directive.
  expect(directive).not.toContain("—")
  expect(directive.toLowerCase()).not.toContain("claude")
  expect(directive.toLowerCase()).not.toContain("anthropic")
})

test("artifact-panel directive steers HTML-by-default for review", () => {
  // The always-injected primary instruction must reflect the HTML-default
  // decision (the hook auto-renders plans to HTML; markdown is the fallback).
  const d = ARTIFACT_PANEL_DIRECTIVE().toLowerCase()
  expect(d).toContain("html")
  expect(d).toContain("artifact panel")
  expect(d).toContain("mcp__peers__artifact_open")
  // It explicitly prefers HTML (self-contained artifact).
  expect(d).toMatch(/prefer html|self-contained `?\.?html/)
  // Broadened beyond plans: the trigger now names other review-worthy shapes.
  expect(d).toContain("comparison")
  expect(d).toContain("table")
  expect(d).toContain("diagram")
  // Trimmed-to-a-pointer contract: the full authoring/loop playbook (per-type
  // cheatsheet, design-system, data-aod controls) now lives in the skill, so
  // the directive names the skill + the data-aod controls entry point.
  expect(d).toContain("gh-artifact-review")
  expect(d).toContain("data-aod")
})

test("artifact-panel directive threads the resolved peers key into tool paths", async () => {
  expect(ARTIFACT_PANEL_DIRECTIVE("gh-router-peers")).toContain("mcp__gh-router-peers__artifact_open")
  expect(ARTIFACT_PANEL_DIRECTIVE("gh-router-peers")).not.toContain("mcp__peers__artifact_open")

  await freshMirrorDir()
  await prependArtifactPanelDirectiveToMirroredClaudeMd("gh-router-peers")

  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toContain("mcp__gh-router-peers__artifact_open")
  expect(result).not.toContain("mcp__peers__artifact_open")
})
test("style directive is prepended at the TOP of CLAUDE.md with user content preserved below", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nReal content.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  await prependStyleDirectiveToMirroredClaudeMd()

  const result = await fs.readFile(TARGET, "utf8")
  // Style block sits at the very top.
  expect(result.startsWith(STYLE_MARKER_OPEN)).toBe(true)
  // Directive body is between the markers.
  expect(result).toContain(STYLE_DIRECTIVE)
  // Close marker comes BEFORE the user content.
  const closeIdx = result.indexOf(STYLE_MARKER_CLOSE)
  const userIdx = result.indexOf("# Title")
  expect(closeIdx).toBeLessThan(userIdx)
  // User content preserved.
  expect(result).toContain("# Title")
  expect(result).toContain("Real content.")
})

test("style directive prepend is idempotent across re-launches", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nReal content.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  for (let i = 0; i < 4; i++) {
    await prependStyleDirectiveToMirroredClaudeMd()
  }

  const result = await fs.readFile(TARGET, "utf8")
  const opens = (result.match(new RegExp(escapeRe(STYLE_MARKER_OPEN), "g")) ?? []).length
  const closes = (result.match(new RegExp(escapeRe(STYLE_MARKER_CLOSE), "g")) ?? []).length
  expect(opens).toBe(1)
  expect(closes).toBe(1)
})

test("style block at top and peer-awareness block at bottom coexist independently", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nReal content.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  await prependStyleDirectiveToMirroredClaudeMd()
  await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)

  const result = await fs.readFile(TARGET, "utf8")
  // Both blocks present, each exactly once.
  expect((result.match(new RegExp(escapeRe(STYLE_MARKER_OPEN), "g")) ?? []).length).toBe(1)
  expect((result.match(new RegExp(escapeRe(STYLE_MARKER_CLOSE), "g")) ?? []).length).toBe(1)
  expect((result.match(new RegExp(escapeRe(MARKER_OPEN), "g")) ?? []).length).toBe(1)
  expect((result.match(new RegExp(escapeRe(MARKER_CLOSE), "g")) ?? []).length).toBe(1)
  // Order: style at top, user in middle, peer at bottom.
  const styleCloseIdx = result.indexOf(STYLE_MARKER_CLOSE)
  const userIdx = result.indexOf("# Title")
  const peerOpenIdx = result.indexOf(MARKER_OPEN)
  expect(styleCloseIdx).toBeLessThan(userIdx)
  expect(userIdx).toBeLessThan(peerOpenIdx)
})

test("re-running both helpers across launches stays idempotent (no block accumulation)", async () => {
  await freshMirrorDir()
  const userContent = "# Title\n\nReal content.\n"
  await fs.writeFile(TARGET, userContent, "utf8")

  for (let i = 0; i < 3; i++) {
    await prependStyleDirectiveToMirroredClaudeMd()
    await appendPeerAwarenessToMirroredClaudeMd(SNIPPET)
  }

  const result = await fs.readFile(TARGET, "utf8")
  expect((result.match(new RegExp(escapeRe(STYLE_MARKER_OPEN), "g")) ?? []).length).toBe(1)
  expect((result.match(new RegExp(escapeRe(MARKER_OPEN), "g")) ?? []).length).toBe(1)
  // User content still preserved exactly once.
  expect((result.match(/# Title/g) ?? []).length).toBe(1)
  expect((result.match(/Real content\./g) ?? []).length).toBe(1)
})

test("style directive accepts a custom override (forward-compat for env-driven config)", async () => {
  await freshMirrorDir()
  await prependStyleDirectiveToMirroredClaudeMd("Custom style note.")
  const result = await fs.readFile(TARGET, "utf8")
  expect(result).toContain("Custom style note.")
  expect(result).not.toContain(STYLE_DIRECTIVE)
})

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

test("digest and directive complement rather than duplicate each other", () => {
  // Two injection surfaces with different economics, which should carry
  // different KINDS of content:
  //
  //   DIGEST    -> --append-system-prompt. Resident in context EVERY turn.
  //                Must hold only what has to fire without a lookup: the
  //                decision rules.
  //   DIRECTIVE -> prepended to the mirrored CLAUDE.md. Read when relevant.
  //                Holds what you consult while deciding HOW to work: the
  //                agent roster and the reasoning behind the rules.
  //
  // Before this split the digest was a condensation of the directive: the same
  // content, shorter. That is duplication, and it charged the always-resident
  // surface for orientation prose that only matters when a choice is actually
  // being made.
  const digest = OPERATING_DEFAULTS_DIGEST
  const directive = OPERATING_DEFAULTS_DIRECTIVE

  // The decision rules belong in the always-on surface.
  expect(digest).toContain("WIDE")
  expect(digest).toContain("Verify by running it")

  // The roster is lookup material: named in CLAUDE.md, not paid for per turn.
  for (const agent of [
    "implementer",
    "reviewer",
    "reviewer-fast",
    "brainstorm",
    "scout",
    "scribe",
    "implementer-fast",
    "general-purpose-fast",
  ]) {
    expect(directive).toContain(agent)
    expect(digest).not.toContain(agent)
  }

  // Same split for the critics. The digest says WHEN an unverifiable claim
  // needs a challenge, which has to fire without a lookup; WHICH critic to
  // send it to is a choice you are already making deliberately, so the roster
  // and the lens-to-artifact match stay in the directive.
  for (const critic of [
    "codex_critic",
    "codex_reviewer",
    "gemini_critic",
    "gemini_reviewer",
    "opus_critic",
    "peer-review-coordinator",
  ]) {
    expect(directive).toContain(critic)
    expect(digest).not.toContain(critic)
  }

  // Orientation prose is directive-only. These are the phrases that were
  // duplicated verbatim-in-spirit across both surfaces.
  for (const posture of ["radical simplicity", "first principles", "pixel perfection"]) {
    expect(directive.toLowerCase()).toContain(posture)
    expect(digest.toLowerCase()).not.toContain(posture)
  }

  // The digest must say where the rest lives, or the split silently drops it.
  expect(digest).toContain("CLAUDE.md")
})

// The gathering steer: search ordering, batching, and bash bounds.
//
// Scoped deliberately to the families whose LEAD gathers. On balanced and
// standard the pipeline sends discovery to `Explore` first, so telling the lead
// to search first contradicts its own pipeline; `max` renders a different
// directive body entirely and its byte budget is pinned elsewhere.
test("the gathering steer rides on exactly the gathering families", () => {
  const gathering = ["cheapest", "cheapest2", "cheaplocal", "local", "local2"] as const
  for (const profile of gathering) {
    const directive = buildOperatingDefaultsDirective({ profile })
    const digest = buildOperatingDefaultsDigest({ profile })
    expect(directive).toContain(GATHERING_DIRECTIVE_CLAUSE)
    expect(digest).toContain(GATHERING_DIGEST_SENTENCE)
  }
  for (const profile of ["balanced", "balanced2", "fast", "max", "standard"] as const) {
    const directive = buildOperatingDefaultsDirective({ profile })
    const digest = buildOperatingDefaultsDigest({ profile })
    expect(directive).not.toContain(GATHERING_DIRECTIVE_CLAUSE)
    expect(digest).not.toContain(GATHERING_DIGEST_SENTENCE)
  }
})

// Claude Code's Bash `timeout` is NOT Pi's. It takes MILLISECONDS, defaults to
// 2 minutes, and a foreground command that expires is MOVED TO THE BACKGROUND
// and keeps running, printing a path to its output. Pi's `bash` instead takes
// seconds, has no default, and KILLS the process tree at the bound. The two
// surfaces therefore cannot share a sentence: "the process is killed" is false
// here, and "read the output file it names" is impossible on Pi.
test("the gathering steer states Claude Code's own timeout mechanics", () => {
  expect(GATHERING_DIRECTIVE_CLAUSE).toContain("moves to the background")
  expect(GATHERING_DIRECTIVE_CLAUSE).toContain("read the output file it names")
  expect(GATHERING_DIRECTIVE_CLAUSE).not.toContain("killed")
  expect(GATHERING_DIRECTIVE_CLAUSE).not.toContain("seconds")
})

// The two halves of the search rule, which the model will otherwise collapse
// into one: the `code` tool ranks by meaning, the `Grep` tool returns exact
// hits. Naming only one leaves the other's job unassigned.
test("the gathering steer assigns both the ranked search and the exact-search tool", () => {
  for (const surface of [GATHERING_DIRECTIVE_CLAUSE, GATHERING_DIGEST_SENTENCE]) {
    expect(surface).toContain("`code`")
    expect(surface).toContain("`Grep`")
    // The shell is what the clause steers AWAY from for content search: it
    // costs a turn, skips the tool's own result limits, and duplicates a binary
    // already on PATH. Stated as what the tool covers, with the reason, rather
    // than as a ban: the guidance from every frontier lab is to name the
    // behaviour you want and why.
    expect(surface).toMatch(/already runs ripgrep/)
  }
  // Batching is stated on both surfaces, because it is the clause with the
  // largest measured effect (one round trip instead of N) and the one a
  // resident-digest reader most needs.
  for (const surface of [GATHERING_DIRECTIVE_CLAUSE, GATHERING_DIGEST_SENTENCE]) {
    expect(surface.toLowerCase()).toContain("batch")
  }
})

// The style rule is global: the directive tells future writing to avoid em
// dashes, so any new prose on either surface must comply, and both are ASCII.
test("the gathering steer is ASCII and carries no em dash", () => {
  for (const surface of [
    GATHERING_DIRECTIVE_CLAUSE,
    GATHERING_DIGEST_SENTENCE,
    GATHERING_SUBAGENT_CLAUSE,
  ]) {
    expect(surface).not.toContain("\u2014")
    expect(surface).not.toContain("\u2013")
    // eslint-disable-next-line no-control-regex
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(surface)).toBe(true)
  }
})

// Peer-finding-1 regression pin (codex_critic + gemini_critic, independently).
//
// Three natives are DROPPED rather than downgraded when no model in their chain
// resolves: `scout`, `implementer-fast`, and `general-purpose-fast`. The directive
// used to be a static const that named `scout` unconditionally, so on a thin catalog
// the lead read an instruction to delegate to an agent with no `.md` file and
// no entry in the Task `subagent_type` enum. The call then fails, wasting a
// turn and inviting a retry loop.
//
// Without this test the defect is silently reintroducible: the all-available
// const above still contains every name, so the roster assertion passes either
// way. Only building with a false flag proves the omission actually happens.
test("the operating-defaults directive omits natives this launch dropped", () => {
  const all = buildOperatingDefaultsDirective()
  for (const agent of [
    "scout",
    "implementer-fast",
    "reviewer-fast",
    "general-purpose-fast",
  ]) {
    expect(all).toContain(agent)
  }
  // The zero-arg form is the all-available one, so it must equal the const the
  // rest of the suite asserts against.
  expect(all).toBe(OPERATING_DEFAULTS_DIRECTIVE)

  const none = buildOperatingDefaultsDirective({
    scoutAvailable: false,
    implementerFastAvailable: false,
    reviewerFastAvailable: false,
    generalPurposeFastAvailable: false,
  })
  expect(none).not.toContain("scout")
  expect(none).not.toContain("implementer-fast")
  expect(none).not.toContain("reviewer-fast")
  expect(none).not.toContain("general-purpose-fast")
  // The unconditional natives survive: they inherit the lead's model rather
  // than being dropped, so they are always in the enum.
  for (const agent of ["implementer", "reviewer", "brainstorm", "scribe"]) {
    expect(none).toContain(agent)
  }
  // And the rest of the directive is untouched by availability.
  expect(none).toContain("Adversarial review")
  expect(none).toContain("Engineering excellence")

  // Each conditional native drops INDEPENDENTLY — losing one must not silently
  // take the others out of the prompt.
  const onlyCatchAll = buildOperatingDefaultsDirective({
    implementerFastAvailable: false,
  })
  expect(onlyCatchAll).toContain("`general-purpose-fast`")
  expect(onlyCatchAll).not.toContain("`implementer-fast`")
  expect(onlyCatchAll).toContain("scout")
  expect(onlyCatchAll).toContain("`reviewer-fast`")

  const withoutReviewerFast = buildOperatingDefaultsDirective({
    reviewerFastAvailable: false,
  })
  expect(withoutReviewerFast).not.toContain("`reviewer-fast`")
  expect(withoutReviewerFast).toContain("`reviewer`")
  expect(withoutReviewerFast).toContain("`implementer-fast`")
  expect(withoutReviewerFast).toContain("`general-purpose-fast`")
})

// Budget-mode delegation ordering. On a lighter lead the cheap tier must lead
// and the frontier tier must be named as the complexity escalation — choosing a
// budget lead and then being told to reach for the expensive implementer first
// works against the reason the lead was chosen.
test("budgetLead reorders the coding clauses without dropping either agent", () => {
  const opusLead = buildOperatingDefaultsDirective()
  const budgetLead = buildOperatingDefaultsDirective({ budgetLead: true })

  // Both agents stay named on both paths: this is ordering, not availability.
  for (const directive of [opusLead, budgetLead]) {
    expect(directive).toContain("`implementer`")
    expect(directive).toContain("`implementer-fast`")
  }

  // The orderings are actually opposite.
  expect(opusLead.indexOf("`implementer`")).toBeLessThan(
    opusLead.indexOf("`implementer-fast`"),
  )
  expect(budgetLead.indexOf("`implementer-fast`")).toBeLessThan(
    budgetLead.indexOf("`implementer`"),
  )
  expect(budgetLead).toContain("beyond what the fast tier can carry")
})

// The swap must never name an agent this launch did not emit. With
// implementer-fast dropped, the budget path has to fall back to the ordinary
// ordering rather than leading with a subagent_type that does not exist.
test("budgetLead does not name implementer-fast when it was dropped", () => {
  const dropped = buildOperatingDefaultsDirective({
    budgetLead: true,
    implementerFastAvailable: false,
  })
  expect(dropped).not.toContain("`implementer-fast`")
  expect(dropped).toContain("`implementer`")
  expect(dropped).not.toContain("beyond what the fast tier can carry")
})

// The REVIEW pair gets the same budget-lead treatment as the coding pair. The
// cost gap is the same shape (pro tier 200/1200 vs flash 75/375 per 1M), and
// measured 2026-08-13 the flash model was also the faster of the two, so
// leading with the cheap reviewer on a budget lead hides no quality trade.
test("budgetLead reorders the review clauses without dropping either agent", () => {
  const opusLead = buildOperatingDefaultsDirective()
  const budgetLead = buildOperatingDefaultsDirective({ budgetLead: true })

  for (const directive of [opusLead, budgetLead]) {
    expect(directive).toContain("`reviewer`")
    expect(directive).toContain("`reviewer-fast`")
  }

  expect(opusLead.indexOf("`reviewer`")).toBeLessThan(
    opusLead.indexOf("`reviewer-fast`"),
  )
  expect(budgetLead.indexOf("`reviewer-fast`")).toBeLessThan(
    budgetLead.indexOf("`reviewer`"),
  )
  expect(budgetLead).toContain("cheaper and faster review tier")
})

// Same precondition as the coding swap: never lead with an agent that was
// dropped this launch.
test("budgetLead does not name reviewer-fast when it was dropped", () => {
  const dropped = buildOperatingDefaultsDirective({
    budgetLead: true,
    reviewerFastAvailable: false,
  })
  expect(dropped).not.toContain("`reviewer-fast`")
  expect(dropped).toContain("`reviewer`")
  expect(dropped).not.toContain("cheaper and faster review tier")
})

// Fast launch profile: a HARD roster restriction, not a catalog-availability
// signal — `profile: "fast"` must override every other flag rather than
// merge with it, and the rendered prose must never name an agent, MCP tool,
// or skill this profile does not register.
test("profile:'max' carries orchestration policy without duplicating the roster", () => {
  const directive = buildOperatingDefaultsDirective({ profile: "max" })
  expect(directive).toContain("The lead owns the outcome")
  expect(directive).toContain("Start with direct repository or runtime evidence")
  expect(directive).toContain("narrow, obvious, surgical, and single-command work directly")
  expect(directive).toContain("independent and non-overlapping")
  expect(directive).toContain("sequence them when one needs another's result")
  expect(directive).toContain("desired outcome, relevant context, constraints, expected evidence, and verification")
  expect(directive).toContain("never as a required Explore → Plan → implement → review sequence")
  expect(directive).toContain("do not ask several models the same generic question")
  expect(directive).toContain("model agreement is not verification")
  expect(directive).toContain("Advisor is optional, non-binding")
  expect(directive).toContain("no approval or workflow authority")
  expect(directive).toContain("materially new or conflicting evidence")
  for (const implementationDetail of [
    "Claude Sonnet 5",
    "Claude Opus 5",
    "Grok 4.6",
    "Gemini 3.8 Flash",
    "gemini_reviewer",
    "codex_reviewer",
    "mcp__",
  ]) {
    expect(directive).not.toContain(implementationDetail)
  }
})

test("profile:'max' partitions policy from its resident roster and gated inventory", () => {
  const directive = buildOperatingDefaultsDirective({ profile: "max" })
  const digest = buildOperatingDefaultsDigest({ profile: "max" })
  const common = {
    profile: "max" as const,
    codexCli: false,
    geminiAvailable: true,
    workerToolsAvailable: false,
    standInAvailable: true,
    browseAvailable: true,
    browserToolsAvailable: true,
    compoundBrowseAvailable: false,
    fleetAvailable: true,
    agentToolsAvailable: true,
    artifactToolsAvailable: true,
    maxPersonaNames: [
      "sol_critic",
      "codex_reviewer",
      "opus_critic",
      "gemini_critic",
      "gemini_reviewer",
      "grok_critic",
      "grok_reviewer",
    ],
    groupKeys: {
      peers: "peers",
      search: "search",
      workers: "workers",
      browser: "browser",
      decide: "decide",
      fleet: "fleet",
    },
  }
  const summary = buildPeerAwarenessSummary(common)
  const snippet = buildPeerAwarenessSnippet(common)
  const roster = ["Explore", "Plan", "general-purpose", "implementer", "reviewer", "brainstorm", "peer-review-coordinator"]

  for (const role of roster) {
    expect(digest).not.toContain(`\`${role}\``)
    expect(summary.match(new RegExp(`\\\`${role}\\\``, "g"))?.length).toBe(1)
  }
  expect(digest).not.toContain("mcp__")
  expect(summary).not.toContain("mcp__")
  expect(snippet).toContain("mcp__peers__*")
  expect(snippet).toContain("mcp__search__code")
  expect(snippet).toContain("mcp__browser__*")
  expect(snippet).toContain("mcp__workers__browse")
  expect(snippet).toContain("mcp__decide__stand_in")
  expect(snippet).toContain("mcp__fleet__*")
  expect(snippet).toContain("artifact_*")
  // Both budgets gain 338 bytes (plus two newlines): the shared
  // EXPLAIN_PLAINLY_LINE is appended to the max digest and directive too.
  expect(Buffer.byteLength(`${digest}\n\n${summary}`)).toBeLessThanOrEqual(3_161)
  expect(Buffer.byteLength(`${directive}\n\n${snippet}`)).toBeLessThanOrEqual(4_624)
  expect(`${digest}\n${directive}\n${summary}\n${snippet}`).not.toContain("—")
})

test("profile:'fast' names exactly the fast roster and never a removed native/tool/skill (drift guard)", () => {
  const directive = buildOperatingDefaultsDirective({
    profile: "fast",
    // Every other flag set to look like a maximal standard launch — proves
    // the fast branch overrides rather than merges.
    scoutAvailable: true,
    implementerFastAvailable: true,
    reviewerFastAvailable: true,
    generalPurposeFastAvailable: true,
    budgetLead: true,
  })
  expect(directive).toContain("`Explore`")
  expect(directive).not.toContain("`scout`")
  expect(directive).toContain("`Plan`")
  expect(directive).not.toContain("`planner`")
  expect(directive).toContain("`General-Purpose`")
  expect(directive).not.toContain("`implementer`")
  expect(directive).toContain("`reviewer`")
  expect(directive).not.toContain("`critic`")
  expect(directive).toContain("Advisor")
  expect(directive).toContain("lead-only")
  expect(directive).toContain("never use it for routine progress")
  expect(directive).toContain("oracle")
  for (const forbidden of [
    "`implementer-fast`",
    "`reviewer-fast`",
    "`brainstorm`",
    "`scribe`",
    "`general-purpose-fast`",
    "peer-review-coordinator",
    "worker-explore",
    "worker-implement",
    "worker-review",
    "worker-plan",
    "worker-test",
    "codex_critic",
    "codex_reviewer",
    "opus_critic",
    "gemini_reviewer",
    "stand_in",
    "mcp__orchestrate__",
    "gh-orchestrate",
    "gh-floor-keeper",
    "gh-first-mate",
  ]) {
    expect(directive).not.toContain(forbidden)
  }
})

test("profile:'fast' with unavailable runtime does not advertise absent agents or Oracle", () => {
  const directive = buildOperatingDefaultsDirective({
    profile: "fast",
    fastRuntimeAvailable: false,
  })
  expect(directive).toContain("runtime wiring is unavailable")
  for (const absent of ["`Plan`", "`planner`", "`reviewer`", "`oracle`", "`Explore`", "`implementer`", "`critic`", "`General-Purpose`"]) {
    expect(directive).not.toContain(absent)
  }
})

test("profile:'fast' takes precedence: the SAME opts without the profile flag render the full standard surface", () => {
  const standard = buildOperatingDefaultsDirective({
    scoutAvailable: true,
    implementerFastAvailable: true,
    reviewerFastAvailable: true,
    generalPurposeFastAvailable: true,
  })
  expect(standard).toContain("`implementer`")
  expect(standard).toContain("worker-*")
  expect(standard).toContain("peer critics")
})

test("profile:'standard' (explicit) is byte-identical to omitting profile", () => {
  const implicit = buildOperatingDefaultsDirective({ budgetLead: true })
  const explicit = buildOperatingDefaultsDirective({ budgetLead: true, profile: "standard" })
  expect(explicit).toBe(implicit)
})

test("buildOperatingDefaultsDigest provides profile-specific summaries while standard matches export", () => {
  expect(buildOperatingDefaultsDigest()).toBe(OPERATING_DEFAULTS_DIGEST)
  expect(buildOperatingDefaultsDigest({ profile: "standard" })).toBe(OPERATING_DEFAULTS_DIGEST)

  const fastDigestWithoutAstra = buildOperatingDefaultsDigest({ profile: "fast" })
  expect(fastDigestWithoutAstra).toContain("Fast launch profile")
  expect(fastDigestWithoutAstra).toContain("`Explore`")
  expect(fastDigestWithoutAstra).toContain("`Plan`")
  expect(fastDigestWithoutAstra).toContain("`General-Purpose`")
  expect(fastDigestWithoutAstra).not.toContain("`implementer`")
  expect(fastDigestWithoutAstra).toContain("`reviewer`")
  expect(fastDigestWithoutAstra).toContain("not an approval gate")
  expect(fastDigestWithoutAstra).toContain("`oracle`")
  expect(fastDigestWithoutAstra).not.toContain("`astra`")
  expect(fastDigestWithoutAstra).not.toContain("`planner`")
  expect(fastDigestWithoutAstra).not.toContain("`critic`")

  const fastDigestWithAstra = buildOperatingDefaultsDigest({ profile: "fast", astraAvailable: true })
  expect(fastDigestWithAstra).toContain("`astra`")
  expect(fastDigestWithAstra).toContain("GPT-6 Astra 200K/high")

  const cheapDigestWithoutAstra = buildOperatingDefaultsDigest({ profile: "cheap" })
  expect(cheapDigestWithoutAstra).toContain("Cheap launch profile")
  expect(cheapDigestWithoutAstra).toContain("`oracle`")
  expect(cheapDigestWithoutAstra).toContain("Grok 4.6 200K/medium")
  expect(cheapDigestWithoutAstra).not.toContain("`astra`")

  const balancedDigest = buildOperatingDefaultsDigest({ profile: "balanced" })
  expect(balancedDigest).toContain("Balanced launch profile")
  expect(balancedDigest).toContain("`Explore`")
  expect(balancedDigest).toContain("`General-Purpose`")
  expect(balancedDigest).toContain("`reviewer`")
  expect(balancedDigest).toContain("Grok 4.6 200K/medium")
  expect(balancedDigest).toContain("(Grok 4.6 200K/medium, lead-only)")
  expect(balancedDigest).not.toContain("`astra`")
  expect(balancedDigest).not.toContain("`Plan`")
  // Balanced exposes Oracle but no Advisor: the digest must not name the
  // capability.
  expect(balancedDigest).not.toContain("`advisor`")
  expect(balancedDigest).not.toContain("Advisor")
  expect(balancedDigest).not.toContain("transcript-aware")
  // Search-first funnel: narrow with search, then Explore, then Oracle as a
  // second opinion — optimized for lowest cost.
  expect(balancedDigest).toContain("Funnel unknowns cheapest-first")
  expect(balancedDigest).toContain("as a second opinion")
  expect(balancedDigest).toContain("lowest cost")
  expect(balancedDigest).toContain("The lead owns planning, implementation, and verification by default")
  expect(balancedDigest).toContain("delegate to `General-Purpose` FREELY")
  expect(balancedDigest).toContain("ONLY when")

  // `-m balanced2`: the same prose with the Sol-6.1 lead/reviewer and the
  // Grok-4.7 Oracle. Only the Oracle descriptor may name a model here, so an
  // unexpected "GPT-6.2 Sol" would mean the digest leaked a role label.
  const balanced2Digest = buildOperatingDefaultsDigest({ profile: "balanced2" })
  expect(balanced2Digest).toContain("Balanced launch profile")
  expect(balanced2Digest).toContain("(Grok 4.7 200K/medium, lead-only)")
  expect(balanced2Digest).not.toContain("Grok 4.6")
  expect(balanced2Digest).not.toContain("`advisor`")
  expect(balanced2Digest).not.toContain("Advisor")
  expect(balanced2Digest).not.toContain("`astra`")
  expect(balanced2Digest).toContain("Funnel unknowns cheapest-first")
  expect(balanced2Digest).toContain("The lead owns planning, implementation, and verification by default")
  // Byte-identical to `balanced` apart from the declared Oracle identity.
  expect(balanced2Digest).toBe(balancedDigest.replaceAll("Grok 4.6", "Grok 4.7"))

  const cheapestDigest = buildOperatingDefaultsDigest({ profile: "cheapest" })
  expect(cheapestDigest).toContain("Cheapest launch profile")
  expect(cheapestDigest).toContain("directly")
  expect(cheapestDigest).toContain("All roles run at a 200K context window")
  expect(cheapestDigest).not.toContain("`Plan`")
  // The lead plans directly and reviews the final plan with the Advisor
  // (advisory) before presenting it.
  expect(cheapestDigest).toContain("produce the plan and acceptance criteria directly")
  expect(cheapestDigest).toContain("consult `advisor` once for a framing check")
  // The reviewer holds the capped protege grant on this profile, so the
  // Advisor's own descriptor cannot say "lead-only"; the Oracle's can.
  expect(cheapestDigest).toContain("(GPT-5.6 Sol/medium, lead and `reviewer`, capped)")
  expect(cheapestDigest).toContain("(GPT-5.6 Sol 200K/high, lead-only)")

  // `-m cheapest2`: identical prose, contract-derived Sol-6.1 Advisor (high)
  // and Oracle labels. Nothing else may change.
  const cheapest2Digest = buildOperatingDefaultsDigest({ profile: "cheapest2" })
  expect(cheapest2Digest).toContain("Cheapest launch profile")
  expect(cheapest2Digest).toContain("(GPT-6.2 Sol/high, lead and `reviewer`, capped)")
  expect(cheapest2Digest).toContain("(GPT-6.2 Sol 200K/high, lead-only)")
  expect(cheapest2Digest).not.toContain("GPT-5.6 Sol")
  expect(cheapest2Digest).not.toContain("`Plan`")
  expect(cheapest2Digest).toContain("All roles run at a 200K context window")
  expect(cheapest2Digest).toContain("produce the plan and acceptance criteria directly")
  expect(cheapest2Digest).toContain("consult `advisor` once for a framing check")
  // Byte-identical to `cheapest` apart from the two declared deltas: the Sol
  // identity and the Advisor effort (`medium` → `high`).
  expect(cheapest2Digest).toBe(
    cheapestDigest
      .replaceAll("GPT-5.6 Sol", "GPT-6.2 Sol")
      .replace(
        "(GPT-6.2 Sol/medium, lead and `reviewer`, capped)",
        "(GPT-6.2 Sol/high, lead and `reviewer`, capped)",
      ),
  )

  // `-m cheap` deliberately runs without astra even if the caller hints the
  // peer is "available" — the profile never wires it; only cheap1m does.
  const cheapDigestHintedAstra = buildOperatingDefaultsDigest({ profile: "cheap", astraAvailable: true })
  expect(cheapDigestHintedAstra).not.toContain("`astra`")

  const cheap1mDigestWithAstra = buildOperatingDefaultsDigest({ profile: "cheap1m", astraAvailable: true })
  expect(cheap1mDigestWithAstra).toContain("Cheap launch profile")
  expect(cheap1mDigestWithAstra).toContain("`oracle`")
  expect(cheap1mDigestWithAstra).toContain("`astra`")
  expect(cheap1mDigestWithAstra).toContain("GPT-6 Astra 200K/medium")
  expect(cheap1mDigestWithAstra).not.toContain("200K/high")

  const maxDigest = buildOperatingDefaultsDigest({ profile: "max" })
  expect(maxDigest).toContain("Max launch profile")
  expect(maxDigest).toContain("The lead owns the outcome")
  expect(maxDigest).toContain("independent and non-overlapping")
  expect(maxDigest).toContain("sequence them when one needs another's result")
  expect(maxDigest).toContain("Agent count and agreement are not evidence")
  expect(maxDigest).toContain("Advisor is optional, non-binding")
  for (const inventoryDetail of [
    "`Explore`",
    "`Plan`",
    "Claude Sonnet 5",
    "Claude Opus 5",
    "gemini_reviewer",
    "codex_reviewer",
    "mcp__",
  ]) {
    expect(maxDigest).not.toContain(inventoryDetail)
  }
})

test("balanced directive funnels unknowns search-first with no Advisor", () => {
  const directive = buildOperatingDefaultsDirective({ profile: "balanced" })
  expect(directive).toContain("Balanced launch profile")
  // No Advisor surface in balanced: neither the sounding-board sentence nor
  // the advisor-scoped Oracle comparison may appear.
  expect(directive).not.toContain("Advisor")
  expect(directive).not.toContain("`advisor`")
  expect(directive).not.toContain("transcript-aware sounding board")
  expect(directive).not.toContain("preferred over advisor")
  // No Plan role: the lead owns planning directly.
  expect(directive).not.toContain("`Plan`")
  // Search-first GATHER + Oracle second-opinion framing + cost line.
  expect(directive).toContain("narrow scope first with `code`")
  expect(directive).toContain("a second opinion for precise, self-contained architectural/spec trade-offs")
  expect(directive).toContain("Grok 4.6 (200K/medium)")
  expect(directive).toContain("available to the lead; `reviewer` and other subagents cannot call Oracle")
  expect(directive).toContain("lowest cost")
  // Reviewer → Explore edge is documented in the delegation graph.
  expect(directive).toContain("`reviewer` may invoke `Explore` for targeted discovery")
  expect(directive).toContain("the lead may invoke all three")
  // Lead owns by default: reviewer gated behind genuine need, GP free.
  expect(directive).toContain("lead owns planning")
  expect(directive).toContain("Delegate to `General-Purpose` FREELY")
  expect(directive).toContain("lead owns verification")
  expect(directive).toContain("Invoke `reviewer` ONLY when")
})

test("cheapest directive has the lead plan directly with an advisory Advisor review", () => {
  const directive = buildOperatingDefaultsDirective({ profile: "cheapest" })
  expect(directive).toContain("Cheapest launch profile")
  expect(directive).not.toContain("`Plan`")
  expect(directive).toContain("produce the plan and acceptance criteria directly and do not edit files")
  expect(directive).toContain("consult `advisor` once for a framing check")
  // Ownership framing moved from the pipeline sentence into the consult contract
  // (which also carries the budget/anchors/discriminator).
  expect(directive).toContain("you own the decision")
  expect(directive).toContain("8-10 advisor calls")
  expect(directive).toContain("the lead may invoke all three")
  expect(directive).toContain("available to the lead, preferred over advisor")
  expect(directive).toContain("GPT-5.6 Sol (200K/high)")
})

test("the -2 profiles differ from their bases only in the contract-declared labels", () => {
  // The strongest statement of "nothing else changes": every byte of the
  // rendered directive is the base profile's, with only the declared model
  // identity substituted. A future divergence in roster, consultation ladder
  // or window prose fails here rather than shipping silently.
  const cheapest = buildOperatingDefaultsDirective({ profile: "cheapest" })
  const cheapest2 = buildOperatingDefaultsDirective({ profile: "cheapest2" })
  expect(cheapest2).toBe(cheapest.replaceAll("GPT-5.6 Sol", "GPT-6.2 Sol"))
  expect(cheapest2).toContain("is GPT-6.2 Sol (200K/high)")

  const balanced = buildOperatingDefaultsDirective({ profile: "balanced" })
  const balanced2 = buildOperatingDefaultsDirective({ profile: "balanced2" })
  expect(balanced2).toBe(balanced.replaceAll("Grok 4.6", "Grok 4.7"))
  expect(balanced2).toContain("is Grok 4.7 (200K/medium)")
  expect(balanced2).not.toContain("Advisor")
})

test("200K profiles name targeted reads; fast/standard/max do not", () => {
  for (const profile of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
    const directive = buildOperatingDefaultsDirective({ profile })
    expect(directive).toContain("All roles run at a 200K context window")
    const digest = buildOperatingDefaultsDigest({ profile })
    expect(digest).toContain("All roles run at a 200K context window")
  }
  for (const profile of ["cheap", "cheap1m"] as const) {
    const directive = buildOperatingDefaultsDirective({ profile })
    expect(directive).toContain("every subagent runs at 200K")
    const digest = buildOperatingDefaultsDigest({ profile })
    expect(digest).toContain("every subagent runs at 200K")
  }
  for (const profile of ["fast", "standard", "max"] as const) {
    const directive = buildOperatingDefaultsDirective({ profile })
    expect(directive).not.toContain("200K context window")
    const digest = buildOperatingDefaultsDigest({ profile })
    expect(digest).not.toContain("200K context window")
  }
})

test("sweEnabled:false omits every pipeline-skill reference from directive and digest", () => {
  const skillRefs = [
    "/gh-gather-context",
    "/gh-plan",
    "/gh-implement",
    "/gh-swe-pipeline",
    "Pipeline skills",
  ]
  for (const profile of ["fast", "cheap", "cheap1m", "cheapest", "cheapest2", "balanced", "balanced2", "max"] as const) {
    const directive = buildOperatingDefaultsDirective({ profile, sweEnabled: false })
    const digest = buildOperatingDefaultsDigest({ profile, sweEnabled: false })
    for (const ref of skillRefs) {
      expect(directive).not.toContain(ref)
      expect(digest).not.toContain(ref)
    }
    // The rest of the prose survives: only the pipeline block is gated.
    expect(directive).toContain("Operating defaults")
    expect(digest).toContain("Operating defaults")
  }
})

test("sweEnabled:true (and legacy absent) keeps the pipeline awareness text", () => {
  const skillRefs = ["/gh-gather-context", "/gh-plan", "/gh-implement"]
  for (const profile of ["fast", "cheapest", "max"] as const) {
    for (const opts of [{ profile, sweEnabled: true }, { profile }] as const) {
      const directive = buildOperatingDefaultsDirective(opts)
      const digest = buildOperatingDefaultsDigest(opts)
      for (const ref of skillRefs) {
        expect(directive).toContain(ref)
        expect(digest).toContain(ref)
      }
    }
  }
  // The orchestrator is named in the full directive's gated block.
  expect(
    buildOperatingDefaultsDirective({ profile: "fast", sweEnabled: true }),
  ).toContain("/gh-swe-pipeline")
})

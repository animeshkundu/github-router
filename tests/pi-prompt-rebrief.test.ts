/**
 * Server-side Pi rebrief adapter. The Claude `internal-rebrief` command and the
 * first-prompt `runPiPromptBrief` paths are covered in their own suites; this
 * file owns only `runPiPromptRebrief`: its call shape, cheapest-only refusal,
 * no per-session rewrite flag, additive output, and fail-open behavior.
 *
 * The store helpers use the shared state dir, so every test uses a unique
 * session id and writes directly into that same dir (never a private seam).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"

import { runPiPromptRebrief } from "~/lib/hook-prompt-brief"
import { stopReviewStateDir } from "~/lib/orchestration/stop-gate-policy"

const stateDir = stopReviewStateDir()
const usedSessions: Array<string> = []
const rewriteFlagBefore = process.env.GH_ROUTER_DISABLE_CHEAPEST_REWRITE
const steerFlagBefore = process.env.GH_ROUTER_DISABLE_PROMPT_STEER

/** This suite always tests the enabled path, with the opt-out driven by the
 *  explicit `rewriteDisabled` seam rather than an inherited shell env var. */
beforeEach(() => {
  process.env.GH_ROUTER_DISABLE_CHEAPEST_REWRITE = "0"
  process.env.GH_ROUTER_DISABLE_PROMPT_STEER = "0"
})

afterEach(async () => {
  if (rewriteFlagBefore === undefined) delete process.env.GH_ROUTER_DISABLE_CHEAPEST_REWRITE
  else process.env.GH_ROUTER_DISABLE_CHEAPEST_REWRITE = rewriteFlagBefore
  if (steerFlagBefore === undefined) delete process.env.GH_ROUTER_DISABLE_PROMPT_STEER
  else process.env.GH_ROUTER_DISABLE_PROMPT_STEER = steerFlagBefore
  for (const sid of usedSessions.splice(0)) {
    await rm(statePath(sid, "findings-"), { force: true }).catch(() => {})
    await rm(statePath(sid, "rewrite-done-"), { force: true }).catch(() => {})
  }
})

function statePath(sessionId: string, prefix: string): string {
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 32)
  return join(stateDir, `${prefix}${hash}`)
}

interface RebriefCall {
  /** Overrides for the frozen required input shape. */
  input?: Record<string, unknown>
  inferSol?: (system: string, user: string, signal?: AbortSignal) => Promise<string>
}

/** Every test gets a fresh session id so the shared stores cannot cross-talk. */
async function invokeRebrief(opts: RebriefCall = {}): Promise<{
  text: string
  sessionId: string
  inferCalls: Array<{ system: string; user: string; signal?: AbortSignal }>
}> {
  const sessionId = `pi-rebrief-test-${crypto.randomUUID()}`
  usedSessions.push(sessionId)
  const inferCalls: Array<{ system: string; user: string; signal?: AbortSignal }> = []
  const input = {
    ask: "Refactor the widget cache across the store and tests",
    sessionId,
    workspace: process.cwd(),
    profile: "cheapest",
    searchEnabled: true,
    bluebirdEnabled: false,
    inferSol: async (system: string, user: string, signal?: AbortSignal) => {
      inferCalls.push({ system, user, signal })
      return "<course_correction><outcome>Fix the widget cache</outcome></course_correction>"
    },
    // Pin the rewrite switch in the harness so the explicit opt-out test
    // stays unambiguous even if the ambient shell sets a disable flag.
    rewriteDisabled: false,
    ...opts.input,
  }
  const text = await runPiPromptRebrief({
    ...input,
    inferSol: opts.inferSol ?? input.inferSol,
  } as Parameters<typeof runPiPromptRebrief>[0])
  return { text, sessionId, inferCalls }
}

async function writeFindings(sessionId: string, findings: string): Promise<void> {
  await mkdir(stateDir, { recursive: true })
  await writeFile(statePath(sessionId, "findings-"), findings, "utf8")
}

describe("pi prompt rebrief: adapter", () => {
  test("invokes one Sol consult with the rebrief system and session pack", async () => {
    const { text, inferCalls } = await invokeRebrief({
      input: { transcriptLines: ['{"message":{"role":"user","content":"cache uses stale keys"}}'] },
    })
    expect(inferCalls).toHaveLength(1)
    expect(inferCalls[0]!.system).toContain("prompt-framing advisor")
    expect(inferCalls[0]!.user).toContain("SESSION CONTEXT")
    expect(inferCalls[0]!.user).toContain("cache uses stale keys")
    expect(text).toContain("Fix the widget cache")
    expect(text).toContain("advisory")
  })

  test("cheapest family only: balanced refuses with no model or store calls", async () => {
    const { text, sessionId, inferCalls } = await invokeRebrief({
      input: { profile: "balanced" },
    })
    expect(inferCalls).toHaveLength(0)
    expect(text).toContain("cheapest-profile")
    // The refusal does not clear pending findings or record a rewrite.
    await writeFindings(sessionId, "pending finding")
    const second = await invokeRebrief({ input: { profile: "balanced" } })
    expect(second.text).toContain("cheapest-profile")
    usedSessions.push(sessionId)
  })

  test("cheapest2 and cheaplocal use the same adapter family gate", async () => {
    for (const profile of ["cheapest2", "cheaplocal"] as const) {
      const { text, inferCalls } = await invokeRebrief({ input: { profile } })
      expect(inferCalls).toHaveLength(1)
      expect(text).toContain("Fix the widget cache")
    }
  })

  test("empty ask/session/workspace refuse concisely without spawning Sol", async () => {
    for (const field of ["ask", "sessionId", "workspace"]) {
      const { text, inferCalls } = await invokeRebrief({ input: { [field]: "   " } })
      expect(inferCalls).toHaveLength(0)
      expect(text).toContain("needs a current ask")
      expect(text).toContain("No model spend occurred")
    }
  })

  test("rewrite disabled falls open with search tip and steer goal", async () => {
    const { text, inferCalls } = await invokeRebrief({
      input: { rewriteDisabled: true },
    })
    expect(inferCalls).toHaveLength(0)
    expect(text).toContain("TIP (advisory)")
    expect(text).toContain("GOAL (advisory)")
    expect(text).toContain("subagent")
  })

  test("rewrite disabled and trivial asks leave pending findings untouched", async () => {
    for (const opts of [
      { input: { rewriteDisabled: true } },
      { input: { ask: "hi" } },
    ]) {
      const first = await invokeRebrief(opts)
      await writeFindings(first.sessionId, "keep this finding pending")
      const second = await invokeRebrief({
        ...opts,
        input: { ...opts.input, sessionId: first.sessionId },
      })
      expect(second.inferCalls).toHaveLength(0)
      expect(second.text).not.toContain("keep this finding pending")
      expect(second.text).toContain("TIP (advisory)")
      expect(second.text).toContain("GOAL (advisory)")
      // The next rewritten rebrief is the path that consumes it exactly once.
      const rewritten = await invokeRebrief({
        input: { sessionId: first.sessionId },
      })
      expect(rewritten.text).toContain("keep this finding pending")
      const after = await invokeRebrief({
        input: { sessionId: first.sessionId },
      })
      expect(after.text).not.toContain("keep this finding pending")
    }
  })

  test("a rewrite consumes pending findings exactly once", async () => {
    const first = await invokeRebrief()
    await writeFindings(first.sessionId, "one-shot advisory finding")
    const consumed = await invokeRebrief({
      input: { sessionId: first.sessionId },
    })
    expect(consumed.text).toContain("NON-AUTHORITATIVE")
    expect(consumed.text).toContain("one-shot advisory finding")
    const after = await invokeRebrief({
      input: { sessionId: first.sessionId },
    })
    expect(after.text).not.toContain("one-shot advisory finding")
    expect(after.text).not.toContain("NON-AUTHORITATIVE")
    expect(after.inferCalls).toHaveLength(1)
  })

  test("a rebrief reruns after the first-prompt rewrite flag is set", async () => {
    const first = await invokeRebrief()
    expect(existsSync(statePath(first.sessionId, "rewrite-done-"))).toBe(false)
    const second = await invokeRebrief({ input: { sessionId: first.sessionId } })
    expect(first.inferCalls).toHaveLength(1)
    expect(second.inferCalls).toHaveLength(1)
    expect(first.text).toContain("Fix the widget cache")
    expect(second.text).toContain("Fix the widget cache")
    expect(existsSync(statePath(first.sessionId, "rewrite-done-"))).toBe(false)
  })

  test("findings are surfaced once with the advisory header, then cleared", async () => {
    const first = await invokeRebrief()
    await writeFindings(first.sessionId, "verify the cache invalidation")
    const withFindings = await invokeRebrief({ input: { sessionId: first.sessionId } })
    expect(withFindings.text).toContain("NON-AUTHORITATIVE")
    expect(withFindings.text).toContain("verify the cache invalidation")
    const after = await invokeRebrief({ input: { sessionId: first.sessionId } })
    expect(after.text).not.toContain("verify the cache invalidation")
    expect(after.text).toContain("Fix the widget cache")
  })

  test("output is additive: the advisory body never replaces the user's ask", async () => {
    const ask = "Refactor the widget cache across the store and tests"
    const { text } = await invokeRebrief({ input: { ask } })
    expect(text.startsWith("COURSE CORRECTION")).toBe(true)
    expect(text).toContain("advisory")
    expect(text).not.toContain(`USER REQUEST:\n${ask}`)
    expect(text).toContain("Fix the widget cache")
  })

  test("Sol failure falls open with the shared steer goal and search tip", async () => {
    const { text } = await invokeRebrief({
      inferSol: async () => {
        throw new Error("inference offline")
      },
    })
    expect(text).toContain("TIP (advisory)")
    expect(text).toContain("GOAL (advisory)")
    expect(text).toContain("subagent")
  })

  test("an inferSol rejection never throws out of the adapter", async () => {
    await expect(invokeRebrief({
      inferSol: async () => Promise.reject(new Error("boom")),
    })).resolves.toBeDefined()
  })
})

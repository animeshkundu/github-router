/**
 * Server-side prompt brief, for the Pi hook channel.
 *
 * The Claude Code `UserPromptSubmit` hook (`src/internal-prompt-submit.ts`)
 * runs in its OWN process, so it builds `PromptSubmitV2IO` and
 * `CheapestRewriteIO` itself and reaches the proxy's model + search surfaces
 * over loopback HTTP. The Pi extension cannot do any of that: it is a
 * generated STRING executed inside the Pi CLI, whose only imports are
 * `typebox` and `node:child_process`. So for Pi the SAME decision is produced
 * HERE, inside the proxy, behind a hook-nonce-authenticated MCP tool
 * (`prompt_brief`, group `search`) that the generated extension calls over the
 * channel it already speaks.
 *
 * What is shared, deliberately: `decidePromptSubmitV2` — the findings
 * surfacing, the search tip, the triviality gate, the one-shot Sol rewrite and
 * the Luna scope fallback are the hook's decision logic, not a Pi copy of it.
 * The store helpers (`fileFindingsStore` / `fileLastPromptStore` /
 * `fileRewriteFlagStore`) and the static pack are the same ones
 * `internal-prompt-submit` wires, so the two clients cannot drift. Only the IO
 * differs, because only the IO differs by process.
 *
 * What is NOT shared: the prose. The decision is identical, but its nouns are
 * not — Claude Code steers at `/gh-research` + `/gh-orchestrate` and names its
 * search tool `mcp__search__code`, while Pi has a `subagent` roster and
 * `gh-router-`-prefixed MCP keys. Those strings ride in as
 * `PromptProseOverrides`.
 *
 * `infer` / `inferSol` are INJECTED rather than imported. This module must not
 * import `~/routes/mcp/handler` (it is reached from `peer-mcp-personas`, which
 * that module imports), and the injection also keeps the suites free of any
 * Copilot mock.
 *
 * Fail-open by construction: any failure returns `""` and never throws. A brief
 * that cannot be produced must cost the caller nothing but latency — the same
 * posture the Claude hook takes.
 */

import { buildRebriefContext } from "./cheapest-rebrief-context"
import type { CheapestRewriteIO } from "./cheapest-prompt-rewrite"
import {
  buildRebriefSystem,
  isCheapestRewriteDisabledEnv,
  runCheapestRewrite,
} from "./cheapest-prompt-rewrite"
import { parseBoolEnv } from "./exec"
import {
  decidePromptSubmitV2,
  getPromptSearchTip,
  isNonTrivialPrompt,
  type PromptProseOverrides,
  type PromptSubmitV2IO,
} from "./orchestration/prompt-submit-hook"
import {
  fileFindingsStore,
  fileLastPromptStore,
  fileRewriteFlagStore,
  stopReviewStateDir,
} from "./orchestration/stop-gate-policy"
import { isCheapestFamily } from "./profile-family"
import { buildStaticPack } from "./static-context-pack"
import { piMcpToolName, piMcpServerKey } from "./pi-tool-name"
import { runUnifiedCodeSearch } from "./unified-code-search"

/**
 * Pi's native MCP servers are always `gh-router-`-prefixed
 * (`PI_MCP_SERVER_PREFIX`, so a user's own `search` entry can never shadow
 * one), which puts the search group under a different tool name than the bare
 * key Claude Code resolves — and Pi then sanitizes the key's hyphen to `_` when
 * it registers the tool (`./pi-tool-name`), so the hyphenated `mcp.json` key is
 * not a callable name in a Pi session either. Derived, never written by hand.
 */
export const PI_PROMPT_SEARCH_TOOL = piMcpToolName(piMcpServerKey("search"), "code")

/**
 * Model + effort for the scope inference. Deliberately the same pair the
 * Claude hook uses (`src/internal-prompt-submit.ts`), so one prompt gets one
 * quality of scope note regardless of client.
 */
export const PI_PROMPT_SCOPE_MODEL = "gpt-6-luna"
export const PI_PROMPT_SCOPE_EFFORT = "high" as const

/**
 * Fail-open goal, injected when the grounded note times out or misses. Pi has
 * no `/gh-research` or `/gh-orchestrate` skills, so this names what Pi actually
 * has: search-first, then the `subagent` roster.
 */
export const PI_PROMPT_STEER_GOAL =
  "GOAL (advisory): for a non-trivial task, FIRST saturate your understanding of the "
  + "code it touches — search before reading broadly, and verify the load-bearing "
  + "claims against the actual code — and do not plan or write code until that is "
  + "done. THEN, for an implementation or change task, delegate the separable pieces "
  + "through the `subagent` tool (Explore for recon, General-Purpose for scoped "
  + "implementation, reviewer for verification) instead of doing everything inline. "
  + "Skip both for a trivial ask; you may decline if they do not fit."

/** Large-task escalation sentence inside the scope note, in Pi's terms. */
export const PI_PROMPT_SCOPE_ADVICE =
  "Consider delegating: Explore first to saturate understanding, then General-Purpose for the implementation."

/** Findings are always delivered as advisory counsel: the previous change's
 *  independent review is not authority over the current, authoritative ask. */
export const PI_REBRIEF_FINDINGS_HEADER =
  "ADVISORY — independent review of your PREVIOUS change (NON-AUTHORITATIVE): an independent "
  + "gpt-6-luna reviewer flagged the following. Evaluate each on its merits — fix the real ones, and "
  + "ignore any wrong one with a one-line reason. You are NOT obligated to act on these."

/** Pi-side rebrief refusal for a launch that never has the cheapest rewrite. */
export const PI_REBRIEF_PROFILE_REFUSAL =
  "Rebrief is a cheapest-profile command; use grounded search instead."

/** Pi-side rebrief refusal when the server cannot key the current ask. */
export const PI_REBRIEF_INPUT_REFUSAL =
  "Rebrief needs a current ask, session id, and workspace. No model spend occurred."

/** Wall-clock budget for the on-demand rebrief (same as the Claude command). */
const PI_REBRIEF_TIMEOUT_MS = 30_000

/** The prose set every Pi brief uses. One object so the three strings cannot
 *  drift apart across call sites. */
export const PI_PROMPT_PROSE: PromptProseOverrides = {
  searchToolName: PI_PROMPT_SEARCH_TOOL,
  fallbackGoal: PI_PROMPT_STEER_GOAL,
  scopeAdvice: PI_PROMPT_SCOPE_ADVICE,
}

/** One grounding search, rendered compactly. "" on any failure. */
async function searchText(
  query: string,
  mode: "lexical" | "semantic",
  workspace: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const result = await runUnifiedCodeSearch(
      { query, workspace, mode, limit: 10, summary: false },
      signal,
    )
    return result.results
      .slice(0, 10)
      .map((hit) => `${hit.file}:${hit.line}\n${hit.snippet}`)
      .join("\n\n")
  } catch {
    return ""
  }
}

/**
 * Both signals abort the returned one, so a cancelled MCP request stops the
 * enrichment even though the orchestrator only knows about its own controller.
 */
function mergeSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!a) return b
  if (!b) return a
  const controller = new AbortController()
  if (a.aborted || b.aborted) {
    controller.abort()
    return controller.signal
  }
  a.addEventListener("abort", () => controller.abort(), { once: true })
  b.addEventListener("abort", () => controller.abort(), { once: true })
  return controller.signal
}

export interface PiPromptBriefInput {
  /** The user prompt, verbatim. */
  prompt: string
  /** Pi session id. Keys the one-shot rewrite flag and the findings store. */
  sessionId: string
  /** Absolute workspace to search. Empty = no brief (nothing to ground in). */
  workspace: string
  /** Launch profile id; only the cheapest family enables the Sol rewrite. */
  profile: string
  searchEnabled: boolean
  bluebirdEnabled: boolean
  /** Test seam; defaults to the live `GH_ROUTER_DISABLE_PROMPT_STEER` opt-out. */
  steerEnabled?: boolean
  /** Test seam; defaults to the live `GH_ROUTER_DISABLE_CHEAPEST_REWRITE`. */
  rewriteDisabled?: boolean
  /** The MCP request's abort signal. */
  signal?: AbortSignal
  /** One non-streaming Luna scope inference. Injected to keep this module
   *  cycle-free (see the module header). */
  infer: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  /** One non-streaming Sol rewrite call (cheapest family only). */
  inferSol: (system: string, user: string, signal?: AbortSignal) => Promise<string>
}

/**
 * Produce the advisory block for one Pi prompt. Returns `""` when there is
 * nothing to inject — an empty string is the ordinary answer (trivial prompt,
 * no findings, steer disabled) and is never an error.
 *
 * The Claude hook additionally resets the Stop-gate's per-prompt block budget
 * from `decision.resetSession`. Pi has no Stop gate, so that field is dropped
 * here rather than plumbed to a store nothing reads.
 */
export async function runPiPromptBrief(
  input: PiPromptBriefInput,
): Promise<string> {
  const workspace = input.workspace.trim()
  const sessionId = input.sessionId.trim()
  // No workspace means the grounding search would run against the proxy's cwd,
  // and no session id means the one-shot flag and the findings store have no
  // key. Both are refusals, not failures: inject nothing.
  if (workspace.length === 0 || sessionId.length === 0) return ""

  const steerEnabled =
    input.steerEnabled ??
    (parseBoolEnv(process.env.GH_ROUTER_DISABLE_PROMPT_STEER) !== true)
  const rewriteDisabled = input.rewriteDisabled ?? isCheapestRewriteDisabledEnv()

  const stateDir = stopReviewStateDir()
  const io: PromptSubmitV2IO = {
    searchCode: (query, mode, signal) =>
      searchText(query, mode, workspace, mergeSignals(signal, input.signal)),
    infer: (system, user, signal) =>
      input.infer(system, user, mergeSignals(signal, input.signal)),
    readFindings: (sid) => fileFindingsStore(stateDir).read(sid),
    clearFindings: (sid) => fileFindingsStore(stateDir).clear(sid),
    storePrompt: (sid, prompt) => fileLastPromptStore(stateDir).write(sid, prompt),
  }
  const rewrite: CheapestRewriteIO = {
    searchCode: (query, mode, signal) =>
      searchText(query, mode, workspace, mergeSignals(signal, input.signal)),
    inferSol: (system, user, signal) =>
      input.inferSol(system, user, mergeSignals(signal, input.signal)),
    staticPack: async () => buildStaticPack(workspace),
    hasRewriteRun: (sid) => fileRewriteFlagStore(stateDir).hasRun(sid),
    markRewriteRun: (sid) => fileRewriteFlagStore(stateDir).markRun(sid),
  }

  try {
    const decision = await decidePromptSubmitV2({
      stdin: JSON.stringify({ session_id: sessionId, prompt: input.prompt }),
      steerEnabled,
      io,
      searchEnabled: input.searchEnabled,
      bluebirdEnabled: input.bluebirdEnabled,
      profile: input.profile,
      rewriteDisabled,
      rewrite,
      prose: PI_PROMPT_PROSE,
    })
    return decision.inject.trim()
  } catch {
    // `decidePromptSubmitV2` already fails open internally; this is the belt
    // for anything outside its try (a throwing store read, say).
    return ""
  }
}

export interface PiPromptRebriefInput {
  /** The current ask; authoritative, and required. */
  ask: string
  /** Pi session id. Keys the prompt store and one-shot findings delivery. */
  sessionId: string
  /** Absolute workspace for grounding and the static pack. */
  workspace: string
  /** Launch profile id; only the cheapest family has the rebrief rewrite. */
  profile: string
  searchEnabled: boolean
  bluebirdEnabled: boolean
  signal?: AbortSignal
  /** One non-streaming Sol inference. The CALLER binds the family rewrite
   *  model; this server adapter only injects it into the shared rewrite. */
  inferSol: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  /** Optional extracted transcript lines for best-effort recent context. */
  sessionContext?: string
  /** Optional verbatim transcript excerpt, used when `sessionContext` is absent. */
  transcriptLines?: ReadonlyArray<string>
  /** Test seam; defaults to the live `GH_ROUTER_DISABLE_CHEAPEST_REWRITE`. */
  rewriteDisabled?: boolean
}

/** Join advisory sections without blank blocks. */
function joinRebriefSections(sections: Array<string>): string {
  return sections.map((s) => s.trim()).filter((s) => s.length > 0).join("\n\n")
}

/** Read + clear pending review findings exactly once. Failures are advisory
 *  misses, so they never block the rebrief. */
async function consumeFindings(stateDir: string, sessionId: string): Promise<string> {
  try {
    const store = fileFindingsStore(stateDir)
    const pending = await store.read(sessionId)
    if (!pending || pending.trim().length === 0) return ""
    const block = joinRebriefSections([PI_REBRIEF_FINDINGS_HEADER, pending.trim()])
    await store.clear(sessionId).catch(() => {})
    return block
  } catch {
    return ""
  }
}

/**
 * Server-side Pi rebrief: a fresh Sol course-correction for the CURRENT ask.
 * Unlike the first-prompt brief there is no per-session one-shot flag: every
 * explicit rebrief reruns. Findings are surfaced and cleared once, and both
 * the clean-miss and failure paths fall open to Pi's shared search tip + steer
 * goal. The original ask is never replaced; everything returned is advisory.
 *
 * `inferSol` is injected and model-bound by the MCP caller, keeping this
 * module cycle-free; it must not import the MCP handler.
 */
export async function runPiPromptRebrief(
  input: PiPromptRebriefInput,
): Promise<string> {
  // An explicit opt-out seam wins over the live env; when absent, the env
  // parser is evaluated in a nested try so a throwing accessor cannot reach
  // the outer fail-open path twice. Every refusal below is computed BEFORE
  // the single findings read: a declined rebrief must leave the pending review
  // untouched for the next prompt/hook or explicit user-triggered rebrief.
  let rewriteDisabled = input.rewriteDisabled
  if (rewriteDisabled === undefined) {
    try {
      rewriteDisabled = isCheapestRewriteDisabledEnv()
    } catch {
      rewriteDisabled = false
    }
  }
  const searchTip = getPromptSearchTip(
    input.searchEnabled,
    input.bluebirdEnabled,
    PI_PROMPT_SEARCH_TOOL,
  )
  const steerEnabled =
    parseBoolEnv(process.env.GH_ROUTER_DISABLE_PROMPT_STEER) !== true
  const inputRefusal = (): string => joinRebriefSections([searchTip, steerEnabled ? PI_PROMPT_STEER_GOAL : ""])
  try {
    const ask = input.ask.trim()
    const sessionId = input.sessionId.trim()
    const workspace = input.workspace.trim()
    const profile = input.profile.trim().toLowerCase()

    // A non-cheapest launch has no rewrite model spend to protect: refuse
    // concisely, with no store or inference side effects.
    if (!isCheapestFamily(profile)) return PI_REBRIEF_PROFILE_REFUSAL
    if (ask.length === 0 || sessionId.length === 0 || workspace.length === 0) {
      return PI_REBRIEF_INPUT_REFUSAL
    }
    // No rewritten brief will be produced on either path. Fail open to the
    // cheap advisory text only, leaving the pending findings stored.
    if (rewriteDisabled || !isNonTrivialPrompt(ask)) return inputRefusal()

    // Read + clear findings ONLY on the rewrite path, immediately before it.
    const stateDir = stopReviewStateDir()
    const findings = await consumeFindings(stateDir, sessionId)

    const stored = await fileLastPromptStore(stateDir).read(sessionId).catch(() => null)
    const originalAsk = (stored ?? "").trim()
    const transcriptLines = Array.isArray(input.transcriptLines)
      ? input.transcriptLines
      : []
    const ctx = buildRebriefContext({
      transcriptLines,
      originalAsk,
      refinedAsk: ask,
    })
    const sessionContext = (
      input.sessionContext?.trim().length ? input.sessionContext : ctx.sessionContext
    ).trim()
    // `buildStaticPack` is synchronous (the first-prompt adapter wraps it in
    // an async thunk for the IO contract), so guard the call itself rather
    // than a Promise that does not exist.
    let statik: Awaited<ReturnType<typeof buildStaticPack>>
    try {
      statik = buildStaticPack(workspace)
    } catch {
      statik = { agentsMd: "", claudeMd: "", repoStructure: "", verifyCommand: "" }
    }
    const result = await runCheapestRewrite({
      prompt: ask,
      searchEnabled: input.searchEnabled,
      bluebirdEnabled: input.bluebirdEnabled,
      sessionContext,
      io: {
        // Untrusted workspace search must never turn the on-demand Sol call
        // into a stall: fail open to an empty result, like the first-prompt
        // adapter's grounding path.
        searchCode: async (query, mode, callSignal) => {
          try {
            return await runUnifiedCodeSearch(
              { query, workspace, mode, limit: 10, summary: false },
              mergeSignals(callSignal, input.signal),
            ).then((result) => result.results
              .slice(0, 10)
              .map((hit) => `${hit.file}:${hit.line}\n${hit.snippet}`)
              .join("\n\n"))
          } catch {
            return ""
          }
        },
        // Fail OPEN to a missing rewrite on any inference error: this is an
        // advisory rebrief, NOT the first-prompt path where a thrown
        // `inferSol` aborts before spending the one-shot flag. A rejected
        // Sol must not masquerade as a successful course correction.
        inferSol: async (system, user, callSignal) => {
          try {
            return await input.inferSol(system, user, mergeSignals(callSignal, input.signal))
          } catch {
            return ""
          }
        },
        staticPack: async () => statik,
        // The rebrief is user-triggered and self-bounded; the FIRST-prompt
        // one-shot flag deliberately does not apply.
        hasRewriteRun: async () => false,
        markRewriteRun: async () => {},
        timeoutMs: PI_REBRIEF_TIMEOUT_MS,
        buildSystemPrompt: buildRebriefSystem,
      },
    }).catch(() => ({ brief: null as string | null, timedOut: false }))
    const brief = result.brief?.trim() ?? ""
    // The rewrite is additive: if it misses, the cheap advisory path still
    // goes out.
    return joinRebriefSections(
      brief.length > 0
        ? [brief, findings]
        : [searchTip, steerEnabled ? PI_PROMPT_STEER_GOAL : "", findings],
    )
  } catch {
    // Fail open without a second findings read: consuming here could deliver
    // a finding on a path that produced no rewritten brief.
    return inputRefusal()
  }
}

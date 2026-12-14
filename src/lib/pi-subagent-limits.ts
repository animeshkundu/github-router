/**
 * Generated defaults for pi-subagents' run deadline.
 *
 * Four facts a future reader would otherwise re-litigate:
 * - pi-subagents 0.90.0 exposes NO env var for the run deadline; only its
 *   subagent config file can move the default.
 * - The config file alone does NOT reach every run, which is why the same
 *   value is also written into each generated agent's frontmatter. The two
 *   surfaces cover different runs (see below) and must never disagree.
 * - `timeoutMs` here is the RUN deadline, not the tool-call timeout. The
 *   separate `toolTimeoutMs` key governs individual tool calls.
 * - The validator's ceiling is 2147483647, so 3h (10800000ms) is safe.
 */

/**
 * Long autonomous runs were dying at the built-in 30-minute deadline, so we
 * move the DEFAULT to 3 hours. This only moves the default: on a per-call
 * dispatch the lead's `timeoutMs` (alias `maxRuntimeMs`) still wins in BOTH
 * directions, shorter or longer.
 *
 * Two seams, both needed, neither sufficient:
 * - `extensions/subagent/config.json` (`config.timeoutMs`) reaches foreground
 *   launches of every shape and a plain single-agent async run.
 * - Agent frontmatter `timeoutMs` (`agent.defaultTimeoutMs`) reaches the RUNNER
 *   CHILDREN of an async composite. `buildAsyncRunnerSteps` resolves a child's
 *   deadline as `a.defaultTimeoutMs ?? DEFAULT_ASYNC_TIMEOUT_MS` and never
 *   consults the config default, so a chain/parallel/workflow child would keep
 *   the 30-minute built-in while its parent had NO deadline at all:
 *   `resolveSingleAgentLaunchTimeout` deliberately leaves a composite async top
 *   level unbounded even when `config.timeoutMs` is set. The frontmatter value
 *   wins for the child, and a per-call `timeoutMs` still wins over it.
 */
export const PI_SUBAGENT_DEFAULT_TIMEOUT_MS = 10_800_000

/** Mirror-relative path; Pi resolves it inside the per-launch agent dir. */
export const PI_SUBAGENT_CONFIG_PATH = "extensions/subagent/config.json"

/**
 * The same deadline as an agent-frontmatter line. Derived from the constant so
 * the config file and the agent files cannot drift apart.
 */
export const PI_SUBAGENT_DEADLINE_FRONTMATTER =
  `timeoutMs: ${PI_SUBAGENT_DEFAULT_TIMEOUT_MS}`

/**
 * Per-run cap on logical children in one top-level run tree.
 *
 * pi-subagents admits 64 by default and then fails the dispatch with
 * `RunFanoutLimitError`. One long lead run over a real codebase fans out past
 * that, and the default would silently cap the WORK rather than the cost, so the
 * launcher lifts it. `normalizeMaxSubagentSpawnsPerRun` accepts any positive
 * integer, so there is no ceiling to overshoot.
 *
 * Be precise about what is left: DEPTH is bounded by `PI_SUBAGENT_MAX_DEPTH`
 * (3), and `globalConcurrencyLimit` bounds concurrent top-level async load, but
 * cumulative children per run and per session are UNCAPPED —
 * `maxSubagentSpawnsPerSession` is unlimited by default and the launcher does
 * not set it. A wide, deep fan-out is therefore a real runaway-cost surface;
 * the AIC ledger is where it shows up.
 */
export const PI_SUBAGENT_MAX_SPAWNS_PER_RUN = 1_000_000

/**
 * The subagent limits the launch environment carries. Returned as one object so
 * a test can assert on what the launcher actually exports instead of on source
 * text — deleting a line here is a missing key, not a moved string.
 */
export function buildPiSubagentEnvVars(): Record<string, string> {
  return {
    // Lead -> General-Purpose -> reviewer -> Explore is 3 deep on balanced;
    // the built-in nest guard (2) would fail the deepest edge closed.
    PI_SUBAGENT_MAX_DEPTH: "3",
    PI_SUBAGENT_MAX_SPAWNS_PER_RUN: String(PI_SUBAGENT_MAX_SPAWNS_PER_RUN),
  }
}

/**
 * Merge our run deadline into any existing config, preserving every other
 * user key. Garbage (arrays, null, scalars) is ignored rather than spread.
 * This is the FOREGROUND / plain-async half; the runner-children half is
 * `PI_SUBAGENT_DEADLINE_FRONTMATTER`.
 */
export function buildPiSubagentConfig(existing?: unknown): Record<string, unknown> {
  const base =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {}
  return { ...base, timeoutMs: PI_SUBAGENT_DEFAULT_TIMEOUT_MS }
}

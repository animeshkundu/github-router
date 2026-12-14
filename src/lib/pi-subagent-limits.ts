/**
 * Generated defaults for pi-subagents' run deadline.
 *
 * Three facts a future reader would otherwise re-litigate:
 * - pi-subagents 0.90.0 exposes NO env var for the run deadline; only its
 *   subagent config file can move the default.
 * - `timeoutMs` here is the RUN deadline, not the tool-call timeout. The
 *   separate `toolTimeoutMs` key governs individual tool calls.
 * - The validator's ceiling is 2147483647, so 3h (10800000ms) is safe.
 */

/**
 * Long autonomous runs were dying at the built-in 30-minute deadline, so we
 * move the DEFAULT to 3 hours. This only moves the default: on a per-call
 * dispatch the lead's `timeoutMs` (alias `maxRuntimeMs`) still wins in BOTH
 * directions, shorter or longer. 0.90.0 has no env var for this knob, so the
 * value must live in the generated config file instead.
 */
export const PI_SUBAGENT_DEFAULT_TIMEOUT_MS = 10_800_000

/** Mirror-relative path; Pi resolves it inside the per-launch agent dir. */
export const PI_SUBAGENT_CONFIG_PATH = "extensions/subagent/config.json"

/**
 * Merge our run deadline into any existing config, preserving every other
 * user key. Garbage (arrays, null, scalars) is ignored rather than spread.
 */
export function buildPiSubagentConfig(existing?: unknown): Record<string, unknown> {
  const base =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {}
  return { ...base, timeoutMs: PI_SUBAGENT_DEFAULT_TIMEOUT_MS }
}

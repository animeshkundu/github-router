/**
 * `/exit` for the generated `local:gh-router-pi` extension: a Claude Code
 * parity alias for Pi's built-in `/quit`.
 *
 * Pi quits through `ctx.shutdown()`, the same graceful path `/quit` uses
 * (`interactive-mode.js` calls `shutdown()` directly; upstream's
 * `shutdown-command.ts` example registers a command on `ctx.shutdown()`).
 * Shutdown is deferred until the agent is idle, so the handler only requests
 * it and owns no exit code, timer, confirmation, or proxy-side cleanup.
 *
 * The registration is guarded with `PI_SUBAGENT_CHILD === "1"` for the same
 * reason the prompt-brief seam is: background pi-subagents children load this
 * ambient extension, and a shutdown request fired in a child would kill a
 * supervised task silently. A human in a child still has `/quit`, Ctrl+D and
 * Ctrl+C — the alias is withheld, not the capability.
 *
 * Always on, no flag/profile gating: no dependency on peers, plan mode, search
 * or any package. Fail-open on registration: it sits in try/catch, so a Pi
 * build without `registerCommand` simply has no `/exit` alias.
 */
export function buildPiExitSection(): Array<string> {
  return [
    `  // ---- /exit: Claude Code parity alias for Pi's /quit (always on) ----`,
    `  // ctx.shutdown() is the same graceful path /quit uses: deferred until`,
    `  // idle, with Pi's own session_shutdown cleanup. No proxy-side seam.`,
    `  try {`,
    `    if (process.env.PI_SUBAGENT_CHILD !== "1") {`,
    `      pi.registerCommand("exit", {`,
    `        description: "Exit pi cleanly",`,
    `        handler: async (_args, ctx) => { ctx.shutdown(); },`,
    `      });`,
    `    }`,
    `  } catch {}`,
  ]
}

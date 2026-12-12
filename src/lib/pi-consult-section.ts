/**
 * The Pi extension section that gives a consult a proxy-assembled brief.
 *
 * WHY THIS IS EXECUTABLE AND NOT PROSE. Pi's consultants are MCP tools, so the
 * model writes the brief itself and the conversation never leaves the Pi
 * process — the proxy has no session store to read, so it cannot assemble a
 * curated view on its own. The extension is the only thing that can see
 * `ctx.sessionManager`, and Pi routes every MCP call through its tool pipeline
 * (`docs/mcp.md`: "Extension `tool_call` and `tool_result` handlers … therefore
 * apply to MCP tools").
 *
 * WHY A MUTATION AND NOT A BLOCK. A `tool_call` handler can return
 * `{ block: true, reason }`, but a blocked call "skips execution and
 * `tool_result`. Each of these still gets `tool_execution_end` with an ERROR
 * result" (`docs/extensions.md`). Delivering counsel that way would show the
 * model a tool failure. Mutating `event.input` instead is guaranteed to reach
 * the real invocation — "Mutations to `event.input` affect the actual tool
 * execution … No re-validation is performed after your mutation" — so the
 * existing proxy dispatch stays the single dispatch and the real result comes
 * back as a normal success.
 *
 * WHAT IT APPENDS. The model's own `context` is kept verbatim as the prefix;
 * the serialized session follows between two plain-text markers. The proxy
 * splits on the opener, so its language gate judges only the caller's words and
 * never a repository file that happens to be non-English.
 *
 * FAIL OPEN, ALWAYS. Every path that cannot produce a digest returns
 * `undefined`, leaving the call exactly as it is today.
 */

import {
  CONSULT_DIGEST_CLOSE,
  CONSULT_DIGEST_OPEN,
} from "./consult-digest-sentinels"
import { buildPiConsultDigest } from "./pi-consult-digest"
import { piConsultToolName } from "./pi-tool-name"

/**
 * Character budget for the serialized digest.
 *
 * 96k chars is the 24k-token curated transcript budget the proxy's renderer
 * applies anyway (`resolveCheapestAdvisorTranscriptTokens` default) at the
 * repo's ~4 chars/token heuristic, so this bounds the payload BEFORE it crosses
 * the process boundary while leaving the renderer's own truncation to do the
 * semantic work. The two budgets are deliberately the same size: a payload the
 * renderer would drop is one this side should not have spent a request sending.
 */
const CONSULT_DIGEST_MAX_CHARS = 96_000

/** Entries considered. The renderer truncates inside them; this caps the walk. */
const CONSULT_DIGEST_MAX_ENTRIES = 80

/** The MCP tools whose calls carry a brief a curator can improve. */
const CURATED_CONSULT_TOOLS: ReadonlyArray<string> = [
  // Pi's OWN spelling, not the `mcp.json` server key: Pi sanitizes `-` to `_`
  // when it registers a server tool, so this is the name `event.toolName`
  // carries. Hardcoding the key spelling made this an exact compare against a
  // name nothing ever emits, which silently disabled every curated consult.
  piConsultToolName("advisor"),
  piConsultToolName("oracle"),
]

export function buildPiConsultCurationSection(): Array<string> {
  return [
    `  // Curated consult briefs: enrich the MCP call's own \`context\` argument`,
    `  // with a bounded serialization of this session, so a Pi consultant reads`,
    `  // the SAME layered brief Claude Code's native advisor tool receives.`,
    `  // The proxy splits on the opener marker, renders, and layers; this side`,
    `  // only serializes. A failure here leaves the call exactly as it was.`,
    `  const CONSULT_TOOLS = ${JSON.stringify(CURATED_CONSULT_TOOLS)};`,
    `  const CONSULT_DIGEST_OPEN = ${JSON.stringify(CONSULT_DIGEST_OPEN)};`,
    `  const CONSULT_DIGEST_CLOSE = ${JSON.stringify(CONSULT_DIGEST_CLOSE)};`,
    `  const CONSULT_MAX_CHARS = ${CONSULT_DIGEST_MAX_CHARS};`,
    `  const CONSULT_MAX_ENTRIES = ${CONSULT_DIGEST_MAX_ENTRIES};`,
    `  const buildPiConsultDigest = (${buildPiConsultDigest.toString()});`,
    `  pi.on("tool_call", async (event, ctx) => {`,
    `    try {`,
    `      if (!event || CONSULT_TOOLS.indexOf(event.toolName) === -1) return undefined;`,
    `      const input = event.input;`,
    `      if (!input || typeof input !== "object") return undefined;`,
    `      // tool_call never fires for invalid arguments, and a malformed call`,
    `      // must still reach the proxy so it answers its own validation error`,
    `      // rather than being silently enriched into a different request.`,
    `      if (typeof input.query !== "string" || input.query.trim().length === 0) return undefined;`,
    `      if (typeof input.context !== "string" || input.context.trim().length === 0) return undefined;`,
    `      // Idempotent: a retried or already-enriched call must not nest.`,
    `      if (input.context.indexOf(CONSULT_DIGEST_OPEN) !== -1) return undefined;`,
    `      const sm = ctx && ctx.sessionManager;`,
    `      if (!sm || typeof sm.buildContextEntries !== "function") return undefined;`,
    `      const entries = sm.buildContextEntries();`,
    `      if (!Array.isArray(entries) || entries.length === 0) return undefined;`,
    `      const digest = buildPiConsultDigest(entries, {`,
    `        maxChars: CONSULT_MAX_CHARS,`,
    `        maxEntries: CONSULT_MAX_ENTRIES,`,
    `      });`,
    `      if (!Array.isArray(digest) || digest.length === 0) return undefined;`,
    `      const payload = JSON.stringify(digest);`,
    `      if (payload.length < 4) return undefined;`,
    `      input.context = input.context`,
    `        + "\\n\\n" + CONSULT_DIGEST_OPEN`,
    `        + "\\n" + payload`,
    `        + "\\n" + CONSULT_DIGEST_CLOSE;`,
    `      // No block: returning undefined lets the real MCP call run, so the`,
    `      // proxy still dispatches exactly once and the model sees a normal`,
    `      // result rather than a blocked-call error.`,
    `      return undefined;`,
    `    } catch {`,
    `      return undefined;`,
    `    }`,
    `  });`,
    ``,
  ]
}

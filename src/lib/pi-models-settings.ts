import {
  EXPLAIN_PLAINLY_LINE,
  FRESH_CONSULT_CONTRACT,
  FRESH_LOCAL_CONSULT_CONTRACT,
} from "./claude-md-injection"
import { LOCAL_CONSULT_REDACTION_LINE } from "./local-consult-redaction"
import { profileDescriptor } from "./launch-profile"
import { LOCAL_CONSULT_MODELS } from "./local-consult-models"
import { LOCAL_PROFILE_TIER_MODELS } from "./local-profile-contract"
import { piConsultToolName } from "./pi-tool-name"
import {
  PI_DATA_READ_EXTENSION_AGENT_REF,
  PI_DATA_WRITE_EXTENSION_AGENT_REF,
} from "./pi-child-tools"
import { PI_SEARCH_EXTENSION_AGENT_REF } from "./pi-search-tools"
import { PI_SUBAGENT_DEADLINE_FRONTMATTER } from "./pi-subagent-limits"
import { LAUNCH_SECRET_HEADER } from "./messages-identity-preflight"
import {
  balancedContractFor,
  cheapestContractFor,
  consultIsCurated,
  consultIsLocalTransport,
  isBalancedFamily,
  isCheapestFamily,
  isLocalFamily,
  localContractFor,
  type LocalProfileId,
} from "./profile-family"
import { PI_MIN_VERSION } from "./pi-version-check"
import { piContextWindowFor } from "./pi-tier-windows"

export type PiProfileId =
  | "cheapest"
  | "cheapest2"
  | "balanced"
  | "balanced2"
  | LocalProfileId

/** Minimal catalog view the Pi builders need (adapted from state.models). */
export interface PiCatalogModel {
  id: string
  maxContextTokens: number
  maxPromptTokens: number
  maxOutputTokens?: number
  efforts: ReadonlyArray<string>
  /** Canonical endpoint kinds, e.g. "responses" | "chat" | "messages". */
  endpoints: ReadonlyArray<string>
  /**
   * Whether the model accepts image input (`supports.vision`). Absent
   * means unknown — models.json fails OPEN (`["text","image"]`) so Pi's
   * native image paths (@path/--file/paste/read) stay available and the
   * proxy preflight remains the backstop. Only an explicit `false`
   * advertises text-only.
   */
  vision?: boolean
  /** Decoded-byte per-image limit (`limits.vision.max_prompt_image_size`). */
  maxImageBytes?: number
  /**
   * Per-1M USD costs (converted from catalog units by the launcher).
   * All-or-nothing: Pi silently rejects the whole provider when any of
   * the four figures is missing, so the launcher emits `cost` only when
   * input, output, cacheRead AND cacheWrite are all known.
   */
  cost?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
}

/**
 * Pi thinking levels that can appear in `thinkingLevelMap`. `off` is
 * omitted: it means "no reasoning" and is never mapped to a provider
 * value.
 */
export const PI_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const

/**
 * Build a Pi `thinkingLevelMap` from a catalog `reasoning_effort`
 * allowlist: supported levels map to themselves, unsupported to `null`
 * (Pi hides them in `/thinking`). Returns `undefined` when the catalog
 * carries no effort signal so Pi falls back to its own defaults rather
 * than a guessed map.
 */
export function piThinkingLevelMapFor(
  efforts: ReadonlyArray<string> | undefined,
): Record<string, string | null> | undefined {
  if (!efforts || efforts.length === 0) return undefined
  const set = new Set(efforts)
  const map: Record<string, string | null> = {}
  for (const level of PI_THINKING_LEVELS) {
    map[level] = set.has(level) ? level : null
  }
  return map
}

/**
 * Fallback Pi window (tokens) when a model has no pinned cheap-tier
 * threshold. Per-model rows use `piContextWindowFor` (tier threshold);
 * this constant remains the floor no role drops below.
 */
export const PI_PROFILE_CONTEXT_TOKENS = 200_000 as const

/**
 * Pi's own window for the LOCAL family (`-m local`, `-m local2`).
 *
 * 272K, not 200K, and deliberately NOT `LOCAL_PROFILE_LEAD_CONTEXT_TOKENS`:
 * that constant is the *Claude Code client's* window, pinned at 200K by the
 * seeded `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`, and nothing in this module can
 * move it. Two clients, two windows, both true.
 *
 * The choice is policy, not measurement. Measured on the live endpoint this
 * session: 105K–720K input is accepted verbatim, 730K+ is
 * `400 prompt is too long`, so the real ceiling is ~720K and 272K sits at a
 * 2.6× margin. 272K is also the Copilot Default-tier boundary the roster
 * already uses (`PI_TIER_THRESHOLDS`), so every Pi profile in this repo now
 * budgets against the same number instead of two conventions.
 *
 * The 272K window stays the budget for EVERY ordinary turn. The summarization
 * request alone is given a temporary larger window by the generated extension
 * (`PI_LOCAL_COMPACTION_CONTEXT_WINDOW`: a per-request model clone, never a
 * change to this row) — see `src/lib/pi-local-compaction.ts`. That is what
 * lets the trigger move back up to 85% without the clamp eating the budget.
 */
export const PI_LOCAL_CONTEXT_TOKENS = 272_000 as const

/**
 * Temporary window for the SUMMARIZATION request only (local family).
 *
 * Pi's clamp is `room = window − input − max(4096, 15% of input)`. With the
 * 272K row, a summary whose input is 211 200 (the 85% trigger minus
 * `keepRecentTokens`) is clamped to 31 744 `budget_tokens` whatever the launch
 * configured. The bumped clone delivers the full 131 072 budget for any input
 * up to 232 960 (`(400000 − 132096) / 1.15`) and the endpoint accepts far
 * more than the resulting ~342K (measured: 105K–720K input accepted, 1M per
 * the operator).
 */
export const PI_LOCAL_COMPACTION_CONTEXT_WINDOW = 400_000 as const

/**
 * Temporary output cap for the SUMMARIZATION request only (local family).
 * Pi's Anthropic provider sends `budget_tokens = min(budget, max_tokens −
 * 1024)` (MIN_ANSWER_TOKENS), so the 131 072 budget needs max_tokens ≥
 * 132 096. The row's own 128 000 cap (`PI_MAX_TOKENS_FALLBACK`) would trim
 * the delivered budget to 126 976.
 */
export const PI_LOCAL_COMPACTION_MAX_TOKENS = 132_096 as const

/** Provider key used in models.json and agent `provider/model` references. */
export const PI_PROVIDER_NAME = "gh-router" as const

const PI_MIN_VERSION_NOTE = `Requires Pi >= ${PI_MIN_VERSION} and Node >= 22.19.`

/**
 * The tool-preference steer the digest carries.
 *
 * Pi's own per-tool guidelines cover `read`/`write`/`edit` but leave `grep`,
 * `find` and `ls` with empty arrays (`dist/core/tools/*.js`), and its "use bash
 * for ls, rg, find" rule fires only when those dedicated tools are ABSENT
 * (`dist/core/system-prompt.js:46`). A launch with all eight active is told
 * nothing, so the digest has to say it.
 *
 * Both halves are load-bearing. The first half stops the model shelling out to
 * `sed`/`cat`/`python` for work the dedicated tools do better and with the
 * harness's own approval and diff handling. The second half exists because the
 * first is not true without it: a `jq` pipeline over a JSON blob, an `ast-grep`
 * structural query, `git log -S`, or a build/test command all belong in bash,
 * and a blanket "never shell out" would make the agent worse at exactly the
 * tasks where the shell is the right instrument. Naming the tools is the point
 * — "use the best tool" alone gives no signal.
 *
 * Single constant so the test suite pins one sentence rather than scraping the
 * digest for keywords.
 */
export const PI_TOOL_PREFERENCE_LINE =
  "- Reach for the dedicated tool first: `read`/`write`/`edit` for files, `grep`/`find`/`ls` for search. They bring the harness's own approvals and diffs, and `grep` already runs ripgrep. Keep the shell for the work it does best: `jq` over JSON, `ast-grep` for structure, `git`, and the build and test commands."

/**
 * The search-order steer, emitted whenever the `code` tool is in the roster.
 *
 * Two variants, because the tool answers with two different engines and a
 * digest that claims the wrong one is worse than silence. `semanticReady`
 * (the launch opted into `--search` or Bluebird) selects the first; every
 * other launch gets the second. The lexical variant is the default so the
 * digest never claims a meaning-ranked index that nothing provisioned: the
 * stock launch publishes `code` (`pi-mcp-config.ts` pushes the `search` group
 * unconditionally) while `--search` defaults off, so this is the common path.
 *
 * Both variants carry the same four jobs that ranking cannot do — every
 * occurrence, an exact token, a regex, a filename — because the tool's own
 * description is read once at roster time while the digest is read every
 * turn, and without the split the model greps for concepts and reads the
 * whole tree for symbols. Both also carry the `tool_search` hint: the server is
 * published with `exposure: "deferred"`, so the tool does not exist in the
 * model's surface until it loads it, and naming `code` alone is a dead pointer.
 *
 * Neither variant claims why a fallback happened. `lexical-fallback` is
 * returned both mid-index and when ColBERT is disabled or unprovisioned
 * (`unified-code-search.ts`: `semanticOffNotice()` rides the same source
 * label), so the text says what the label means and leaves the cause to the
 * `notice`.
 */
export const PI_SEARCH_ORDER_LINE =
  "- Search `code` first, before reading broadly: load it with `tool_search`, then ask it in `semantic` mode for intent and in `lexical`/`exact` mode for a symbol, file, error, route, flag, or config key. It ranks the whole tree and hands back a few files, which is how one call finds where something lives. `source`/`notice` say which engine answered, so a `lexical-fallback` means semantic did not run rather than that the symbol is absent. Take the questions ranking cannot answer to the `grep` tool, which runs ripgrep: every occurrence, an exact token, a regex, a filename. `rg -uu` is the only search that needs bash."

/**
 * The Bluebird arm, for a launch whose `code` tool is served by the Azure DevOps
 * index instead of ColBERT.
 *
 * A separate line rather than a variant of {@link PI_SEARCH_ORDER_LINE}, because
 * the two engines differ in the one thing the model acts on: Bluebird keeps
 * `semantic` and `lexical`, but it has NO local fallback, so a failure arrives as
 * `source:"error"` with the cause in `notice`. Reusing the ColBERT line would tell
 * the model to read a `lexical-fallback` this path cannot emit and to keep
 * rephrasing a query whose actual problem is auth or an unreachable service.
 * `exact`, `regex`, and `ast` stay on the local live tree in both arms.
 */
export const PI_SEARCH_ORDER_BLUEBIRD_LINE =
  "- Search `code` first, before reading broadly: load it with `tool_search`. This launch indexes the repository in Azure DevOps, so `semantic` mode (the default) ranks by meaning for intent questions and `lexical` mode runs the indexed keyword search for a symbol, file, error, route, flag, or config key. `exact`, `regex`, and `ast` run on the local tree. The response `source` says which path answered, and `error` means the service or its credentials need attention rather than that the query needs rewording: read `notice` for the cause. Take the questions ranking cannot answer to the `grep` tool, which runs ripgrep: every occurrence, an exact token, a regex, a filename. `rg -uu` is the only search that needs bash."

/** The lexical-backend sibling of {@link PI_SEARCH_ORDER_LINE}, for a launch
 *  whose `code` tool answers without a semantic index. */
export const PI_SEARCH_ORDER_LEXICAL_LINE =
  "- Search `code` first, before reading broadly: load it with `tool_search`. This launch answers lexically, and `--search` adds the semantic index, so a `lexical-fallback` source is the expected state and the answer still stands. Take the questions ranking cannot answer to the `grep` tool, which runs ripgrep: every occurrence, an exact token, a regex, a filename."

/**
 * The batching steer. Pi runs every tool call from one assistant message
 * concurrently with no semaphore (`src/vendor/pi/agent/agent-loop.ts`,
 * `executeToolCallsParallel` -> `Promise.all`), and its own system prompt never
 * mentions batching, so a model that issues one call per turn pays a full
 * round trip per lookup. The same economy exists one level down: Pi's `bash`
 * takes a whole command STRING and spawns a shell with it
 * (`dist/core/tools/bash.js`: `command: Type.String` -> `spawn(shell, [...,
 * command])`), so several independent commands can ride one call. The
 * `&&`/`;` split is not pedantry — `a && b` fails closed when `a` fails, `a; b`
 * still runs `b`, and which one is correct depends on whether `b` assumes `a`
 * succeeded. The tail is not a hedge either: two edits of the same file in one
 * batch race, and a call whose arguments come from an earlier result cannot be
 * batched at all.
 */
export const PI_PARALLEL_TOOL_LINE =
  "- Batch independent tool calls into one message: they run concurrently, so N reads, searches, or `ls` calls cost one round trip instead of N turns. The shell saves the same round trip one level down, so chain independent commands into one `bash` call (`a && b` when `b` needs `a` to have succeeded, `a; b` when both should run regardless). Keep dependent calls, and two edits of the same file, in separate turns."

/**
 * The bounded-call steer. `timeout` is the ONLY per-call bound Pi exposes, and
 * only `bash`/`powershell` take it; its schema documents "no default timeout"
 * (`dist/core/tools/bash.js`), so an unbounded command can hold the turn
 * indefinitely. There is no global tool timeout, concurrency cap, or
 * forced-sequential setting in `schemas/settings.schema.json`, and the model
 * cannot cancel a running call (`killProcessTree` runs at the bound or on the
 * user's abort), so the instruction is to choose the bound up front rather
 * than to stop a call later: an expired bound kills the process tree and
 * returns, which is the outcome the digest wants.
 */
export const PI_TOOL_TIMEOUT_LINE =
  "- Pass `timeout` (seconds) to `bash` and `powershell`: neither has a default, and the process is killed at the bound instead of running on. An expired bound tells you the command was too broad, so narrow it and re-issue; when the work is genuinely long, set the bound past the expected run."

/**
 * The Copilot-backed family contract for a Pi profile. `cheapest2` and
 * `balanced2` are derived from their bases, so every resolver below reads one
 * object and a `-2` launch cannot pick up a base literal by omission.
 *
 * Typed to exclude the local family: `LOCAL_PROFILE_CONTRACT` has no
 * `leadEffort` at all (the local endpoint's effort ladder is unknown), so
 * reading that field through a widened union would be a compile hazard. Only
 * the callers that need `leadEffort` use this narrower accessor.
 */
type PiCopilotProfileId = Exclude<PiProfileId, LocalProfileId>

function piCopilotContractFor(profileId: PiCopilotProfileId) {
  return isCheapestFamily(profileId)
    ? cheapestContractFor(profileId)
    : balancedContractFor(profileId)
}

/**
 * The family contract for a Pi profile, across all three families. Local is a
 * third family, not a cheapest sibling: its egress and model ids differ even
 * though it inherits the cheapest roster and prose. Only the fields common to
 * every family are reachable here.
 */
function piContractFor(profileId: PiProfileId) {
  return isLocalFamily(profileId)
    ? localContractFor(profileId)
    : piCopilotContractFor(profileId)
}

export function piLeadModel(profileId: PiProfileId): string {
  return piContractFor(profileId).models.lead
}

/**
 * Pi's default thinking level for the lead.
 *
 * Local profiles answer `high` because that is the reachable ceiling, not a
 * guess about the server: Pi exposes `xhigh`/`max` only when a row's
 * `thinkingLevelMap` explicitly defines them, and the local rows deliberately
 * carry no map (we do not assume the endpoint's effort ladder), so
 * `clampThinkingLevel` walks any higher request down to `high`.
 */
export function piLeadThinking(profileId: PiProfileId): string {
  return isLocalFamily(profileId)
    ? "high"
    : piCopilotContractFor(profileId).leadEffort
}

/**
 * The `peers` persona allow-list this profile registers with the launch
 * registry, or `undefined` when every persona is reachable.
 *
 * Pi's discovery prose (a group's `mcp.json` description) and its skills are
 * the model's only signal for what a group holds, so they have to be derived
 * from the same list the MCP handler enforces. A group described with personas
 * the launch filters out sends the model hunting for tools that answer
 * -32601. Every pinned profile registers a list; `local` names both local-
 * transport consultants, and `local2` names its two Copilot-served ones.
 */
export function piPersonaAllowlist(
  profileId: PiProfileId,
): ReadonlySet<string> | undefined {
  return profileDescriptor(profileId).personaAllowlist
}

/** Whether the `oracle` MCP tool is callable on this profile (Copilot-served
 *  on most profiles, local-transport on `local`/`cheaplocal`). */
export function piOracleToolReachable(profileId: PiProfileId): boolean {
  const allowlist = piPersonaAllowlist(profileId)
  return allowlist === undefined || allowlist.has("oracle")
}

/** Whether the `advisor` MCP tool is callable on this profile (Copilot-served
 *  on most profiles, local-transport on `local`/`cheaplocal`). */
export function piAdvisorToolReachable(profileId: PiProfileId): boolean {
  const allowlist = piPersonaAllowlist(profileId)
  return allowlist === undefined || allowlist.has("advisor")
}

/**
 * Whether this profile has a consultant at all.
 *
 * Every Pi profile does. `local` used to be the exception on the reading that
 * the Oracle is necessarily a Copilot call — it is not: the contract's
 * `consultTransport` decides, and `local` declares `"local"`, so its Oracle is
 * a consult of the same endpoint its lead already uses. The role therefore
 * exists on every profile and `piOracleModel` never returns `undefined` for one
 * of them; the transport, not the presence, is what differs.
 */
export function piOracleEnabled(_profileId: PiProfileId): boolean {
  return true
}

/**
 * Which model answers the Oracle.
 *
 * The Oracle is the `mcp__gh_router_peers__oracle` MCP tool (see
 * `./pi-tool-name` for why the spelling differs from the `mcp.json` key); this is the model
 * that tool dispatches, rendered into the mirror's `models.json` so the row has
 * a live id to resolve. Always a real id: a Copilot slug on every profile whose
 * consult is billed, and the opaque `oracle` id on `local`, whose consult goes
 * to the local endpoint like the rest of its turns. The transport is not
 * this function's business — `piContractFor(profileId).consultTransport` is —
 * so a caller that needs to know where the consult runs must ask the contract.
 */
export function piOracleModel(profileId: PiProfileId): string | undefined {
  return piOracleEnabled(profileId)
    ? piContractFor(profileId).oracleModel
    : undefined
}

export function piOracleThinking(profileId: PiProfileId): string | undefined {
  return piOracleEnabled(profileId)
    ? piContractFor(profileId).oracleEffort
    : undefined
}

/**
 * Advisor row. Cheapest-family launches and both local profiles carry one;
 * `balanced` is advisor-free by design. `local` and `cheaplocal` answer from
 * the local endpoint under the opaque id it publishes; `local2` is
 * Copilot-served (`gpt-6.2-sol`).
 *
 * `cheaplocal` never reaches this function through Pi's launcher: `pi.ts`
 * refuses that launch outright (`Pi's model settings bind one provider per
 * profile`), so its Advisor has no Pi row today. The contract call below would
 * answer for it if Pi ever supported the profile — the transport branch, not
 * this signature, is what would need to change then.
 */
export function piAdvisorModel(
  profileId: PiProfileId,
): { model: string; thinking: string } | undefined {
  if (isCheapestFamily(profileId)) {
    const contract = cheapestContractFor(profileId)
    return { model: contract.advisorModel, thinking: contract.advisorEffort }
  }
  if (isLocalFamily(profileId)) {
    const contract = localContractFor(profileId)
    return { model: contract.advisorModel, thinking: contract.advisorEffort }
  }
  return undefined
}

export interface PiNativeRole {
  name: "Explore" | "General-Purpose" | "reviewer"
  model: string
  thinking: string
  readOnly: boolean
}

export function piNativeRoles(profileId: PiProfileId): Array<PiNativeRole> {
  const { nativeModels, nativeEfforts: efforts } = piContractFor(profileId)
  return [
    {
      name: "Explore",
      model: nativeModels.Explore,
      thinking: efforts.Explore,
      readOnly: true,
    },
    {
      name: "General-Purpose",
      model: nativeModels["General-Purpose"],
      thinking: efforts["General-Purpose"],
      readOnly: false,
    },
    {
      name: "reviewer",
      model: nativeModels.reviewer,
      thinking: efforts.reviewer,
      readOnly: true,
    },
  ]
}

/**
 * Every model id Pi must see for this profile. Peerless launches
 * (`peers: false`) register the lead only — no peer or native-role model
 * is consumed, so none is exposed to the picker or budgeted.
 */
export function piProfileModelIds(
  profileId: PiProfileId,
  opts: { peers?: boolean } = {},
): Array<string> {
  const ids = new Set<string>([piLeadModel(profileId)])
  if (opts.peers !== false) {
    const oracle = piOracleModel(profileId)
    if (oracle) ids.add(oracle)
    for (const r of piNativeRoles(profileId)) ids.add(r.model)
    const advisor = piAdvisorModel(profileId)
    if (advisor) ids.add(advisor.model)
  }
  return [...ids]
}

export type PiModelApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"

export interface PiModelsJson {
  providers: Record<
    string,
    {
      baseUrl: string
      api: PiModelApi
      apiKey: string
      /** Send the dummy bearer; the proxy ignores auth but Pi treats
       *  auth-present providers as picker-usable. */
      authHeader: true
      models: Array<{
        id: string
        name: string
        reasoning: true
        input: Array<string>
        contextWindow: number
        /** Pi requires an output limit; the proxy 400s values < 16. */
        maxTokens: number
        cost?: {
          input: number
          output: number
          cacheRead?: number
          cacheWrite?: number
        }
        /**
         * Maps Pi thinking levels to provider values; `null` hides the
         * level in `/thinking`. Derived from the catalog
         * `reasoning_effort` allowlist; omitted when the catalog carries
         * no effort signal.
         */
        thinkingLevelMap?: Record<string, string | null>
        /**
         * Per-model image encode budget so Pi resizes BEFORE sending
         * instead of the proxy dropping after sending. Conservative
         * docs-example values (1568px, 512KiB encoded, q75) clamped
         * further when a model publishes a smaller image-size limit.
         */
        inputLimits?: {
          images?: {
            resize?: {
              maxWidth?: number
              maxHeight?: number
              maxBytes?: number
              jpegQuality?: number
            }
          }
        }
        /** Per-model API override (documented Pi capability) for a
         *  future chat-served model on this provider. Omitted when it
         *  matches the provider default. */
        api?: PiModelApi
        /**
         * Per-model base URL. Pi resolves `definition.baseUrl ??
         * provider.baseUrl`, so a local provider whose rows do not all
         * speak the same wire format sets the root each row needs. A row
         * that inherits the provider value omits this.
         */
        baseUrl?: string
        /**
         * Per-model extra request headers. Pi's runtime merges these into the
         * auth headers it would otherwise send (`Models.getAuth`), which is
         * the only header path provable in the vendored slice — a
         * provider-level `headers` key is not. Local profiles use it to carry
         * the stable per-conversation session id the endpoint routes and
         * caches by.
         */
        headers?: Record<string, string>
      }>
    }
  >
}

/**
 * Conservative per-model image resize Pi applies before sending.
 * Docs-example values: 1568px, 512KiB encoded payload, JPEG quality 75.
 * Well under Copilot's 3MiB decoded limit and ample for UI screenshots
 * (measured ~35KB PNG), so sends stay fast and cheap. A model publishing
 * a smaller `max_prompt_image_size` clamps `maxBytes` further via
 * `piImageResizeFor` (encoded budget scaled from the decoded limit).
 */
export const PI_IMAGE_RESIZE_MAX_WIDTH: number = 1568
export const PI_IMAGE_RESIZE_MAX_HEIGHT: number = 1568
export const PI_IMAGE_RESIZE_MAX_BYTES: number = 524288
export const PI_IMAGE_RESIZE_JPEG_QUALITY: number = 75

/**
 * Derive the `inputLimits.images.resize` budget for a model row.
 * Returns `undefined` for text-only models (explicit `vision === false`).
 * Otherwise the conservative defaults, with `maxBytes` clamped to the
 * decoded catalog limit scaled to encoded units when that limit is
 * smaller than the default budget.
 */
export function piImageResizeFor(
  vision: boolean | undefined,
  maxImageBytes: number | undefined,
): PiModelsJson["providers"][string]["models"][number]["inputLimits"] | undefined {
  if (vision === false) return undefined
  let maxBytes = PI_IMAGE_RESIZE_MAX_BYTES
  if (
    typeof maxImageBytes === "number"
    && Number.isFinite(maxImageBytes)
    && maxImageBytes > 0
  ) {
    // Encoded payload inflates ~4/3 over decoded bytes; scale the
    // decoded catalog limit into encoded units before clamping.
    const scaled = Math.floor(maxImageBytes * 4 / 3)
    if (scaled < maxBytes) maxBytes = Math.max(scaled, 1)
  }
  return {
    images: {
      resize: {
        maxWidth: PI_IMAGE_RESIZE_MAX_WIDTH,
        maxHeight: PI_IMAGE_RESIZE_MAX_HEIGHT,
        maxBytes,
        jpegQuality: PI_IMAGE_RESIZE_JPEG_QUALITY,
      },
    },
  }
}

/**
 * Derive a per-model Responses/Completions API from catalog endpoints.
 * Returns `undefined` when the catalog carries no endpoint signal so the
 * caller falls back to the provider default. A Responses-capable model
 * stays on the provider default; a chat-only model overrides to
 * completions.
 */
export function piApiForEndpoints(
  endpoints: ReadonlyArray<string> | undefined,
): PiModelApi | undefined {
  if (!endpoints || endpoints.length === 0) return undefined
  const lower = endpoints.map((e) => e.toLowerCase())
  const hasResponses = lower.some((e) => e.includes("responses"))
  if (hasResponses) return "openai-responses"
  if (lower.some((e) => e.includes("chat") || e.includes("completion"))) {
    return "openai-completions"
  }
  return undefined
}

/**
 * Fallback per-request output cap when the catalog carries no
 * max_output_tokens. Matches the documented Luna/Grok 128K ceiling;
 * the live catalog always wins. Never below the proxy's 16-token floor.
 */
export const PI_MAX_TOKENS_FALLBACK = 128_000 as const

/** Catalog price units per USD (billing-doc USD x 100 — verified on
 *  luna/sol/opus live-vs-doc pairs). Pi cost metadata wants USD/1M;
 *  the ratio is spike-verified against the footer math at runtime. */
export const PI_CATALOG_UNITS_PER_USD = 100 as const

export interface PiCatalogTokenPrices {
  batch_size?: number
  input_price?: number
  output_price?: number
  cache_price?: number
  cache_read_price?: number
  cache_write_price?: number
}

/**
 * Per-1M USD cost for a models.json row, or undefined when unknown.
 *
 * ALL-OR-NOTHING (verified live): Pi silently rejects the entire
 * provider when any of the four figures is missing, surfacing only as
 * `Unknown provider`. A missing figure therefore omits `cost`
 * entirely — guessing zero would under-report real spend, and a
 * partial object breaks the launch.
 */
export function piUsdCostFor(
  prices: PiCatalogTokenPrices | undefined,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  const batch = prices?.batch_size
  const usdPer1M = (v: number | undefined): number | undefined =>
    typeof batch === "number" && Number.isSafeInteger(batch) && batch > 0
    && typeof v === "number" && Number.isFinite(v) && v >= 0
      ? v / 1e9 * 1e6 / batch / PI_CATALOG_UNITS_PER_USD
      : undefined
  const input = usdPer1M(prices?.input_price)
  const output = usdPer1M(prices?.output_price)
  const cacheRead = usdPer1M(prices?.cache_read_price ?? prices?.cache_price)
  const cacheWrite = usdPer1M(prices?.cache_write_price)
  if (
    input === undefined
    || output === undefined
    || cacheRead === undefined
    || cacheWrite === undefined
  ) {
    return undefined
  }
  return { input, output, cacheRead, cacheWrite }
}

/**
 * Build the `models.json` provider entry pointing Pi at the running
 * proxy as an ordinary OpenAI-compatible endpoint (the documented
 * provider-override pattern — no extension needed).
 *
 * The provider speaks `openai-responses`: every roster model is
 * Responses-only on Copilot, and Pi POSTs `{baseUrl}/responses` for
 * that API — i.e. our `/v1/responses`, the Codex-proven path. Sending
 * these models to `/v1/chat/completions` is a Copilot 400 (observed).
 * A model whose catalog endpoints lack Responses (future chat-served
 * model) overrides per-model via `piApiForEndpoints`.
 *
 * Every row is BARE (no `[1m]`) with its cheap-tier window from
 * `piContextWindowFor` (272K Luna/Sol, 200K Grok/unknown): Pi budgets
 * `contextWindow` per model, so each role gets its cheapest tier and
 * Long-tier (2x) pricing is structurally unreachable.
 *
 * Vision is fail-open: only an explicit catalog `vision === false`
 * advertises `["text"]`; unknown models advertise `["text","image"]`
 * so Pi's native image paths (@path/--file/paste/read) stay available
 * and the proxy vision preflight (drop-with-note + learned upstream
 * ceilings) remains the backstop. Vision rows also carry
 * `inputLimits.images.resize` so Pi resizes before sending instead of
 * paying a send-then-drop round trip, and `thinkingLevelMap` from the
 * catalog `reasoning_effort` allowlist so Pi never offers an effort
 * tier Copilot would 400.
 *
 * LOCAL PROFILES speak `anthropic-messages` instead: the provider default
 * becomes Anthropic's wire format, the five `local` rows (three tier ids plus
 * the two consult ids) are the endpoint's own ids and stay on it, and every
 * Copilot-served row (the local2 advisor, which is the only Copilot row a
 * local profile has) is
 * pinned to `openai-responses`. That split is load-bearing: a Copilot row
 * left on the provider default would send a real Copilot model id to the
 * LOCAL server,
 * while the tier rows must never be diverted to `/v1/responses` (that route
 * always leaves for Copilot). Catalog endpoint discovery cannot make this
 * call — a local id has no catalog entry, and a Copilot id's endpoints
 * describe Copilot, not whatever is behind the local port. The tier rows
 * also carry the launch's stable session id as a per-model header, since
 * the endpoint requires one for routing and prompt caching, plus the launch
 * secret that makes the proxy route them locally at all (see
 * `launchSecret` below).
 *
 * The two wire formats also disagree about where the version prefix lives,
 * so the local provider's base URL is the proxy ORIGIN and each
 * Copilot-served row overrides it with the `/v1` root.
 */
export function buildPiModelsJson(opts: {
  serverUrl: string
  profileId: PiProfileId
  catalog?: ReadonlyArray<PiCatalogModel>
  peers?: boolean
  /** Provider-level API; uniform Responses roster needs no overrides. */
  api?: PiModelApi
  apiOverrides?: Readonly<Record<string, PiModelApi>>
  /**
   * Stable per-conversation id. Local profiles send it as
   * `x-claude-code-session-id` on the tier rows, matching what the Claude
   * Code launcher's own local egress sends.
   */
  sessionId?: string
  /**
   * The launch's `/v1/messages` identity secret. Local tier rows send it as
   * `X-GH-Router-Launch-Secret` so the proxy binds them to a `local`/`local2`
   * launch; unbound traffic is treated as BYO and routed to Copilot, where a
   * bare `opus` id does not exist. Copilot-served rows deliberately omit it.
   */
  launchSecret?: string
}): PiModelsJson {
  const origin = opts.serverUrl.replace(/\/+$/, "")
  const local = isLocalFamily(opts.profileId)
  // The two wire formats append their own versioned path to the base URL:
  // Pi's OpenAI client POSTs `{baseUrl}/responses` (so the root must carry
  // `/v1`, our `/v1/responses`), while its bundled Anthropic client POSTs
  // `{baseUrl}/v1/messages` (so the root must NOT). Measured against the
  // installed Pi bundle: a local provider left on the `/v1` root requested
  // `/v1/v1/messages` and the proxy answered 404. Copilot-served rows keep
  // the Responses root per model.
  const responsesBaseUrl = `${origin}/v1`
  const providerBaseUrl = local ? origin : responsesBaseUrl
  const providerApi: PiModelApi =
    opts.api ?? (local ? "anthropic-messages" : "openai-responses")
  const localTierIds = new Set<string>([
    ...Object.values(LOCAL_PROFILE_TIER_MODELS),
    ...Object.values(LOCAL_CONSULT_MODELS),
  ])
  const sessionId = opts.sessionId?.trim()
  const launchSecret = opts.launchSecret?.trim()
  const localHeaders =
    local && (sessionId || launchSecret)
      ? {
          ...(sessionId ? { "x-claude-code-session-id": sessionId } : {}),
          ...(launchSecret ? { [LAUNCH_SECRET_HEADER]: launchSecret } : {}),
        }
      : undefined
  return {
    providers: {
      [PI_PROVIDER_NAME]: {
        baseUrl: providerBaseUrl,
        api: providerApi,
        apiKey: "dummy",
        authHeader: true as const,
        models: piProfileModelIds(opts.profileId, { peers: opts.peers }).map((id) => {
          const isLocalTier = local && localTierIds.has(id)
          const entry = opts.catalog?.find((m) => m.id === id)
          const out = entry?.maxOutputTokens
          const maxTokens =
            typeof out === "number" && Number.isFinite(out) && out >= 16
              ? Math.floor(out)
              : PI_MAX_TOKENS_FALLBACK
          const endpointApi = piApiForEndpoints(entry?.endpoints)
          const override = local
            ? isLocalTier
              ? undefined
              : ("openai-responses" as const)
            : (opts.apiOverrides?.[id] ?? endpointApi)
          const thinkingLevelMap = piThinkingLevelMapFor(entry?.efforts)
          const inputLimits = piImageResizeFor(entry?.vision, entry?.maxImageBytes)
          return {
            id,
            name: id,
            reasoning: true as const,
            input: entry?.vision === false ? ["text"] : ["text", "image"],
            // Local rows carry the Pi-only 272K window. `piContextWindowFor`
            // reads the Copilot cheap-tier table, which knows nothing about
            // the local endpoint (its five ids are not in it) and would fall
            // back to 200K — the window this change exists to raise. A local2
            // Copilot row (its Sol consultant) is NOT `isLocalTier`, so it
            // keeps the tier table's number.
            contextWindow:
              local && isLocalTier
                ? PI_LOCAL_CONTEXT_TOKENS
                : piContextWindowFor(id, entry?.maxContextTokens),
            maxTokens,
            ...(entry?.cost ? { cost: entry.cost } : {}),
            ...(isLocalTier && localHeaders ? { headers: localHeaders } : {}),
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            ...(inputLimits ? { inputLimits } : {}),
            ...(override && override !== providerApi ? { api: override } : {}),
            ...(local && !isLocalTier ? { baseUrl: responsesBaseUrl } : {}),
          }
        }),
      },
    },
  }
}

export interface PiCompactionSettings {
  enabled: true
  reserveTokens: number
  keepRecentTokens: number
  modelOverrides: Record<
    string,
    { reserveTokens: number; keepRecentTokens: number }
  >
}

/**
 * Local-family compaction reserve: a flat 40 800 tokens for the 272K window —
 * an 85% trigger (231 200).
 *
 * The Copilot derivation below optimises for a price cliff; the local
 * endpoint has none, so the binding constraint there is the summarization
 * request itself. Measured on the live endpoint (`https://…:11111`):
 * with `thinking` enabled the generated ceiling is `thinking.budget_tokens`,
 * NOT `max_tokens` — `max_tokens=25904, budget=16384` stops at exactly
 * 16384 output tokens with `stop_reason: max_tokens`, and `budget=30000`
 * returns 30000. Pi then maps that stop to `length` and
 * `getSummarizationFailure` refuses the truncated summary
 * (`generation hit the token cap and the summary is incomplete`).
 *
 * The reserve is **flat**, not a ratio, and 85% is affordable only because
 * the generated extension gives the summarization request its own temporary
 * window (`PI_LOCAL_COMPACTION_CONTEXT_WINDOW` = 400K, maxTokens 132 096).
 * With the 272K window, a summary input of `231 200 − 20 000 = 211 200` was
 * clamped to the 31 744 floor no matter what budget the launch configured;
 * the bumped clone delivers the full 131 072 budget up to 232 960 input.
 *
 * Ordinary turns keep the 272K budget. At the trigger the main loop still
 * receives Pi's 31 744 floor (it keeps ≥65 536 only up to 178 643 input);
 * that is the tail of a turn just before compaction, same as before.
 */
export const PI_LOCAL_COMPACTION_RESERVE_TOKENS = 40_800 as const

/**
 * Thinking budgets for LOCAL launches only.
 *
 * Pi merges these over its `{minimal:1024, low:2048, medium:8192, high:16384}`
 * defaults, and `high` is the level the local rows resolve to (their rows
 * carry no `thinkingLevelMap`, so `clampReasoning` walks `max`/`xhigh` down
 * to `high`). 16384 is the ceiling that truncates real summaries — 5 of the
 * 19 compactions in the reference session reported output above it, up to
 * 21643. 131072 is a full 128K output window for local decode and costs
 * nothing.
 *
 * The budget reaches the summarization request through the generated
 * extension (`src/lib/pi-local-compaction.ts`): Pi's compaction pipeline
 * never carries `thinkingBudgets`, so the extension's provider wrapper
 * injects them on summary requests along with the temporary 400K window.
 * The main loop receives them from the emitted `settings.thinkingBudgets`.
 *
 * Deliberately NOT emitted for Copilot profiles: there the thinking budget
 * is billed reasoning tokens on every turn, not a free local decode.
 */
export const PI_LOCAL_THINKING_BUDGETS = Object.freeze({
  high: 131_072,
}) as Readonly<Record<string, number>>

/**
 * Derive Pi compaction budgets from live catalog `max_prompt_tokens`
 * ceilings AND each model's cheap-tier window — the Pi-native analogue
 * of `deriveAutoCompactWindowTokens`. Pi triggers at
 * `contextWindow − reserveTokens` per active model; the trigger must sit
 * below BOTH the tier price cliff and Copilot's acceptance ceiling:
 *   reserve(id) = window(id) − floor(min(prompt, window) × 0.85),
 *   clamped to [16384, 100000]. keepRecentTokens stays 20000.
 * The global reserve is the max over models (every model's trigger is
 * safe); overrides carry each model's own value. Unknown catalog (no
 * prompt metadata) → Pi built-in defaults so a missing signal can never
 * disable compaction.
 *
 * LOCAL launches take a different path entirely (see
 * `PI_LOCAL_COMPACTION_RESERVE_TOKENS`): the local catalog carries no
 * `max_prompt_tokens`, so the price-cliff derivation has nothing to read,
 * and the constraint that matters is the endpoint's thinking-budget
 * ceiling. Every local row is the same 272K window (see
 * `PI_LOCAL_CONTEXT_TOKENS`), so one flat reserve covers the whole roster.
 */
export function derivePiCompactionSettings(
  catalog: ReadonlyArray<PiCatalogModel> | undefined,
  modelIds: ReadonlyArray<string>,
  profileId?: PiProfileId,
): PiCompactionSettings {
  const FALLBACK = {
    enabled: true as const,
    reserveTokens: 16384,
    keepRecentTokens: 20000,
    modelOverrides: {},
  }
  if (profileId !== undefined && isLocalFamily(profileId)) {
    const localOverrides: PiCompactionSettings["modelOverrides"] = {}
    for (const id of modelIds) {
      localOverrides[`${PI_PROVIDER_NAME}/${id}`] = {
        reserveTokens: PI_LOCAL_COMPACTION_RESERVE_TOKENS,
        keepRecentTokens: 20000,
      }
    }
    return {
      enabled: true,
      reserveTokens: PI_LOCAL_COMPACTION_RESERVE_TOKENS,
      keepRecentTokens: 20000,
      modelOverrides: localOverrides,
    }
  }
  if (!catalog || catalog.length === 0) return FALLBACK
  const perModel = new Map<string, number>()
  for (const id of modelIds) {
    const entry = catalog.find((m) => m.id === id)
    const window = piContextWindowFor(id, entry?.maxContextTokens)
    const prompt = entry?.maxPromptTokens ?? 0
    const ceiling =
      Number.isFinite(prompt) && prompt > 0 ? Math.min(prompt, window) : window
    perModel.set(
      id,
      Math.min(100_000, Math.max(16384, window - Math.floor(ceiling * 0.85))),
    )
  }
  if (perModel.size === 0) return FALLBACK
  const global = Math.max(...perModel.values())
  const modelOverrides: PiCompactionSettings["modelOverrides"] = {}
  for (const [id, reserve] of perModel) {
    modelOverrides[`${PI_PROVIDER_NAME}/${id}`] = {
      reserveTokens: reserve,
      keepRecentTokens: 20000,
    }
  }
  return {
    enabled: true,
    reserveTokens: global,
    keepRecentTokens: 20000,
    modelOverrides,
  }
}

/**
 * A Pi `packages[]` entry: either a bare source string (load everything
 * the package declares) or the object form narrowing which resource types
 * load. Object filters can only NARROW the package manifest — they never
 * expose undeclared resources.
 */
export type PiPackageEntry =
  | string
  | {
    source: string
    extensions?: Array<string>
    skills?: Array<string>
    prompts?: Array<string>
    themes?: Array<string>
  }

export interface PiSettingsJson {
  defaultProvider: string
  defaultModel: string
  defaultThinkingLevel: string
  enabledModels: Array<string>
  defaultTools: Array<string>
  compaction: PiCompactionSettings
  /**
   * Per-level thinking budgets. Emitted for LOCAL launches only (see
   * `PI_LOCAL_THINKING_BUDGETS`) — on Copilot these are billed reasoning
   * tokens on every turn. Absent means Pi's own defaults win.
   */
  thinkingBudgets?: Record<string, number>
  /**
   * Per-model startup thinking levels keyed by exact `provider/modelId`.
   * Keeps the picker on tiers the catalog actually supports so Pi never
   * sends an effort Copilot would 400.
   */
  modelThinkingLevels?: Record<string, string>
  /** Inline-image display in capable terminals; part of the native
   *  image loop (paste/attach → see → reason). `showTerminalProgress`
   *  emits OSC 9;4 tab progress (unsupported terminals ignore it). */
  terminal?: {
    showImages?: boolean
    imageWidthCells?: number
    showTerminalProgress?: boolean
  }
  /**
   * Markdown rendering. Mermaid diagrams stream-render in the TUI
   * (pure display — zero tokens); pinned so a future Pi default change
   * cannot silently drop it. Cosmetic-overridable like the other look keys.
   */
  markdown?: {
    mermaid?: "off" | "final" | "streaming"
  }
  /** Native image pipeline switches. `autoResize` keeps sends under
   *  Copilot's image-size limit; `blockImages` is never set (that would
   *  reintroduce the text-only block at the settings layer). */
  images?: {
    autoResize?: boolean
    blockImages?: boolean
  }
  /** Preferred transport for multi-transport providers. */
  transport?: "auto" | "sse" | "websocket" | "websocket-cached"
  /**
   * Condense the post-update changelog. Display-only noise reduction
   * on update days; zero tokens, fully reversible below.
   */
  collapseChangelog?: boolean
  /**
   * Hide thinking blocks in the transcript. Default-on: reasoning
   * effort still applies, only the display is suppressed. Toggle at
   * runtime via `/settings`; never affects cost or behavior.
   */
  hideThinkingBlock?: boolean
  /**
   * Interactive TUI mode. Regular is the default: the terminal keeps native
   * scrollback, selection and search. `--fullscreen` (or an explicit
   * `--tui-mode fullscreen`) opts into Pi's alt-screen renderer, which owns
   * its own viewport, mouse, wheel and search.
   */
  tuiMode?: "regular" | "fullscreen"
  /**
   * Startup banner suppression. The router prints its own banner
   * before spawning Pi, so Pi's header plus its loaded-resource
   * listing is duplicate noise. `"header"` (keep the version/key-hint
   * line only) remains available as a user override.
   */
  quietStartup?: boolean | "header"
  /**
   * The four fullscreen knobs below are PINNED to Pi's current
   * defaults rather than left absent, so a Pi release cannot silently
   * change the opt-in fullscreen experience. They are inert in the default
   * regular mode. The wheel value is the one deliberate deviation: `1`
   * disables Pi's velocity acceleration so a browser-hosted wheel event
   * cannot jump several lines at once.
   */
  fullscreenExitOutput?: "transcript" | "resume-hint"
  fullscreenScrollbar?: "auto" | "always" | "hidden"
  fullscreenCopyOnSelect?: boolean
  fullscreenWheelScrollLines?: "auto" | number
  /**
   * Companion config for the bundled `pi-claude-code-ui` package
   * (which reads flat settings keys): `false` keeps its fixed
   * Claude-style palette regardless of the active Pi theme instead of
   * deriving chrome colors from it. Gated on the `ui` bundle — inert
   * and therefore omitted when the package is not loaded.
   */
  themeAdaptive?: boolean
  /**
   * Claude-Code-style one-line tool rows (same companion package):
   * `summary`/`count` collapse completed calls to a single summary
   * line instead of multi-line previews (expandable via Ctrl+O).
   * Gated on the `ui` bundle like `themeAdaptive`.
   */
  groupToolCalls?: boolean
  readOutputMode?: "hidden" | "summary" | "preview"
  searchOutputMode?: "hidden" | "count" | "preview"
  mcpOutputMode?: "hidden" | "summary" | "preview"
  bashOutputMode?: "opencode" | "summary" | "preview"
  /**
   * Transparent tool-row backgrounds (no heavy chrome — closest to
   * Claude Code's chromeless rows). Same companion-package gating as
   * the other cc-ui keys.
   */
  toolBackground?: "default" | "transparent" | "outlines" | "border"
  /**
   * Active Pi theme. Default is `system`: Pi builds every color from the
   * terminal's own palette, and (with the bundled cc-ui) re-reads that
   * palette when the terminal regains focus, so light/dark terminal
   * switches are followed instead of fought. The `better-claude-code-ui`
   * palettes still ship (themes-only), so `claude-code-dark` /
   * `claude-code-light` / any installed theme stays one `/settings` pick —
   * and, like every other look key, a user's own snapshot value wins.
   */
  theme?: string
  /**
   * cc-ui: keep Pi's theme on the terminal's palette. Its own default is
   * also `true`; emitted explicitly so a future upstream default flip
   * cannot silently pin the router back to a fixed palette. This is the
   * setting that used to fight our `claude-code-dark` pin — cc-ui rewrote
   * it to `system` at `session_start` anyway, so emitting `theme: "system"`
   * is the same outcome without a startup flash.
   */
  terminalTheme?: boolean
  /**
   * cc-ui: how finished thinking blocks are drawn. `live` shows thinking
   * while it streams and collapses it to `Thought for Xs` afterwards — the
   * closest surface to Claude Code's transcript, and what stock Pi does not
   * do. Display only; the thinking still happens at the configured effort.
   */
  thinkingMode?: "live" | "full" | "latest"
  /**
   * cc-ui: bash row labels. Default upstream is `"model"` since 1.0.112,
   * which adds a field to the bash tool and a line to the model's
   * instructions — a real (if small) token cost on every turn. Pinned to
   * `"off"` on cost grounds: rows show the command itself, which is also
   * what Claude Code does when it has no description to show.
   */
  bashIntent?: boolean | "off" | "model" | "local"
  /** Branch-summary token budget for session-tree navigation. */
  branchSummary?: {
    reserveTokens?: number
    skipPrompt?: boolean
  }
  retry: {
    enabled: boolean
    maxRetries: number
    /**
     * Provider-level retries stay at 0: provider retries delay Pi from
     * handling quota/usage-limit errors itself, and the proxy already
     * owns transient retry below the agent.
     */
    provider?: {
      maxRetries?: number
    }
  }
  packages: Array<PiPackageEntry>
  /**
   * Subagent overrides. Only `agentOverrides` with `disabled` flags is
   * emitted: the builtin `scout`/`worker`/`researcher`/`evidence-auditor`
   * agents are hidden so habitual invocations resolve deterministically
   * via our own agents' `aliases` instead of running shadow rosters,
   * and the `claude-code`/`codex-exec`/`cursor-agent` families (+ their
   * `-writer` variants) are hidden because they shell out to other CLIs
   * with the operator's own auth — off-proxy, off-ledger, off-cost-control.
   * `delegate` stays enabled (append-mode, inherits the lead model, so it
   * is cost-safe and fills the lightweight-subtask path our roster lacks).
   * `reviewer`/`oracle` need no entry: our same-named files shadow them.
   */
  subagents?: {
    agentOverrides?: Record<string, { disabled?: boolean }>
  }
}

/**
 * Presentational settings keys that stay user-customizable. When the
 * snapshotted user settings already define one of these, the user's
 * value wins over the built default at launch-merge time (see
 * `applyCosmeticUserOverrides`). Everything else the builder emits —
 * models, tools, thinking levels, compaction, retry, packages — stays
 * built-wins: those are the cost contract, not a preference.
 */
export const PI_COSMETIC_SETTING_KEYS = [
  "hideThinkingBlock",
  "tuiMode",
  "quietStartup",
  "fullscreenExitOutput",
  "fullscreenScrollbar",
  "fullscreenCopyOnSelect",
  "fullscreenWheelScrollLines",
  "theme",
  "terminalTheme",
  "thinkingMode",
  "bashIntent",
  "themeAdaptive",
  "groupToolCalls",
  "readOutputMode",
  "searchOutputMode",
  "mcpOutputMode",
  "bashOutputMode",
  "toolBackground",
  "terminal",
  "images",
  "markdown",
  "collapseChangelog",
] as const

export type PiCosmeticSettingKey = (typeof PI_COSMETIC_SETTING_KEYS)[number]

/**
 * Overlay user-defined presentational values onto built settings.
 * Only keys listed in `PI_COSMETIC_SETTING_KEYS` that are actually
 * present (not `undefined`) in `userSettings` override — so a user
 * `~/.pi/agent/settings.json` with e.g. `"hideThinkingBlock": false`
 * or `"readOutputMode": "preview"` keeps their look, while everyone
 * else gets the Claude-Code-like defaults. Returns the picked
 * overrides (empty object when the user customized nothing).
 */
export function applyCosmeticUserOverrides(
  userSettings: Record<string, unknown> | undefined,
  builtSettings: PiSettingsJson,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {}
  if (!userSettings) return overrides
  const built = builtSettings as unknown as Record<string, unknown>
  for (const key of PI_COSMETIC_SETTING_KEYS) {
    if (!(key in userSettings)) continue
    const value = userSettings[key]
    if (value === undefined) continue
    if (!(key in built)) continue
    overrides[key] = value
  }
  return overrides
}

/**
 * Helpful third-party bundle, wired extensions-only (skills/prompts/
 * themes filtered out so third-party prose never reaches Ctrl+O — same
 * policy as `pi-subagents`). Router-owned surfaces stay excluded:
 * no statusline/footer package (built into `local:gh-router-pi`), no
 * compaction replacers, no provider/model overriders.
 *
 * - `pi-web-access`: search/fetch/PDF-extract fallback. Only wired when
 *   the launch has neither `--search` nor `--browse`, otherwise it
 *   double-pays our ColBERT/browser surfaces.
 * - `pi-agent-extensions`: allowlisted stable extensions only
 *   (sessions, structured questions, todos, handoff, context
 *   dashboards, notifications, analytics). `review`/`loop`/`workflow`/
 *   `control` overlap our delegate/review pipeline and `powerline-footer`
 *   would fight the router-owned AIC footer, so all are excluded.
 *   `files` is deliberately excluded too: it registers `ctrl+shift+o`
 *   (file browser), colliding with `pi-claude-code-ui`'s `ctrl+shift+o`
 *   (extra tool detail) — Pi warns and the files binding dies, so
 *   shipping it only buys noise. `@file` mentions + the `context`
 *   dashboard + `read`/`ls`/`find` cover the need.
 */
export const PI_HELPERS_WEB_ACCESS: PiPackageEntry = {
  source: "npm:pi-web-access",
  skills: [],
  prompts: [],
}

/** Verified manifest paths (pi-agent-extensions 0.5.x). Bare relative
 * form, NO `./` prefix: Pi matches package-filter patterns with
 * minimatch against root-relative paths, and a `./` prefix matches
 * nothing (observed live: zero extensions loaded, silent).
 * `extensions/files/index.ts` is intentionally absent: it owns
 * `ctrl+shift+o`, which `pi-claude-code-ui` also registers. */
export const PI_HELPERS_AGENT_EXTENSIONS: PiPackageEntry = {
  source: "npm:pi-agent-extensions",
  extensions: [
    "extensions/sessions/index.ts",
    "extensions/ask-user/index.ts",
    "extensions/handoff/index.ts",
    "extensions/notify/index.ts",
    "extensions/context/index.ts",
    "extensions/todos/index.ts",
    "extensions/answer/index.ts",
    "extensions/cwd-history/index.ts",
    "extensions/session-breakdown/index.ts",
  ],
  skills: [],
  prompts: [],
  themes: [],
}

/** Claude-look UI bundle: transcript grouping, Shiki diffs, Ctrl+O
 * previews. Default-on (purely presentational — zero model cost);
 * opt out with `--no-ui`. `pi-code` behaviors stay a docs recipe:
 * its `/memory` + `/context` commands would collide with the
 * router-owned pair in `gh-router-pi`, and Pi offers no per-command
 * filtering inside one extension. */
export const PI_UI_PACKAGES: ReadonlyArray<PiPackageEntry> = Object.freeze([
  "npm:pi-claude-code-ui",
])

/**
 * Claude Code palettes from `better-claude-code-ui`, which ships six CC
 * variants (`claude-code-dark`, `claude-code-light`, …). Themes-only:
 * extensions/skills/prompts are explicitly emptied so none of the
 * package's status line, footer, or tool rendering loads and fights
 * the router-owned footer or `pi-claude-code-ui`. Theme files are pure
 * JSON data — loading the whole `./theme` dir costs nothing at runtime and
 * leaves all six CC variants pickable via `/settings`.
 *
 * These are no longer the DEFAULT. The launch now follows the terminal
 * (`PI_FOLLOW_TERMINAL_THEME`), which is what cc-ui did to our pin at
 * `session_start` regardless: it rewrote `theme` to `system` and stashed
 * `claude-code-dark` in `terminalThemePrevious`. Emitting the pin only
 * bought a startup flash and a lying settings file, so the palettes stay
 * as data and users who want the fixed CC look pick one.
 */
export const PI_CC_THEME_PACKAGE: PiPackageEntry = {
  source: "npm:better-claude-code-ui",
  // Bare relative glob, NO `./` prefix (see note above): minimatch
  // matches manifest files by root-relative path, so `./theme` selects
  // nothing and the theme silently fails to load. All six CC variants
  // load as pure JSON data (zero runtime cost).
  themes: ["theme/*.json"],
  extensions: [],
  skills: [],
  prompts: [],
}

/**
 * Default Pi theme: follow the terminal's own palette. Pi's built-in
 * `system` theme derives every color from the terminal and already exists in
 * `PI_MIN_VERSION` (1.3.0) — see `modes/interactive/theme/system-theme.js`,
 * where it is also sorted first in `getAvailableThemesWithPaths()` because it
 * is Pi's own default when no `theme` setting is present.
 */
export const PI_FOLLOW_TERMINAL_THEME = "system" as const

/** The fixed Claude Code dark palette, kept for `/settings` picks and docs. */
export const PI_CC_DARK_THEME = "claude-code-dark" as const

/** Built-in tools enabled at startup (Pi-native set incl. Windows). */
export const PI_DEFAULT_TOOLS: ReadonlyArray<string> = Object.freeze([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
])

/**
 * The pi keybinding action that owns `shift+tab` by default.
 *
 * Named rather than spelled inline so the keybindings writer and the test that
 * pins it cannot drift: `dist/core/keybindings.js:13` declares this action with
 * `defaultKeys: "shift+tab"`, and `RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS`
 * in `dist/core/extensions/runner.js:9-26` lists it, which is what makes an
 * extension's `shift+tab` registration die with "conflicts with built-in
 * shortcut. Skipping."
 */
export const PI_THINKING_CYCLE_ACTION = "app.thinking.cycle"

/** The key `shift+tab` moves to when plan mode claims it. */
export const PI_THINKING_CYCLE_REBIND = "ctrl+shift+t"

/**
 * Build the per-launch `keybindings.json` that frees `shift+tab` for plan mode.
 *
 * Claude Code binds `shift+tab` to its permission-mode ring, and the whole point
 * of this file is that a user arriving from Claude Code presses the same key
 * here. Pi routes the key to `app.thinking.cycle` and *reserves* it against
 * extension overrides, so an extension cannot claim it — but
 * `buildBuiltinKeybindings` skips every action whose configured value is an
 * empty list (`runner.js:31-49`), which leaves the key unbound and free for an
 * extension registration to take.
 *
 * The action is MOVED rather than emptied. Emptying was the first cut and it
 * costs a working pi binding for a plan-mode toggle that `/plan` already
 * provides; moving it keeps thinking-level cycling reachable. `ctrl+shift+t`
 * is free in pi's own table (`keybindings.js`) and among every shortcut the
 * bundled packages register (verified: ctrl+shift+o/e/r, ctrl+., alt+t).
 *
 * Only this one action is touched. Every other pi default is left to pi, so
 * this file cannot silently re-map a binding the user relies on. A user's own
 * `keybindings.json` is merged UNDER it, matching how `settings.json` is
 * layered — with one refinement in `mergePiKeybindingsSettings`: a user who
 * already moved thinking-cycle off `shift+tab` keeps their key, because the
 * invariant this file enforces is "shift+tab is unbound", not "our value wins".
 */
export function buildPiKeybindingsJson(): Record<string, ReadonlyArray<string>> {
  return { [PI_THINKING_CYCLE_ACTION]: [PI_THINKING_CYCLE_REBIND] }
}

/** Does this configured binding still claim `shift+tab`? */
function boundToShiftTab(value: unknown): boolean {
  const keys = Array.isArray(value) ? value : [value]
  return keys.some((k) => typeof k === "string" && k.trim().toLowerCase() === "shift+tab")
}

/**
 * Lay our freed key over a snapshotted user `keybindings.json`.
 *
 * The invariant is "`shift+tab` is unbound", not "our value wins". So the
 * built value is applied only when the user's file still routes `shift+tab`
 * through `app.thinking.cycle` (absent counts as still-bound: that is the pi
 * default). A user who already moved it elsewhere — `F2`, `ctrl+shift+t`,
 * anything without `shift+tab` — keeps their binding, and the key is free
 * either way. Forcing our value there would silently undo a preference with no
 * gain to plan mode.
 *
 * Every other user binding survives untouched. Non-object input (corrupt JSON
 * parsed to a string, or an array) is discarded rather than spread, so a broken
 * file cannot plant junk keys in the launch mirror.
 */
export function mergePiKeybindingsSettings(
  userKeybindings: unknown,
  built: Record<string, ReadonlyArray<string>>,
): Record<string, unknown> {
  const user =
    userKeybindings && typeof userKeybindings === "object" && !Array.isArray(userKeybindings)
      ? (userKeybindings as Record<string, unknown>)
      : {}
  const merged: Record<string, unknown> = { ...user }
  for (const [action, keys] of Object.entries(built)) {
    // Absent means pi's default is in force, and that default IS shift+tab.
    if (!(action in merged) || boundToShiftTab(merged[action])) merged[action] = keys
  }
  return merged
}

/**
 * Build the per-launch `settings.json`. Additive over the snapshotted
 * user settings (the launcher merges lists it owns): narrow model
 * scope, fixed thinking, limited toolset, derived compaction, and the
 * mode's package slice. Never disables retry/transport hardening.
 *
 * `pi-subagents` rides `peersEnabled` and loads extensions ONLY
 * (skills/prompts filtered out — the mode's own skills/prompts cover
 * the roster, so the third-party sets never reach Ctrl+O).
 * The helpful bundle rides `helpers` (default on, peers-gated):
 * allowlisted `pi-agent-extensions` always, plus `pi-web-access` only
 * when neither search nor browse is on (otherwise it double-pays our
 * ColBERT/browser surfaces). `pi-mcp-adapter` is deliberately NOT in the
 * bundle any more: an installed extension that registers `/mcp` replaces
 * Pi's built-in MCP, and the router's scoped groups are published through
 * native MCP (`<mirror>/mcp.json`) precisely so the model gets
 * `tool_search` and the `mcp_servers` roster. The `--ui` bundle
 * (`pi-code`, `pi-claude-code-ui`) is opt-in.
 * The statusline footer is built into `local:gh-router-pi` (no
 * third-party statusline package: the community bridge reads only the
 * user's real global/project settings and never sees the launch mirror,
 * so it cannot drive a per-launch footer).
 */
export function buildPiSettingsJson(opts: {
  profileId: PiProfileId
  searchEnabled: boolean
  browseEnabled: boolean
  catalog?: ReadonlyArray<PiCatalogModel>
  peers?: boolean
  helpers?: boolean
  ui?: boolean
}): PiSettingsJson {
  const peers = opts.peers !== false
  const helpers = opts.helpers !== false && peers
  const webAccess = helpers && !opts.searchEnabled && !opts.browseEnabled
  const ui = opts.ui !== false
  const modelIds = piProfileModelIds(opts.profileId, { peers })
  const modelThinkingLevels: Record<string, string> = {}
  modelThinkingLevels[`${PI_PROVIDER_NAME}/${piLeadModel(opts.profileId)}`] =
    piLeadThinking(opts.profileId)
  for (const role of piNativeRoles(opts.profileId)) {
    modelThinkingLevels[`${PI_PROVIDER_NAME}/${role.model}`] = role.thinking
  }
  const oracle = piOracleModel(opts.profileId)
  if (oracle) {
    modelThinkingLevels[`${PI_PROVIDER_NAME}/${oracle}`] =
      piOracleThinking(opts.profileId) as string
  }
  const advisor = piAdvisorModel(opts.profileId)
  if (advisor) {
    modelThinkingLevels[`${PI_PROVIDER_NAME}/${advisor.model}`] =
      advisor.thinking
  }
  return {
    defaultProvider: PI_PROVIDER_NAME,
    defaultModel: piLeadModel(opts.profileId),
    defaultThinkingLevel: piLeadThinking(opts.profileId),
    enabledModels: modelIds.map((id) => `${PI_PROVIDER_NAME}/${id}`),
    defaultTools: [...PI_DEFAULT_TOOLS],
    modelThinkingLevels,
    terminal: { showImages: true, imageWidthCells: 60, showTerminalProgress: true },
    markdown: { mermaid: "streaming" },
    collapseChangelog: true,
    images: { autoResize: true, blockImages: false },
    transport: "auto",
    hideThinkingBlock: true,
    // Regular by default: the terminal keeps native scrollback, selection
    // and search. `--fullscreen` opts into Pi's alt screen with a one-line
    // wheel so browser events cannot turn one gesture into a multi-line jump.
    tuiMode: "regular",
    quietStartup: true,
    fullscreenExitOutput: "transcript",
    fullscreenScrollbar: "auto",
    fullscreenCopyOnSelect: true,
    fullscreenWheelScrollLines: 1,
    ...(ui
      ? {
          themeAdaptive: true,
          groupToolCalls: true,
          readOutputMode: "summary" as const,
          searchOutputMode: "count" as const,
          mcpOutputMode: "summary" as const,
          bashOutputMode: "summary" as const,
          toolBackground: "transparent" as const,
          // Follow the terminal instead of pinning a palette. cc-ui's
          // `terminalTheme` (its own default, emitted here so an upstream
          // default flip cannot pin us) switches Pi to the `system` theme at
          // session_start either way; emitting the same value up front just
          // removes the flash between Pi's first frame and that switch.
          theme: PI_FOLLOW_TERMINAL_THEME,
          terminalTheme: true,
          // Claude Code's transcript draws thinking while it streams and then
          // collapses it to a one-liner. Display only — effort is unchanged.
          thinkingMode: "live" as const,
          // Upstream default since cc-ui 1.0.112 is "model", which buys bash
          // labels by adding a tool field and an instruction line to every
          // turn. Emitted as "off" to keep that standing token cost off the
          // defaults; it stays a cosmetic key, so a user who writes
          // `bashIntent: "model"` in their own settings still wins
          // (`applyCosmeticUserOverrides`).
          bashIntent: "off" as const,
        }
      : {}),
    branchSummary: { reserveTokens: 16384, skipPrompt: false },
    compaction: derivePiCompactionSettings(opts.catalog, modelIds, opts.profileId),
    // Local-only: unpaid local decode headroom for summarization. On Copilot
    // these same budgets would be billed reasoning tokens every turn.
    ...(isLocalFamily(opts.profileId)
      ? { thinkingBudgets: { ...PI_LOCAL_THINKING_BUDGETS } }
      : {}),
    retry: { enabled: true, maxRetries: 3, provider: { maxRetries: 0 } },
    packages: [
      ...(peers
        ? [{ source: "npm:pi-subagents", skills: [], prompts: [] } as PiPackageEntry]
        : []),
      ...(helpers ? [PI_HELPERS_AGENT_EXTENSIONS] : []),
      ...(webAccess ? [PI_HELPERS_WEB_ACCESS] : []),
      ...(ui ? [...PI_UI_PACKAGES, PI_CC_THEME_PACKAGE] : []),
      "local:gh-router-pi",
    ],
    // Disabled builtins ride `peers` like the package itself: peerless
    // launches have no delegation floor at all, so nothing to disambiguate.
    ...(peers
      ? {
          subagents: {
            agentOverrides: {
              scout: { disabled: true },
              worker: { disabled: true },
              researcher: { disabled: true },
              "evidence-auditor": { disabled: true },
              // External-CLI families (0.71+): shell out to other CLIs
              // with ambient auth. Off-proxy and off-ledger — never in a
              // cost-controlled launch.
              "claude-code": { disabled: true },
              "claude-code-writer": { disabled: true },
              "codex-exec": { disabled: true },
              "codex-exec-writer": { disabled: true },
              "cursor-agent": { disabled: true },
              "cursor-agent-writer": { disabled: true },
              // The bundled `oracle` must never reclaim this slot. A custom
              // agent file replaces the bundled definition wholesale, so while
              // gh-router emitted `agents/oracle.md` its own file won the name
              // and the builtin was never loaded. That file is gone: the
              // canonical consult is the MCP tool, and the builtin would come
              // back with `read, grep, find, ls, bash`, `defaultContext: fork`
              // and its own `aliases: advisor` — a tool-bearing, forked,
              // read-capable agent in the exact slot this change just made
              // tool-less. `disabled: true` is the supported seam (it hides a
              // builtin from discovery and from `subagent({action:'list'})`),
              // and it is emitted unconditionally rather than behind
              // `piOracleEnabled`, which returns `true` on every profile and so
              // never fired. A snapshotted user entry that names another field
              // but not `disabled` keeps this one (see
              // `mergeSubagentsSettings`); an explicit `disabled: false` wins.
              oracle: { disabled: true },
            },
          },
        }
      : {}),
  }
}

function agentFileName(name: string): string {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`
}

/**
 * Deep-merge the `subagents` settings key across the snapshot/user and
 * built layer. `agentOverrides` merges per-agent and the user wins, EXCEPT
 * that a `disabled: true` this launcher emits survives an entry that does not
 * mention `disabled` at all.
 * Every other `subagents` sub-key follows the standard rule (built wins
 * when present, else user survives). Non-object inputs are ignored so a
 * corrupt user file degrades to built-only instead of crashing launch.
 */
export function mergeSubagentsSettings(
  userSubagents: unknown,
  builtSubagents: PiSettingsJson["subagents"],
): Record<string, unknown> | undefined {
  const user =
    userSubagents && typeof userSubagents === "object" && !Array.isArray(userSubagents)
      ? (userSubagents as Record<string, unknown>)
      : undefined
  const built = (builtSubagents ?? undefined) as Record<string, unknown> | undefined
  if (!user && !built) return undefined
  const userOverrides =
    user?.["agentOverrides"] && typeof user["agentOverrides"] === "object" && !Array.isArray(user["agentOverrides"])
      ? (user["agentOverrides"] as Record<string, unknown>)
      : undefined
  const builtOverrides = built?.["agentOverrides"] as Record<string, unknown> | undefined
  const mergedOverrides =
    userOverrides || builtOverrides
      ? mergeAgentOverrides(builtOverrides, userOverrides)
      : undefined
  return {
    ...user,
    ...built,
    ...(mergedOverrides ? { agentOverrides: mergedOverrides } : {}),
  }
}

/**
 * Per-agent override merge: the user's entry wins wholesale, except that a
 * `disabled: true` this launcher emits is carried into an entry that is silent
 * about `disabled`.
 *
 * The carrier is not a style choice. A shallow per-agent spread replaces our
 * `{disabled: true}` with the user's `{thinking: "high"}` — the shape the
 * `pi-subagents` admin UI writes when someone tunes a role — and the builtin
 * `oracle` comes back as a tool-bearing, `defaultContext: fork` agent whose
 * `aliases` include `advisor`, resurrecting both consult surfaces this launch
 * deliberately replaced with MCP tools. A user who never mentioned `disabled`
 * did not ask for that. An explicit `disabled: false` still wins: turning a
 * disable off is a real decision, and silently overriding it would be the same
 * bug in the other direction.
 */
function mergeAgentOverrides(
  builtOverrides: Record<string, unknown> | undefined,
  userOverrides: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...builtOverrides, ...userOverrides }
  for (const [name, builtEntry] of Object.entries(builtOverrides ?? {})) {
    if (!isDisabledOverride(builtEntry)) continue
    const userEntry = userOverrides?.[name]
    if (!userEntry || typeof userEntry !== "object" || Array.isArray(userEntry)) continue
    const fields = userEntry as Record<string, unknown>
    if ("disabled" in fields) continue
    merged[name] = { ...fields, disabled: true }
  }
  return merged
}

function isDisabledOverride(entry: unknown): boolean {
  return Boolean(
    entry
    && typeof entry === "object"
    && !Array.isArray(entry)
    && (entry as Record<string, unknown>)["disabled"] === true,
  )
}

function roleDescription(
  profileId: PiProfileId,
  role: PiNativeRole,
): string {
  // Nested-delegation channel note: General-Purpose is the native role with
  // the reviewer edge, so only it can hand work on. Explore is a leaf.
  // Consults are MCP calls, not subagents — the deprecated `oracle` and
  // `advisor` aliases are gone — so a description points at the tool and names
  // no roster target behind it.
  const consultNote = piOracleToolReachable(profileId)
    ? ` May call ${piConsultToolName("oracle")} when a decision feels risky.`
    : ""
  if (role.name === "Explore") {
    return "Fast read-only recon: locate code, answer evidence questions, return compressed context."
  }
  if (role.name === "General-Purpose") {
    const isBalanced = isBalancedFamily(profileId)
    const base = isBalanced
      ? "General implementation and follow-through on scoped tasks. May hand the result to reviewer only when the change alters behavior."
      : "General implementation and follow-through on scoped tasks. May hand the result to reviewer for assessment."
    return `${base}${consultNote}`
  }
  if (isBalancedFamily(profileId)) {
    return "Behavior-changing review only: assess a change, narrow scope with search first, delegate targeted discovery to Explore rather than sweeping the repo."
  }
  // The advertised description has to match the surface. It names the MCP
  // tool, never a roster target: the alias this used to point at is gone, and
  // an advertised agent a profile cannot launch is a wasted turn for whoever
  // follows it. The same reasoning covers a profile whose allow-list withheld
  // the tool, so that case says nothing about a consult at all.
  return piAdvisorToolReachable(profileId)
    ? `Code review and assessment, including reproducing and root-causing a failure. May call ${piConsultToolName("advisor")} on uncertainty it cannot settle by evidence.`
    : "Code review and assessment, including reproducing and root-causing a failure."
}

/**
 * Build `.md` agent definitions for the mode's native roster, in the
 * OpenCode/pi-subagents-lite frontmatter format Pi delegation tools
 * consume (`name/description/tools/model/thinking`, plus `allowedAgents`
 * where the delegation graph has an edge). Bodies are
 * short execution contracts; workflow prose lives in skills so agent
 * files stay small enough to inline cheaply.
 *
 * Load-bearing semantics (verified against pi-subagents docs + source):
 * - `reviewer` intentionally SHADOWS the same-named builtin wholesale (user
 *   scope wins; omitted fields are NOT inherited). That is how the roster pins
 *   gh-router models/thinking for cost control, and shadowing deliberately does
 *   NOT inherit `contact_supervisor` on reviewer (a verdict-only leaf).
 * - There is no `oracle` or `advisor` agent file. Both consults are MCP tools,
 *   so the roster publishes three agents and the bundled `oracle` — which
 *   carries `aliases: advisor`, `read`/`grep`/`find`/`ls`/`bash` and
 *   `defaultContext: fork` — is disabled in settings rather than shadowed.
 *   Note that a strict `tools`
 *   allowlist is no longer the whole story for core tools: a live
 *   cheapest reviewer run, whose file never lists `contact_supervisor`,
 *   hit that tool anyway (`contact_supervisor` in its transcript), so the
 *   runtime does hand core slots to a background child regardless of the
 *   allowlist. Omitting it is still the right emission — the differentiator
 *   is the body: our reviewer's prompt never asks the supervisor for
 *   anything, which is what kept the paging noise away.
 * - `allowedAgents` only narrows an existing nesting grant, so every
 *   delegating agent also sets `allowNestedSubagents: true` and lists
 *   `subagent` in `tools`. Exactly two edges exist, and neither names a
 *   consultant: General-Purpose → reviewer, and balanced's reviewer →
 *   Explore. Depth stays 2 (lead → General-Purpose → reviewer); the third
 *   level the advisor grant used to reach is gone with the alias, and
 *   `PI_SUBAGENT_MAX_DEPTH=3` remains the ceiling that would allow it.
 * - NO `async` key on any file, deliberately. pi-subagents runs a
  *   single-agent launch in the background when the call omits `async`
  *   (`asyncByDefault`, default true), and background children are the
  *   ones that DO load the parent's ambient extensions
  *   (`runs/shared/tool-availability.js`); foreground children are
  *   in-process and never load them. Emitting `async: false` froze the
  *   opposite policy and made parallel children impossible. Per-call
  *   `async: false` still blocks the parent for one launch, and a host
  *   `subagents.asyncByDefault` still wins over the default.
  * - Deliberately NO `output:`/`defaultReads`/`defaultProgress` file
  *   bindings: single-shot launches resolve relative outputs under
  *   per-run artifact dirs while `defaultReads` resolves against the
  *   child cwd and skips missing files silently — a lead-mediated
  *   Explore→General-Purpose file handoff never fires. Handoff is inline
  *   prose via the delegating brief instead. `defaultProgress` is doubly
  *   out: its default dir is the repo cwd (untracked litter, no cleanup).
 * - `advertise: true` puts custom agents in the parent prompt catalog
 *   (default false); `aliases` catch habitual builtin invocations
 *   (`scout`, `worker`, …) deterministically since those builtins are
 *   disabled in settings.
 * - `inheritProjectContext: true` keeps bridged repo rules (AGENTS.md)
 *   visible to children; `defaultContext: fresh` pins the cold-start
 *   contract explicitly instead of relying on implicit fallback.
 * - Every file carries `code` and `web` in `tools:` plus a
 *   `subagentOnlyExtensions` line pointing at
 *   `<mirror>/child-extensions/gh-router-search/index.ts` (`pi-search-tools.ts`).
 *   The MCP `mcp:` selector would be the obvious grant and is BROKEN on Pi
 *   1.10 (see that module's header for the full trace); the extension
 *   registers the same two names synchronously at load instead. The
 *   `subagentOnlyExtensions` line is not optional: a FOREGROUND child is an
 *   in-process session and never loads the parent's ambient extensions, so
 *   without it `async: false` launches would fail their own allowlist check.
 * - `codeSearchBackend` picks the engine half of the child's ordering line, from
 *   the same `surfaces.codeSearchBackend` the digest's variant uses. Three arms
 *   because the router has three engines, and a child told to expect
 *   meaning-ranked search on a lexical-only launch reads its own
 *   `lexical-fallback` as a miss, while a child told to expect a local fallback
 *   under Bluebird retries a query whose real problem is credentials.
 * - The `code`/`web` grant is gated on the profile publishing the `search`
 *   group (`profileDescriptor(profileId).allowedGroups`). A frontmatter that
 *   names a tool the launch never publishes is a dead pointer: the child would
 *   call it and get an HTTP 404 from the proxy's `/mcp/search`.
 * - Data-group tools (the lead's `mcp__gh_router_<group>__*` names) ride the
 *   same shape through per-role child extensions (`./pi-child-tools`):
 *   `tool_search` in `tools:` when deferred (names registered but undeclared
 *   until searched), the names themselves otherwise; the role's extension
 *   ref on the SAME comma-joined `subagentOnlyExtensions` line
 *   (pi-subagents' parser keeps one value per key), and one prose line per
 *   granted group gated on the grant alone. Default off — see the opts docs.
 */
export function buildPiAgentFiles(
  profileId: PiProfileId,
  opts: {
    searchTools?: boolean
    semanticReady?: boolean
    codeSearchBackend?: "colbert" | "bluebird" | "plain"
    /**
     * Child data-tool names for the read-only natives (Explore, reviewer),
     * from `resolvePiChildDataGrants` in `./pi-child-tools`. Default EMPTY:
     * unlike `searchTools` (a profile-static fact this builder can derive),
     * data-group enablement is launch-stateful (flags, provisioning,
     * snapshots), so only the launcher supplies it. A default derived here
     * would name tools on launches that never published the group.
     */
    readDataTools?: ReadonlyArray<string>
    /** Child data-tool names for the writer native (General-Purpose); see above. */
    writeDataTools?: ReadonlyArray<string>
    /**
     * Defer the data tools behind `tool_search` (the lead's deferred
     * economics): the `tools:` line then gains `tool_search` instead of the
     * data names, which stay registered-but-undeclared until searched for.
     * Set launch-side from the resolved Pi version (the retention semantics
     * are Pi 1.10-era); false/absent keeps the direct form.
     */
    deferDataTools?: boolean
  } = {},
): Record<string, string> {
  const files: Record<string, string> = {}
  // Whether this profile can reach the advisor MCP tool. Read once here so the
  // reviewer's prose and the reviewer's grants cannot disagree with the digest
  // about whether a consult exists. There is no advisor AGENT to gate any more:
  // the role is a tool call, so nothing in this function depends on a model id.
  const advisorTool = piAdvisorModel(profileId) !== undefined && piAdvisorToolReachable(profileId)
  // Same predicate as the digest's `gatheringSteer`: the four profiles whose
  // leads gather for themselves, plus the subagents that gather for them.
  const gatheringSteer = isCheapestFamily(profileId) || isLocalFamily(profileId)
  // The search grant follows the launch's published groups, not a literal. A
  // profile whose `allowedGroups` omits `search` never writes an
  // `mcp.json` entry for it, so listing `code`/`web` would hand the child two
  // names whose every call answers 404. `searchTools: false` is the launch-side
  // veto (`--no-peers` publishes nothing at all). `undefined` means "no
  // allow-list, every group" — the same reading `resolvePiSurfaces` gives it
  // (`if (allowed && !allowed.has(group)) return`), so a future profile that
  // omits the set cannot silently lose a grant its own MCP writer publishes.
  const profileGroups = profileDescriptor(profileId).allowedGroups
  const searchTools =
    opts.searchTools !== false
    && (profileGroups === undefined || profileGroups.has("search"))
  // Which engine will answer `code` in this child. Same signal, same reading as
  // the digest's variant choice (`buildPiAppendSystem`: `semanticReady === true`
  // selects `PI_SEARCH_ORDER_LINE`, everything else the lexical sibling), so the
  // two surfaces cannot disagree about a launch. Unlike the digest there is no
  // `tool_search` step to name: the extension registers `code` directly, so it
  // is in the child's tool list from the first turn.
  const semanticReady = searchTools && opts.semanticReady === true
  // Which engine answers `code` in this child. Bluebird is the one arm that
  // changes the ADVICE, not just the label: it has no local fallback, so a
  // failure is `source:"error"` and the fix is credentials or service, never
  // rewording. `plain` is a published tool with no index behind it.
  //
  // An explicitly named backend wins, and `semanticReady` keeps its old meaning
  // (`true` -> ColBERT) only when no backend is named. That is the same
  // precedence the digest and the extension use, so all three surfaces agree on
  // every input rather than on the inputs the launcher happens to send.
  const backend: "colbert" | "bluebird" | "plain" = !searchTools
    ? "plain"
    : opts.codeSearchBackend !== undefined
      ? opts.codeSearchBackend
      : semanticReady
        ? "colbert"
        : "plain"
  for (const role of piNativeRoles(profileId)) {
    const isImplementer = role.name === "General-Purpose"
    const isReviewer = role.name === "reviewer"
    // `watchdog_diff` (diff-anchored review) is provided by the
    // pi-subagents runtime, like the delegation primitives — no extra
    // package needed. The reviewer lists `subagent` exactly when it holds a
    // nesting grant, and after this change only balanced's reviewer does
    // (→ Explore): the advisor edge the cheapest family used to grant here is
    // gone, because a consult is an MCP tool call that needs no grant. The
    // grant is inert without the tool, so the two are set together below.
    //
    // Bare comma form (no brackets), matching every pi-subagents
    // builtin file. `contact_supervisor` is listed ONLY on the writer, by
    // contract: a verdict-only leaf paging the supervisor is noise that
    // costs a turn each, and the emitted bodies never ask a leaf to escalate.
    // (The runtime does still hand core slots to a child whose allowlist omits
    // them — a live cheapest reviewer transcript shows a
    // `contact_supervisor` call from a file that never listed the tool — so
    // the omission here is a prompt-level contract, not a capability fence.)
    // Balanced is the only profile whose reviewer holds a nesting grant
    // (`allowedAgents: Explore`). The advisor-bearing profiles used to add one
    // for the deprecated `advisor` alias; with the alias gone there is no
    // roster target left, so the `subagent` tool would be inert — and an inert
    // tool in an allowlist is an invitation to waste a turn.
    const reviewerDelegates = isBalancedFamily(profileId)
    const baseTools = isImplementer
      ? "read, grep, find, ls, bash, edit, write, subagent, contact_supervisor"
      : isReviewer
        ? reviewerDelegates
          ? "read, grep, find, ls, watchdog_diff, subagent"
          : "read, grep, find, ls, watchdog_diff"
        : "read, grep, find, ls, bash";
    // Appended last so the builtin-shaped prefix stays readable and a diff of
    // the search grant is one line in every file. Data-tool names ride after
    // `code, web` for the same reason. The writer native takes the write
    // grant; the read-only natives take the read grant — the subsets are
    // resolved once at the launcher (`resolvePiChildDataGrants`), so this
    // builder only routes them by role.
    const dataNames: ReadonlyArray<string> =
      (isImplementer ? opts.writeDataTools : opts.readDataTools) ?? [];
    // Deferred form: `tool_search` stands in for the names (the tools stay
    // registered under their `mcp__` names for Pi's retention path — see
    // `./pi-child-tools`). Direct form: the names ride the allowlist.
    const deferDataTools = opts.deferDataTools === true && dataNames.length > 0;
    const withSearch = searchTools ? `${baseTools}, code, web` : baseTools;
    const tools =
      dataNames.length === 0
        ? withSearch
        : deferDataTools
          ? `${withSearch}, tool_search`
          : `${withSearch}, ${dataNames.join(", ")}`;
    const lines = [
      "---",
      `name: ${role.name}`,
      `description: ${roleDescription(profileId, role)}`,
      `tools: ${tools}`,
      `model: ${PI_PROVIDER_NAME}/${role.model}`,
      `thinking: ${role.thinking}`,
      "advertise: true",
      // No `async` key on purpose: omission inherits `asyncByDefault`
      // (true upstream), which is what makes a fan-out run in parallel.
      // Emitting `async: false` blocked the parent and made two
      // independent children impossible in one turn.
      "systemPromptMode: replace",
      "inheritProjectContext: true",
      "defaultContext: fresh",
      // Runner-children of an async composite read ONLY this value
      // (`a.defaultTimeoutMs ?? DEFAULT_ASYNC_TIMEOUT_MS`), never the config
      // file, so without it a chain/parallel/workflow child keeps the 30-minute
      // built-in while its parent runs for 3 hours. The lead's per-call
      // `timeoutMs` still wins over it in both directions.
      PI_SUBAGENT_DEADLINE_FRONTMATTER,
    ];
    {
      // Child-only: the extensions live outside `<mirror>/extensions/` so Pi
      // does not auto-discover them into the parent session, and this line is
      // the only thing that loads them. Relative, resolved against `agents/`
      // by pi-subagents (`resolveAgentRelativeExtensionPaths`).
      //
      // ONE line, comma-joined: pi-subagents' frontmatter parser keeps a
      // single value per key (a second `subagentOnlyExtensions:` line would
      // overwrite the first) and splits the value on commas. Each ref is
      // present iff its grant is, so the line can never name an extension
      // this launch did not write.
      const extensionRefs: Array<string> = []
      if (searchTools) extensionRefs.push(PI_SEARCH_EXTENSION_AGENT_REF)
      if (dataNames.length > 0) {
        // Per-role file: a read child's extension catalog physically cannot
        // contain a writer tool for its `tool_search` to surface.
        extensionRefs.push(
          isImplementer ? PI_DATA_WRITE_EXTENSION_AGENT_REF : PI_DATA_READ_EXTENSION_AGENT_REF,
        )
      }
      if (extensionRefs.length > 0) {
        lines.push(`subagentOnlyExtensions: ${extensionRefs.join(", ")}`)
      }
    }
    if (role.name === "Explore") {
      // `scout` alias absorbs habitual builtin invocations (the builtin is
      // disabled in settings). Handoff is inline prose: the lead pastes
      // brief excerpts into the next brief (see gh-delegate skill).
      // Bare form (no brackets): the aliases/allowedAgents splitter does
      // not understand YAML flow lists — `[reviewer, oracle]` parses as
      // `'[reviewer'` + `'oracle]'` and fails the run (observed live).
      lines.push("aliases: scout");
    }
    if (isImplementer) {
      // Aliases absorb builtin `worker` traffic (`developer/coder` plus
      // `implementer/develop`, all builtin-worker aliases);
      // `acceptanceRole: writer` restores the builtin worker's acceptance
      // inference that shadowing would otherwise drop. The grant names the
      // reviewer ONLY: `oracle` used to ride here, and with the deprecated
      // alias gone that target would be dangling — an advertised agent the
      // roster cannot launch is a wasted turn for whoever follows it. Consults
      // are MCP tools, which need no grant.
      lines.push(
        "aliases: worker, developer, coder, implementer, develop",
        "acceptanceRole: writer",
        "allowNestedSubagents: true",
        "allowedAgents: reviewer",
      );
    }
    if (isBalancedFamily(profileId) && isReviewer) {
      lines.push("allowNestedSubagents: true", "allowedAgents: Explore");
    }
    // The reviewer used to hold a `subagent` grant plus `allowedAgents:
    // advisor` so it could reach the deprecated alias. Both are gone with the
    // alias: the MCP tool is not a roster target, so the grant would only
    // widen the reviewer's reach for no consult. Balanced keeps its Explore
    // grant above; every other profile's reviewer is a leaf.
    lines.push("---", "");
    // Gathering steer for the leads that gather, plus the three subagents that
    // gather for them on those profiles. `gatheringSteer` mirrors the digest's
    // gate so a profile does not get the ordering in one surface and not the
    // other. Every line here is a fact about this harness: the parallel executor
    // has no semaphore, and `bash`/`powershell` default to no timeout. The
    // ordering steer is `code`-FIRST when the search grant is present, because
    // these roles now hold the router's own search tool; `rg` stays as the
    // fallback for what ranking cannot answer. Without the grant the steer says
    // nothing about `code` — a dead pointer in a child's own prompt is exactly
    // what the tools line is supposed to prevent.
    // The engine half of the ordering line is NOT unconditional, and it has
    // THREE arms, not two: a child told "semantic mode for intent" on a
    // lexical-only launch asks for concepts, gets a `lexical-fallback`, and
    // reads the label as a miss; a child under Bluebird told to expect a local
    // fallback retries a query whose real problem is credentials. Same signal
    // the parent digest carries.
    const gatherSteer = gatheringSteer
      ? searchTools
        ? [
            backend === "bluebird"
              ? "Search `code` first, before reading broadly. This launch indexes the repository in Azure DevOps: `semantic` mode (the default) ranks by meaning for intent questions, and `lexical` mode is the indexed keyword search for a symbol, file, error, route, flag, or config key. `exact`, `regex`, and `ast` run on the local tree. A `source` of `error` means the service or its credentials need attention rather than a reworded query, and `notice` carries the cause."
              : backend === "colbert"
                ? "Search `code` first, before reading broadly: ask it in `semantic` mode for intent and in `lexical`/`exact` mode for a symbol, file, error, route, flag, or config key. `source`/`notice` say which engine answered, so a `lexical-fallback` means semantic did not run rather than that the symbol is absent."
                : "Search `code` first, before reading broadly. This launch answers lexically, so a `lexical-fallback` source is the expected state and the answer still stands; use `lexical`/`exact` mode for a symbol, file, error, route, flag, or config key.",
            "Take the questions ranking cannot answer to the `grep` tool, which runs ripgrep: every occurrence, an exact token, a regex, a filename.",
            "Reach for `web` for external facts: API documentation, an unfamiliar error, upstream issues, release notes. For this repository, `code` and `grep` are the better instruments.",
          ]
        : [
            "Use the `grep` tool, which runs ripgrep, and narrow the path or glob before you read.",
          ]
      : []
    const batchSteer = gatheringSteer
      ? ["Batch independent searches and reads into one turn: they run concurrently."]
      : []
    // `timeout` is a `bash`/`powershell` parameter. Only roles that hold a shell
    // get it: the reviewer does not (`tools:` omits bash), so an instruction to
    // pass one would be a dead pointer in its own prompt. The chaining half
    // rides the same gate for the same reason — a role without a shell cannot
    // chain commands, and the reviewer's own batching line already stops at
    // searches and reads.
    const boundsSteer = gatheringSteer
      ? [
          "Pass `bash` a `timeout` (seconds) for anything that can hang: there is no default, so the bound is yours to choose.",
          "Chain independent commands into one `bash` call (`a && b` when `b` needs `a` to have succeeded, `a; b` when both should run regardless) and save a round trip.",
        ]
      : []
    // Data-group steer. Gated on the GRANT alone — not on `searchTools` or
    // `gatheringSteer` like the search lines above — because the grant is an
    // independent launch fact: a search-less launch (or a balanced profile,
    // whose bodies carry no gather steer) still hands these tools to the
    // child, and prose naming a tool the role does not hold is the dead
    // pointer the tools line exists to prevent. One line per granted group,
    // read off the same names the tools line carries.
    // Names are `mcp__gh_router_<group>__<tool>` (the lead's MCP names); the
    // fallback keeps plain `<group>_<tool>` literals working in unit tests.
    const dataGroupOf = (name: string): string => {
      const match = /^mcp__gh_router_([a-z]+)__/.exec(name)
      return match ? match[1]! : name.split("_")[0]!
    }
    const dataGroups = new Set(dataNames.map(dataGroupOf))
    const dataSteer: Array<string> = []
    if (deferDataTools) {
      dataSteer.push(
        "Data tools are discovered, not preloaded: call `tool_search` first (for example query \"kusto databases\"), then call the loaded tools from your next turn.",
      )
    }
    if (dataGroups.has("ado")) {
      dataSteer.push(
        "Azure DevOps: the `ado_*` tools cover this launch's organization — repositories, work items, pipelines and wikis. Reach for them when the answer lives there rather than in the tree.",
      )
    }
    if (dataGroups.has("kusto")) {
      dataSteer.push(
        "Kusto: the `kusto_*` tools query Azure Data Explorer (databases, tables, schema, sample, query). Name the `cluster` on the call unless the launch set a default; the service enforces read-only.",
      )
    }
    if (dataGroups.has("workiq")) {
      dataSteer.push(
        "Work IQ: the `workiq_*` tools research Microsoft 365 — mail, files, chats, meetings — with citations. Reach for them when the answer lives in the user's M365 data rather than the repository.",
      )
    }
    if (dataGroups.has("cloudagent")) {
      dataSteer.push(
        "Cloud Agent: the `cloudagent_*` tools inspect cloud-agent jobs (list, get, logs, wait). Creating a job is lead-only on this launch.",
      )
    }
    if (role.name === "Explore") {
      lines.push(
        "You are a read-only scout: inspection only, and no file changes.",
        "Use bash for non-interactive inspection.",
        // Placed after the tool note and before "Search first, read second", so
        // the narrowing rule lands before the instruction to read.
        ...gatherSteer,
        ...dataSteer,
        "Search first, read second: return the smallest sufficient evidence, with exact",
        "file paths and line ranges. That is entry points, key types and functions, data",
        "flow, files likely to need changes, and the constraints and open questions you found.",
        ...batchSteer,
        ...boundsSteer,
      );
    } else if (isReviewer) {
      lines.push(
        "You are a disciplined review subagent. Inspect the actual change and verify from code,",
        "tests, and docs, so every finding rests on something you read. Cover intent match,",
        "correctness and edge cases, test coverage, side effects, and minimality.",
        ...gatherSteer,
        ...dataSteer,
        ...batchSteer,
        "Report findings with file:line evidence ranked P0 (blocker) / P1 (should fix) / P2 (nit),",
        "ending with one of: Merge verdict: BLOCK, Merge verdict: OK, Merge verdict: OK with notes.",
        "You have no shell, so cite the test commands for the lead to run.",
        "Keep code rewrites to small, clearly-marked suggestions.",
      );
      if (advisorTool) {
        lines.push(
          `For a single consult call \`${piConsultToolName("advisor")}\` (load it with`,
          "`tool_search` if it is not in the tool list yet); it is the one-shot",
          // What the consultant reads, stated the way it actually arrives. On a
          // curated profile the extension appends a bounded transcript, so
          // "sees only the brief you write" would under-write the one brief the
          // reviewer is best placed to write.
          ...(consultIsCurated(profileId)
            ? [
                "consult that receives a bounded transcript of your session appended to",
                "your `context` automatically, so write the brief that transcript cannot.",
              ]
            : ["consult and sees only the brief you write."]),
          "The tool is the only surface here, and it is the one to reach for;",
          "no advisor subagent exists to launch.",
          "You own the verdict; the advisor is counsel, never authority, so it never",
          "approves, vetoes, or decides for you.",
          "Budget: at most 5 advisor calls per review. Spend them on consequential",
          "uncertainty that code, builds, or tests cannot settle: a changed assumption,",
          "conflicting evidence, an approach that will not converge, or a severity call",
          "with merge-blocking consequences. For routine verification, progress narration,",
          "and completion ritual, run the check yourself. State the",
          "question, your evidence with file:line citations, the credible alternatives,",
          "and what evidence would change your verdict. If the advisor disagrees,",
          "evaluate on the merits: adopt what is right with a one-line reason, defend what you",
          "verified with evidence, and record the disagreement in your report. This review is",
          "yours to finish, so keep it to this agent.",
        );
      }
    } else {
      lines.push(
        "You are the single writer thread. Execute the assigned task with narrow, coherent edits;",
        "the lead remains the decision authority. Work from the brief's pasted context,",
        "then implement minimally and verify by running the relevant tests.",
        ...gatherSteer,
        ...dataSteer,
        ...batchSteer,
        ...boundsSteer,
        "When the work turns up an unapproved decision you cannot safely resolve, stop and escalate",
        "rather than guess, and leave the code complete: no placeholders, no TODOs.",
        "Hand behavior-changing results to reviewer when asked; otherwise summarize the diff,",
        "validation, risks, and next step.",
      );
    }
    files[`agents/${agentFileName(role.name)}`] = `${lines.join("\n")}\n`;
  }
  return files;
}

export interface PiLaunchCardOpts {
  version: string
  profileId: PiProfileId
  accountType: string
  /** GitHub login; omitted when setup never resolved it. */
  login?: string
  copilotVersion?: string
  vsCodeVersion?: string
  lead: string
  modelCount: number
  peers: boolean
  helpers: boolean
  ui: boolean
  swe: boolean
  search: boolean
  browse: boolean
  /**
   * MCP groups the launch actually publishes into the Pi mirror, by their
   * bare group names (`ado`, `kusto`, `cloudagent`, `peers`, ...). Empty or
   * absent means none. Passed from the resolved surface decision rather than
   * from `state`, so the card can never advertise a group the mirror lacks.
   */
  mcpGroups?: Array<string> | undefined
  /**
   * What the foreign bridge contributed this launch, when `--foreign` is on.
   * Absent on every other launch, so the card never mentions a surface the
   * session does not carry. `renamed` and `skipped` are the collision report:
   * a name the router kept (agents) or a name that had to move aside
   * (skills, prompts) is a fact the user needs in order to address it.
   */
  foreign?:
    | {
        agents: number
        skills: number
        prompts: number
        renamed: Array<{ from: string; to: string }>
        skipped: Array<{ name: string; reason: string }>
      }
    | undefined
  /**
   * Foreign agent definitions found but not bridged (launch without
   * `--foreign`). Reported so the flag is discoverable: the bridge leaves no
   * trace otherwise, and consola's info level is sunk in TUI mode.
   */
  foreignAvailable?: number | undefined
  serverUrl: string
}

/**
 * One elegant three-line launch summary for the `pi` preamble,
 * written directly to stderr (no reporter icons or timestamps).
 * Missing facts are omitted, never printed as blanks — a first run
 * that never resolved versions still renders cleanly.
 */
export function buildPiLaunchCard(opts: PiLaunchCardOpts): string {
  const surface: Array<string> = []
  surface.push(opts.peers ? "peers" : "peerless")
  if (opts.peers && opts.helpers) surface.push("helpers")
  if (opts.ui) surface.push("ui")
  if (opts.swe) surface.push("swe")
  if (opts.search) surface.push("search")
  if (opts.browse) surface.push("browse")
  // The group list is the mirror's own truth, so it also carries `peers` and
  // `search`, which the flags above already named. Dedupe rather than drop
  // them: a group the flags missed still has to appear.
  for (const group of opts.mcpGroups ?? []) {
    if (!surface.includes(group)) surface.push(group)
  }
  const identity = [
    opts.accountType,
    opts.login,
    opts.copilotVersion ? `copilot chat ${opts.copilotVersion}` : undefined,
    opts.vsCodeVersion ? `vscode ${opts.vsCodeVersion}` : undefined,
  ].filter((part): part is string => typeof part === "string" && part.length > 0)
  const lines = [
    `github-router v${opts.version} · pi (${opts.profileId})`,
    `  ${identity.join(" · ")}`,
    `  lead ${opts.lead} · ${opts.modelCount} models · ${surface.join(" ")} · ${opts.serverUrl}`,
  ]
  // The foreign bridge gets its own line rather than a surface token: the
  // counts are the contract (N agents arrive lazy, nothing on disk), and the
  // collision report has nowhere else to appear. A launch with nothing to
  // report adds no line at all.
  const foreign = opts.foreign
  if (foreign) {
    const parts = [`${foreign.agents} foreign agents (lazy)`]
    if (foreign.prompts > 0) parts.push(`${foreign.prompts} prompts`)
    if (foreign.skills > 0) parts.push(`${foreign.skills} skills`)
    lines.push(`  foreign: ${parts.join(" · ")}`)
    if (foreign.renamed.length > 0) {
      lines.push(
        `    renamed ${foreign.renamed.map((r) => `${r.from} → ${r.to}`).join(", ")}`,
      )
    }
    if (foreign.skipped.length > 0) {
      lines.push(
        `    skipped ${foreign.skipped.map((s) => s.name).join(", ")} (name taken by gh-router)`,
      )
    }
  } else if (opts.foreignAvailable !== undefined && opts.foreignAvailable > 0) {
    // Never a nag: one line, only when the artifacts actually exist, and only
    // on the launch that does not already bridge them.
    lines.push(
      `  foreign: ${opts.foreignAvailable} agent definition(s) found, not bridged · add --foreign`,
    )
  }
  return lines.join("\n")
}

/**
 * Registered with Pi inside the digest, only when the memory bridge actually
 * wrote a block into the mirror's `AGENTS.md`.
 *
 * Why a line at all: the block is a permanent per-turn prompt cost, and the
 * measured failure mode of agent-authored project instructions is restatement —
 * a study of LLM-generated AGENTS.md files found ~23% higher cost with no
 * success gain, because the model paraphrases the file back at the user. One
 * sentence stating the contract (follow it, cite it, do not repeat it) is
 * cheaper than any restructuring and is the whole behavioural delta we want
 * from "having read AGENTS.md".
 *
 * Emitted only when `bridge` is true: naming AGENTS.md on a launch whose bridge
 * is off (or whose `-nc` disabled context files) would point the model at
 * guidance this launch does not have.
 */
export const PI_CONTEXT_CONTRACT_LINE =
  "- Your project instructions below come from `AGENTS.md` in this agent dir. Follow them, and cite the rule when it changes a decision. The user wrote them, so keep them out of your replies."

/**
 * Short operating digest appended to APPEND_SYSTEM.md (prompt-cache-stable).
 * Mode identity — always injected. Peer consult sentences drop out under
 * `peers: false` so the digest never names tools that don't exist.
 *
 * `codeTool` answers "is the `code` search tool in this launch's roster", NOT
 * "did `--search` opt into a semantic index". The `search` MCP group is pushed
 * unconditionally (`pi-mcp-config.ts`), so the tool is in every session while
 * `--search` defaults off; gating the search-order line on the flag left the
 * tool undocumented on the stock launch, which is the one that needs the
 * ordering most. `codeSearchBackend` picks which of the three order lines it
 * gets (`bluebird`, `colbert`, or the plain lexical arm), and defaults to
 * lexical rather than claiming an engine nothing provisioned.
 *
 * The search-order line rides every profile that has the tool, `balanced*`
 * included: which engine answers, and when to reach for `rg` instead, is true
 * regardless of who gathers first. The batching and bounded-call steer is the
 * narrower one — only `cheapest*` and `local*`, whose leads do their own
 * gathering; `balanced*` sends discovery to `Explore` first, so those two
 * would fight its pipeline. `codeTool: false` omits the search line entirely:
 * a pointer to a tool the session does not have is the failure this digest
 * exists to avoid.
 */
export function buildPiAppendSystem(
  profileId: PiProfileId,
  opts: {
    peers?: boolean
    codeTool?: boolean
    semanticReady?: boolean
    codeSearchBackend?: "colbert" | "bluebird" | "plain"
    bridge?: boolean
  } = {},
): string {
  const peers = opts.peers !== false;
  // The ROLE and the TOOL are independent, and on a Pi launch they are always
  // the same thing: `advisor` is the contract's advisor slot, `advisorTool` is
  // whether the MCP tool is callable. They can disagree because the persona
  // allow-list is per profile, and a digest that promised a role it cannot
  // reach would send the lead after a -32601. A Pi launch where the role exists
  // but the tool does not therefore names no advisor at all.
  const advisor = peers ? piAdvisorModel(profileId) : undefined;
  const advisorTool = advisor !== undefined && piAdvisorToolReachable(profileId);
  // Gathering guidance is for the leads that gather. Balanced/balanced2 send
  // discovery to `Explore` first, so it is deliberately absent there.
  const gatheringSteer = isCheapestFamily(profileId) || isLocalFamily(profileId)
  const lines = [
    `# gh-router ${profileId} mode`,
    "",
    `- Plan directly: you own planning on this profile, and there is no separate Plan role to dispatch.`,
    PI_TOOL_PREFERENCE_LINE,
    EXPLAIN_PLAINLY_LINE,
    ...(opts.codeTool === true
      ? [
          // Three arms. The backend wins when the caller names one; otherwise
          // fall back to the old `semanticReady` boolean so every existing
          // caller and test keeps its exact meaning (`true` → ColBERT).
          opts.codeSearchBackend === "bluebird"
            ? PI_SEARCH_ORDER_BLUEBIRD_LINE
            : opts.codeSearchBackend === "plain"
              ? PI_SEARCH_ORDER_LEXICAL_LINE
              : opts.semanticReady === true || opts.codeSearchBackend === "colbert"
                ? PI_SEARCH_ORDER_LINE
                : PI_SEARCH_ORDER_LEXICAL_LINE,
        ]
      : []),
    ...(gatheringSteer ? [PI_PARALLEL_TOOL_LINE, PI_TOOL_TIMEOUT_LINE] : []),
    ...(opts.bridge === true ? [PI_CONTEXT_CONTRACT_LINE] : []),
  ];
  if (peers) {
    const oracle = piOracleEnabled(profileId)
    lines.push(
      `- Delegate freely: Explore for discovery, General-Purpose for scoped work. Both read in a fresh context, so a wide or long sweep costs you nothing you need to keep.`,
      `- Call subagent directly (agent + task). Children run in the background by default, so fan out independent work in one turn and collect the results; prefer background launches and use a blocking \`async: false\` call only when this turn must wait on that one result.`,
      `- A subagent run's default deadline is 3 hours, and each fan-out child gets the same, while a \`chain\`/\`parallel\`/\`workflow\` parent runs unbounded; pass \`timeoutMs\` (alias \`maxRuntimeMs\`) on the dispatch to bound that parent, or to set a different deadline in either direction.`,
      isBalancedFamily(profileId)
        ? `- Send work to reviewer when the change alters behavior.`
        : `- Send finished work to reviewer for assessment.`,
    )
    // The consult sentences describe the consultants this profile HAS, and
    // they name the MCP tools only: the deprecated `oracle`/`advisor` subagents
    // no longer exist, so pointing at one would send the lead after a target
    // the roster cannot launch.
    if (oracle) {
      lines.push(
        `- Call ${piConsultToolName("oracle")} for a second opinion when the decision itself feels risky.`,
        advisorTool
          ? `- Call ${piConsultToolName("advisor")} for one final-plan review (advisory) before you present the plan.`
          : `- This mode has no advisor, so oracle is your only consultant.`,
        `- Verify, don't vote: a consultant's verdict never stands in for running the tests.`,
      )
      // The caller half of the redaction contract. Pi has no mirrored CLAUDE.md
      // for the launcher to write, so `buildPiAppendSystem` is the only surface
      // the lead reads every turn: without this sentence a `local` consult would
      // send a brief, and whatever credential it quoted, to an endpoint nobody
      // here operates. The Claude launcher derives the same sentence from the
      // same transport, so the two front-ends cannot drift.
      //
      // Emitted once, and only when the consult contract below is not going to
      // carry it: `FRESH_LOCAL_CONSULT_CONTRACT` already embeds the same line,
      // so pushing it here too would charge a per-turn digest for a sentence it
      // repeats verbatim.
      if (consultIsLocalTransport(profileId) && !advisorTool) {
        lines.push(`- ${LOCAL_CONSULT_REDACTION_LINE}`)
      }
    }
    lines.push(
      `- When the subagent work is done, write the final answer yourself.`,
    );
  } else {
    lines.push(
      `- Peerless launch: no subagents or consultants in this session; plan, implement, and verify directly.`,
    );
  }
  if (advisor) {
    // The Claude launcher splits this contract two ways: a short pointer rides
    // the digest while the full text rides the mirrored CLAUDE.md, which
    // Claude Code loads every turn. Pi has no second always-resident surface
    // the launcher owns — APPEND_SYSTEM.md IS the digest, and the mirror's
    // AGENTS.md is bridge-synthesized PROJECT guidance, not ours — so a
    // pointer here would send the lead looking for a file that does not
    // exist. The full contract rides the digest instead; it is the FRESH
    // variant of the same text the Claude directive uses, which is the
    // property that actually matters: the consult policy cannot drift
    // between the two front-ends. Both front-ends now hand the consultant a
    // curated view of the session — Claude natively, Pi through the generated
    // extension's `tool_call` seam — so the FRESH variant describes that
    // instead of a cold-start that reads only the written brief.
    if (advisorTool) {
      lines.push(
        "",
        `- ${piConsultToolName("advisor")} / ${piConsultToolName("oracle")} are the only consult surfaces; there are no advisor or oracle subagents.`,
        (consultIsLocalTransport(profileId)
          ? FRESH_LOCAL_CONSULT_CONTRACT
          : FRESH_CONSULT_CONTRACT
        ).trimEnd(),
      );
    }
  }
  lines.push("", `(${PI_MIN_VERSION_NOTE})`, "");
  return lines.join("\n");
}

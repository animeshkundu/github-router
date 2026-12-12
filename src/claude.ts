import process from "node:process"

import { defineCommand, type ArgsDef } from "citty"
import consola from "consola"

import {
  checkClaudeVersion,
  updateClaude,
} from "./lib/claude-version-check"
import { runSelfUpdate } from "./lib/self-update"
import {
  injectPeerMcpIntoMirror,
  resolveCodexCliBackend,
  resolveGroupKeysFromMirror,
  workersKeyOf,
  writePeerMcpRuntimeFiles,
} from "./lib/codex-mcp-config"
import { enableFileLogging } from "./lib/file-log-reporter"
import {
  hookLauncherDegradedWarning,
  resolveSelfInvocation,
} from "./lib/hook-launcher/self-invocation"
import { getCodexVersion, launchChild } from "./lib/launch"
import { injectAllowRules, planModeAllowRules } from "./lib/mcp-permissions-settings"
import { listModelsForEndpoint } from "./lib/model-validation"
import { ensureClaudeConfigMirror, PATHS, purgeNonRouterAgentsFromMirror, removeOwnClaudeConfigMirror, writeArtifactCredsToMirror, writeLaunchBoundSyntheticCredential } from "./lib/paths"
import { injectModelPickerSettingsFile } from "./lib/model-picker-settings"
import {
  buildArtifactOpenHookCommand,
  buildSessionBindHookCommand,
  buildStopHookCommand,
  captureLaunchBaseline,
  injectStopHookIntoSettingsFile,
  purgeNonRouterHooksForPinnedProfile,
  stopGateId,
  stopGateDisabled,
} from "./lib/orchestration/stop-gate-hook"
import { buildPlanReviewHookCommand, planReviewEnabled } from "./lib/orchestration/plan-review-hook"
import {
  fileBaselineStore,
  repoFingerprint,
  repoRoot,
  stopGateEnabledForRepo,
  trustRepo,
} from "./lib/orchestration/stop-gate-policy"
import {
  checksForDescriptor,
  descriptorHash,
  parseGateDescriptor,
  type GateDescriptor,
} from "./lib/orchestration/harness-parse"
import {
  discoverGateCommands,
  readDiscoveredGate,
  sourcesHash,
  writeDiscoveredGate,
} from "./lib/orchestration/gate-discovery"
import { liveExec } from "./lib/orchestration/live-exec"
import { hookMcpRuntimeFromEnv } from "./lib/orchestration/hook-mcp-client"
import { buildPromptSubmitHookCommand } from "./lib/orchestration/prompt-submit-hook"
import {
  FIRST_MATE_GUARD_MATCHER,
  buildFirstMateGuardHookCommand,
} from "./internal-first-mate-guard"
import { assertShapingInstalled } from "./lib/first-mate/operator-shaping"
import {
  activeDispatchModes,
  buildWorkerGuardHookCommand,
  guardToolMatcher,
} from "./lib/worker-dispatch"
import { buildFastDispatchGuardHookCommand } from "./internal-fast-dispatch-guard"
import {
  FAST_DISPATCH_TOOL_MATCHER,
} from "./lib/fast-dispatch-acl"
import {
  assertFastDispatchGuardInstalled,
} from "./lib/orchestration/fast-dispatch-hook"
import { buildMaxDispatchGuardHookCommand } from "./internal-max-dispatch-guard"
import {
  MAX_DISPATCH_TOOL_MATCHER,
  assertMaxDispatchGuardInstalled,
} from "./lib/max-dispatch-acl"
import {
  MAX_PROFILE_MODELS,
  MAX_PROFILE_NATIVE_EFFORTS,
  maxCodexReviewerModel,
  maxGeminiModel,
  maxGrokModel,
  maxOpusModel,
  maxReviewerModel as resolveMaxReviewerModel,
  maxSonnetModel,
} from "./lib/max-profile-contract"
import { buildArtifactReviewSkill, injectedSkillsForLaunch, writeInjectedSkill } from "./lib/injected-skills"
import { shouldUseInsecureTls } from "./lib/artifact/tools"
import { parseBoolEnv } from "./lib/exec"
import nodePath from "node:path"
import { tmpdir } from "node:os"
import { randomBytes } from "node:crypto"
import {
  agentNamesForToolAllowlist,
  buildPeerAwarenessSnippet,
  buildPeerAwarenessSummary,
  type McpGroup,
  type NativeAgentName,
} from "./lib/peer-mcp-personas"
import { injectAttributionSuppressionIntoSettingsFile } from "./lib/attribution-settings"
import {
  AIC_LEDGER_ENV,
  AIC_USER_STATUSLINE_ENV,
  buildAicStatusHookCommand,
  injectAicStatusLineIntoSettingsFile,
} from "./lib/aic-statusline-settings"
import {
  aicLedgerPath,
  aicSnapshot,
  formatAicExitSummary,
  removeAicLedgerFile,
  sweepStaleAicLedgerFiles,
} from "./lib/aic-ledger"
import {
  discountedUsdForSnapshot,
  formatDiscountedCostTable,
} from "./lib/copilot-discount"
import { appendPeerAwarenessToMirroredClaudeMd, appendToolbeltAwarenessToMirroredClaudeMd, buildOperatingDefaultsDigest, buildOperatingDefaultsDirective, type NativeAgentAvailability, prependArtifactPanelDirectiveToMirroredClaudeMd, prependOperatingDefaultsToMirroredClaudeMd, prependStyleDirectiveToMirroredClaudeMd } from "./lib/claude-md-injection"
import { availableToolCommands, buildToolbeltAwareness, toolbeltEnabled } from "./lib/toolbelt"
import { provisionToolbelt } from "./lib/toolbelt/provision"
import { colbertDegradedWarning, provisionAndIndexColbert, semanticSearchOptedIn } from "./lib/colbert"
import { startKeepAwake, stopKeepAwake } from "./lib/keep-awake"
import { warmTreeSitterPool } from "./lib/tree-sitter-pool/pool"
import { provisionBrowserAssets } from "./lib/browser-mcp/provision"
import {
  DEFAULT_CLAUDE_MODEL_FALLBACKS,
  isBudgetClaudeLead,
  pickClaudeDefault,
  resolveLeadSlugArg,
} from "./lib/port"
import {
  adoToolsEnabled,
  agentToolsEnabled,
  artifactToolsEnabled,
  kustoToolsEnabled,
  cloudAgentToolsEnabled,
  workiqToolsEnabled,
  browseAgentEnabled,
  browserCompoundToolsEnabled,
  browserToolsEnabled,
  fleetToolsEnabled,
  geminiAvailable,
  nativeSubagentModel,
  brainstormModel,
  reviewerModel,
  reviewerFastModel,
  resolveGeminiReviewModel,
  scoutModel,
  scribeModel,
  implementerFastModel,
  generalPurposeFastModel,
  standInToolEnabled,
  workerToolsEnabled,
  fastScoutModel,
  fastPlanModel,
  fastGeneralPurposeModel,
  fastReviewerModel,
  fastAdvisorModel,
  fastOracleModel,
  fastAstraModel,
  cheapAdvisorModel,
  cheapOracleModel,
  cheapReviewerModel,
  cheapestAdvisorModel,
  cheapestOracleModel,
  cheapestReviewerModel,
  balancedOracleModel,
  balancedReviewerModel,
} from "./lib/mcp-capabilities"
import {
  getClaudeCodeEnvVars,
  parseSharedArgs,
  setupAndServe,
  sharedServerArgs,
} from "./lib/server-setup"
import {
  formatBalancedPrerequisiteFailure,
  formatFastPrerequisiteFailure,
  formatMaxPrerequisiteFailure,
  formatCheap1mPrerequisiteFailure,
  formatCheapPrerequisiteFailure,
  formatCheapestPrerequisiteFailure,
  formatLocalPrerequisiteFailure,
  profileDescriptor,
  resolveLaunchProfile,
  validateBalancedProfilePrerequisites,
  validateFastProfilePrerequisites,
  validateLocalProfilePrerequisites,
  validateMaxProfileLaunch,
  validateCheap1mProfilePrerequisites,
  validateCheapProfilePrerequisites,
  validateCheapestProfilePrerequisites,
} from "./lib/launch-profile"
import {
  balancedContractFor,
  cheapestContractFor,
  consultIsLocalTransport,
  displayModelName,
  isBalancedFamily,
  isCheapestFamily,
  isLocalFamily,
  isPinnedLaunchProfile,
  localContractFor,
} from "./lib/profile-family"
import { launchBoundAccessToken, registerLaunch, unregisterLaunch } from "./lib/launch-registry"
import { LAUNCH_SECRET_HEADER } from "./lib/messages-identity-preflight"
import { state } from "./lib/state"
import { resolveModel } from "./lib/utils"
import { createFastLaunchCleanup } from "./lib/fast-launch-cleanup"
import {
  fastAdvisorClientEnabled,
  withFixedFastAdvisorArg,
} from "./lib/fast-advisor-client"
import {
  cheapAdvisorClientEnabled,
  withFixedCheapAdvisorArg,
} from "./lib/cheap-advisor-client"
import {
  cheapestAdvisorClientEnabled,
  withFixedCheapestAdvisorArg,
} from "./lib/cheapest-advisor-client"
import {
  CHEAP_PROFILE_MODELS,
  CHEAP_PROFILE_NATIVE_MODELS,
} from "./lib/cheap-profile-contract"
import { configureLocalEgress, localBaseUrl } from "./lib/local-egress"

export const claudeArgs = {
  ...sharedServerArgs,
  model: {
    alias: "m",
    type: "string",
    description:
      "Override the default model for Claude Code. Accepts a profile alias (fast, cheap, cheap1m, cheapest, cheapest2, cheaplocal, balanced, balanced2, max, local, local2), a full slug (e.g. claude-opus-4-7), or an Opus family shorthand (e.g. 4.7, 4.8, 4.6) which expands to the best variant for that family — adding the [1m] suffix when a 1M-context backend is in the catalog. `local` / `local2` send the main loop to a locally running Anthropic-compatible server instead of Copilot; `cheaplocal` keeps the main loop on Copilot and sends only its Advisor and Oracle there.",
  },
  localport: {
    type: "string" as const,
    description:
      "Port of the LOCAL MODEL SERVER that `-m local` / `-m local2` forward the main loop to (not the proxy's own --port). Default 11111, giving https://localhost:11111/v1. Inert on every other profile.",
  },
  localurl: {
    type: "string" as const,
    description:
      "Full base URL, including the /v1 prefix, of the local inference endpoint for `-m local` / `-m local2` (e.g. http://localhost:11111/v1). Sets scheme/host/path, which --localport cannot. Mutually exclusive with --localport. Inert on every other profile.",
  },
  "codex-mcp": {
    type: "boolean" as const,
    default: true,
    description:
      "Wire peer-model MCP personas (codex-critic, codex-reviewer, gemini-critic) into the spawned Claude Code session",
  },
  "codex-cli": {
    type: "boolean" as const,
    default: false,
    description:
      "Add a `codex mcp-server` stdio backend so codex-implementer can mutate files. Requires codex CLI 0.129+; gracefully falls back to HTTP-only if absent.",
  },
  "codex-mcp-only": {
    type: "boolean" as const,
    default: false,
    description:
      "Pass --strict-mcp-config to claude code so only github-router's MCP servers are loaded (hides user's existing MCP servers)",
  },
  stealth: {
    type: "boolean" as const,
    default: false,
    description:
      "Opt back into VS Code-only beta header filtering. Loses leverage features (task budgets, token-efficient tools, prompt caching, etc.) but minimizes the wire-fingerprint difference from VS Code Copilot Chat. By default the `claude` subcommand enables extended/leverage betas because the spawned Claude Code already identifies itself via UA and other headers — partial stealth doesn't buy much.",
  },
  "trust-gate": {
    type: "boolean" as const,
    default: false,
    description:
      "Explicitly record consent for the structural Stop-gate in THIS repo (pinned to the repo's root-commit). The gate is ON BY DEFAULT when a harness is detected (consent-by-launching), so this is now mostly redundant; it stays for explicit/scripted use. Disable the gate entirely with GH_ROUTER_DISABLE_STOP_GATE=1.",
  },
  "no-stop-gate": {
    type: "boolean" as const,
    default: false,
    description:
      "Disable the structural Stop-gate for THIS session (same effect as GH_ROUTER_DISABLE_STOP_GATE=1). Intended for driven/automated sessions where a blocking Stop hook would hang the turn-end while a fleet driver waits.",
  },
  "auto-update": {
    type: "boolean" as const,
    default: true,
    description:
      "Check for and install the latest Claude Code on launch via `claude update` (throttled to once per hour via ~/.local/share/github-router/last-update-check). `claude update` respects the real install method (native installer or npm), so it never creates a conflicting second install; builds too old to support it fall back to `npm install -g @anthropic-ai/claude-code@latest`. Set to false (--no-auto-update) to check and warn only. Falls back gracefully if claude/npm/network unavailable.",
  },
  "update-check": {
    type: "boolean" as const,
    default: true,
    description:
      "Check the npm registry for a newer Claude Code version on launch and warn if stale (non-blocking ~500ms cost). Set to false (--no-update-check) to skip the check entirely (useful for offline/CI). Independent from --auto-update: --no-update-check implies no auto-install (nothing to install since we never check).",
  },
  swe: {
    type: "boolean" as const,
    default: false,
    description:
      "Enable the SWE pipeline skills (gh-gather-context, gh-plan, gh-implement, gh-swe-pipeline) for a structured software-engineering workflow: bounded context gathering, then a reviewed plan, then parallel implementation. Pinned profiles only; without this flag the pipeline skills and their CLAUDE.md guidance are not injected.",
  },
} satisfies ArgsDef

/**
 * Build the argv to forward to the spawned `claude` child from citty's
 * rawArgs (every token after the `claude` subcommand). citty is non-strict,
 * so an unknown flag such as `--print`/`-p`… `--output-format` is absorbed
 * into the parsed `args` object AND its value swallowed, instead of landing
 * in `args._`; forwarding only `args._` therefore drops headless flags unless
 * the user wrapped them in `--`. Here we walk rawArgs and forward every token
 * that is NOT one of github-router's OWN declared flags (or that flag's
 * consumed value). Everything after a literal `--` is forwarded verbatim,
 * preserving the prior explicit-passthrough behavior.
 *
 * A child flag whose NAME collides with a github-router flag (`-p`/`--port`,
 * `-v`/`--verbose`, `-m`/`--model`, `-a`/`--account-type`, `-r`/`--rate-limit`,
 * `-g`/`--github-token`) is owned by github-router; forward it to the child
 * explicitly after `--` (e.g. `github-router claude -- -p`). Every other Claude
 * flag (`--print`, `--output-format`, `--resume`, `--continue`, …) flows
 * through automatically.
 */
export function collectChildPassthroughArgs(
  rawArgs: ReadonlyArray<string>,
  argsDef: ArgsDef,
): string[] {
  const known = new Set<string>()
  const stringTyped = new Set<string>()
  for (const [name, def] of Object.entries(argsDef)) {
    const rawAlias = "alias" in def ? def.alias : undefined
    const aliases =
      rawAlias === undefined
        ? []
        : Array.isArray(rawAlias)
          ? rawAlias
          : [rawAlias]
    for (const n of [name, ...aliases]) {
      known.add(n)
      if (def.type === "string") stringTyped.add(n)
    }
  }

  const forwarded: string[] = []
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i]
    // Explicit passthrough separator: forward everything after `--` verbatim
    // (matches the prior `args._`-only behavior, where citty routed post-`--`
    // tokens into `_`).
    if (tok === "--") {
      forwarded.push(...rawArgs.slice(i + 1))
      break
    }
    // A bare `-` or a non-dash token is a positional / value → forward.
    if (tok === "-" || !tok.startsWith("-")) {
      forwarded.push(tok)
      continue
    }
    const doubleDash = tok.startsWith("--")
    const afterDashes = tok.slice(doubleDash ? 2 : 1)
    const eq = afterDashes.indexOf("=")
    const rawName = eq >= 0 ? afterDashes.slice(0, eq) : afterDashes
    const hasInlineValue = eq >= 0
    const negated = doubleDash && rawName.startsWith("no-")
    const baseName = negated ? rawName.slice(3) : rawName

    const isKnown = known.has(rawName) || (negated && known.has(baseName))
    if (!isKnown) {
      // Unknown to github-router → belongs to the child claude (e.g. --print).
      forwarded.push(tok)
      continue
    }
    // Own flag: drop it. Also drop a separately-tokenized value for a
    // string-typed flag written as `--flag value` / `-a value` (no inline
    // `=`, next token present and not itself a flag). Booleans and `--no-…`
    // negations never consume a following token under citty/mri.
    const consumesValue =
      !negated
      && !hasInlineValue
      && stringTyped.has(rawName)
      && i + 1 < rawArgs.length
      && rawArgs[i + 1] !== "--"
      && !rawArgs[i + 1].startsWith("-")
    if (consumesValue) i++
  }
  return forwarded
}

export const claude = defineCommand({
  meta: {
    name: "claude",
    description: "Start the proxy server and launch Claude Code",
  },
  args: claudeArgs,
  async run({ args, rawArgs }) {
    // TTY requirement, with a narrowly-scoped opt-in bypass for headless
    // verification harnesses. `claude` normally assumes an interactive
    // terminal (the spawned Claude Code renders a TUI), so a piped-stdout
    // invocation (e.g. `bun run ./src/main.ts claude | cat`) is refused by
    // default. But `--print --input-format stream-json --output-format
    // stream-json` is Claude Code's own documented non-interactive mode —
    // it never touches the TTY — so an internal harness (e.g.
    // `scripts/probe-prompt-cache.ts`, see docs/prompt-caching.md) that
    // spawns exactly that combination has a legitimate reason to run with
    // piped stdio. `GH_ROUTER_ALLOW_HEADLESS_CLAUDE=1` opts into that path;
    // the default remains a hard TTY requirement for ordinary interactive
    // use, and the flag is not advertised as a general-purpose CLI option.
    const headlessProbeRequested =
      process.env.GH_ROUTER_ALLOW_HEADLESS_CLAUDE === "1"
      && rawArgs.includes("--print")
      && rawArgs.includes("--input-format")
      && rawArgs.includes("--output-format")
      && rawArgs.filter((arg) => arg === "stream-json").length >= 2
    if (!process.stdout.isTTY && !headlessProbeRequested) {
      consola.error("The claude subcommand requires a TTY (interactive terminal).")
      process.exit(1)
    }

    const parsed = parseSharedArgs(args as unknown as Record<string, unknown>)
    const requestedLaunchProfileId = resolveLaunchProfile(args.model)

    // Local-model egress (`-m local` / `-m local2`): resolve the endpoint ONCE,
    // before `setupAndServe` starts accepting requests. Both flags are declared
    // in `claudeArgs` so `collectChildPassthroughArgs` drops them (and their
    // value) from the spawned claude argv instead of forwarding them.
    // A bad endpoint spelling fails the launch here rather than surfacing
    // later as a connection error mid-session.
    try {
      configureLocalEgress({
        ...(typeof args.localurl === "string" ? { baseUrl: args.localurl } : {}),
        ...(typeof args.localport === "string" ? { port: args.localport } : {}),
        profileId: requestedLaunchProfileId,
      })
      // Echo the resolved endpoint so a wrong scheme or port is visible at
      // launch instead of as a TLS/connection error a few seconds later.
      // Printing the configuration is not probing it: no request is issued.
      if (isLocalFamily(requestedLaunchProfileId)) {
        consola.info(`[local] upstream ${localBaseUrl()}`)
      }
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      )
      process.exit(1)
    }
    const codexMcpEnabled = (args as Record<string, unknown>)["codex-mcp"] !== false
    // Opt-in SWE pipeline: the gather-context / plan / implement /
    // swe-pipeline skills, their slash commands, and their CLAUDE.md +
    // system-prompt mentions are injected ONLY when `--swe` is supplied.
    // Without it, pinned profiles launch with zero pipeline surface.
    const sweEnabled = (args as Record<string, unknown>)["swe"] === true

    // Fast and max native agents depend on the generated MCP runtime and their mandatory
    // Task/Agent ACL hook. Refuse this combination before setup or any runtime
    // artifact is written rather than silently launching with no native roster enforcement.
    if (requestedLaunchProfileId === "max" && ((args as Record<string, unknown>)["codex-cli"] as boolean | undefined)) {
      const message =
        "Max profile uses its fixed HTTP MCP surface; --codex-cli is not supported in max profile."
      process.stderr.write(`${message}\n`)
      process.exit(1)
    }
    if (
      (isPinnedLaunchProfile(requestedLaunchProfileId)
        || requestedLaunchProfileId === "max")
      && !codexMcpEnabled
    ) {
      const message =
        `github-router claude -m ${requestedLaunchProfileId} requires codex MCP wiring for its native roster and dispatch ACL; remove --no-codex-mcp or choose a standard model.`
      process.stderr.write(`${message}\n`)
      process.exit(1)
    }

    // Phase E P2.2: stealth-vs-leverage policy.
    // The `claude` subcommand defaults to LEVERAGE mode (extended-betas
    // ON) because the spawned Claude Code already identifies itself via
    // UA / editor-version / x-app headers — partial stealth doesn't
    // meaningfully reduce the wire fingerprint, and the cost of stealth
    // is losing features the user explicitly chose to install Claude
    // Code for (--max-budget-usd, token-efficient tools, prompt caching,
    // structured outputs, MCP, etc.).
    //
    // The `--stealth` flag opts back into the VS Code-only filter for
    // users who specifically want minimal wire diff over leverage.
    // The shared `--extended-betas` flag still works (treated as alias).
    //
    // Note: `advisor-tool-` is stripped in BOTH modes regardless of this
    // setting (Phase A: Copilot 400s on it). ADVISOR will be served via
    // Phase I's proxy-side translate path independently.
    if (args.stealth) {
      // Stealth wins if explicitly requested.
      parsed.extendedBetas = false
      consola.info(
        "Stealth mode: VS Code-only beta filtering. Leverage features disabled.",
      )
    } else if (!args["extended-betas"]) {
      // No explicit --extended-betas AND no --stealth → default ON.
      parsed.extendedBetas = true
    }
    // If user passed --extended-betas explicitly, parsed already reflects it.

    // Phase H P2: Claude Code version check + opt-in auto-update.
    // Default: check + auto-install if newer version available
    // (throttled to once per hour). The user explicitly chose to install
    // a Claude Code wrapper — they want the latest features and bug
    // fixes. Opt-out via --no-auto-update (check only, warn) or
    // --no-update-check (silence entirely). Best-effort: skips silently
    // if npm is offline or claude is not on PATH. The check happens
    // BEFORE setupAndServe so a stale version doesn't get spawned.
    if (args["update-check"] !== false) {
      try {
        const versionCheck = await checkClaudeVersion({
          noCheck: false,
        })
        if (versionCheck.skipped && versionCheck.skipReason === "no-claude") {
          // Claude isn't on PATH — let launchChild surface the more
          // contextual "claude not found" error in the spawn step.
          consola.debug(
            "claude --version probe failed; skipping auto-update.",
          )
        } else if (versionCheck.skipped && versionCheck.skipReason === "no-npm") {
          // npm view failed — likely offline. Don't block launch.
          consola.debug(
            "npm view @anthropic-ai/claude-code failed; skipping auto-update check (likely offline).",
          )
        } else if (
          versionCheck.needsUpdate
          && versionCheck.installedVersion
          && versionCheck.latestVersion
        ) {
          if (args["auto-update"] !== false) {
            try {
              await updateClaude(versionCheck.latestVersion)
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              consola.warn(
                `Auto-update of Claude Code from ${versionCheck.installedVersion} to ${versionCheck.latestVersion} failed (${msg}); continuing with installed version. Run \`claude update\` (or \`npm install -g @anthropic-ai/claude-code@latest\`) manually to retry.`,
              )
            }
          } else {
            consola.warn(
              `Claude Code v${versionCheck.installedVersion} is installed; v${versionCheck.latestVersion} is available. Run with --auto-update (the default) to install on launch, or \`claude update\` manually.`,
            )
          }
        }
      } catch (err) {
        // Whole version-check should never block launch.
        consola.debug("Claude version check failed:", err)
      }
    }

    let server: Awaited<ReturnType<typeof setupAndServe>>["server"]
    let serverUrl: string
    try {
      const result = await setupAndServe({
        ...parsed,
        port: parsed.port, // undefined = random port
        silent: true,
      })
      server = result.server
      serverUrl = result.serverUrl
    } catch (error) {
      consola.error("Failed to start server:", error instanceof Error ? error.message : error)
      process.exit(1)
    }

    // Queue a best-effort self-update of github-router itself (detached,
    // applies next launch). Fire-and-forget so the bounded npm probe
    // never delays spawning Claude Code.
    void runSelfUpdate({ selfUpdate: args["self-update"] !== false })

    // A failed mirror provision happens after the server is listening but before
    // any runtime artifacts exist. Close the server explicitly before exiting;
    // process.exit does not await pending shutdown work.
    const cleanupPreMirrorFailure = createFastLaunchCleanup({
      server,
      stopKeepAwake,
      removeMirror: removeOwnClaudeConfigMirror,
    })

    // Provision the router-owned CLAUDE_CONFIG_DIR with our synthetic
    // .credentials.json + a snapshot copy of the user's ~/.claude/.
    // The spawned Claude Code (and any teammates it spawns via the
    // agent-teams primitive) reads this dir instead of ~/.claude/,
    // finds our synthetic credential, and authenticates — closing the
    // teammate-spawn allowlist gap that drops ANTHROPIC_AUTH_TOKEN.
    // See ensureClaudeConfigMirror in src/lib/paths.ts.
    //
    // Run BEFORE enableFileLogging so a fatal credentials-write failure
    // surfaces on the user's terminal (we only throw on the credentials
    // write — copy failures of individual user files are debug-logged
    // and skipped).
    try {
      await ensureClaudeConfigMirror()
    } catch (err) {
      consola.error(
        `Failed to provision CLAUDE_CONFIG_DIR mirror: ${
          err instanceof Error ? err.message : String(err)
        }. Spawned Claude Code would not be able to authenticate.`,
      )
      await cleanupPreMirrorFailure()
      process.exit(1)
    }

    enableFileLogging() // redirect errors/warnings to file; suppress terminal output

    // Fast runtime artifacts are not owned by `launchChild` until its shutdown
    // callback is transferred. Keep an explicit pre-spawn cleanup handle so a
    // fast-only setup failure cannot leave runtime files or a launch-registry
    // entry behind while the broad standard-profile catch remains lenient.
    let fastRuntimeCleanup: (() => Promise<void>) | undefined
    let fastLaunchId: string | undefined
    let fastCleanupPromise: Promise<void> | undefined
    const disposeFastRuntime = async (): Promise<void> => {
      if (!fastRuntimeCleanup) return
      fastCleanupPromise ??= fastRuntimeCleanup()
      await fastCleanupPromise
    }
    const resetFastRuntimeOwnership = (): void => {
      fastRuntimeCleanup = undefined
      fastLaunchId = undefined
    }
    const cleanupFastLaunch = createFastLaunchCleanup({
      server,
      stopKeepAwake,
      removeMirror: removeOwnClaudeConfigMirror,
      runtimeCleanup: async () => {
        if (fastRuntimeCleanup) await fastRuntimeCleanup()
      },
    })
    const fastFatal = async (message: string): Promise<never> => {
      consola.error(message)
      process.stderr.write(`${message}\n`)
      await cleanupFastLaunch()
      process.exit(1)
      throw new Error("process.exit returned unexpectedly")
    }

    // Two slugs flow through this code:
    //   * `chosenSlug` — the value we set for `ANTHROPIC_MODEL`. Must be an
    //     Anthropic-published slug (e.g. `claude-opus-4-8`) so Claude Code's
    //     hardcoded `/model` registry matches it and the UI shows the right
    //     menu entry. The proxy's resolver translates this back to a Copilot
    //     slug at request time, so the actual upstream call still works.
    //   * `resolvedSlug` — the Copilot-side slug after `resolveModel`. Used
    //     only for cache-presence validation (fallback chain) and the
    //     launch banner.
    //
    // For the implicit-default path only, we walk
    // DEFAULT_CLAUDE_MODEL_FALLBACKS when neither the default nor any
    // earlier fallback resolves to a model present in the Copilot cache.
    // Explicit `--model` is respected as-is — including Copilot slugs
    // (which Claude Code's UI won't recognize, but power users may want
    // for explicit pinning).
    // `-m 4.7` / `-m 4.8` shorthand: treat a bare "N.M" value as an
    // Opus-family preference and let pickClaudeDefault pick the best
    // variant for that family (adding [1m] when an opus-N.M-1m backend
    // exists in the catalog). Full slugs and any non-matching string
    // continue to pass through unchanged. `usingDefault` stays false
    // for shorthand so the DEFAULT_CLAUDE_MODEL_FALLBACKS walk doesn't
    // override an explicit family request with the next-older Opus.
    //
    // `-m fast` now selects the explicit Luna profile. Profile selection uses the
    // RAW alias below, while lead resolution maps it to gpt-6-luna; a direct
    // Luna pin remains a standard-surface launch.
    // Trimmed, and it must stay in lockstep with `resolveLeadSlugArg`'s own
    // trim: that helper treats `-m "   "` as absent and returns the default, so
    // computing `usingDefault` from the untrimmed argument would pick the
    // default model while suppressing the fallback walk that exists to rescue
    // it when the catalog lacks that family.
    const usingDefault = !args.model?.trim()
    const requestedSlug = resolveLeadSlugArg(args.model)
    // Resolved from the RAW `-m` argument, never the resolved lead slug —
    // see `resolveLaunchProfile`'s doc for why: only the literal "fast"
    // alias narrows the surface, so a direct `-m gpt-6-luna` pin stays a
    // standard-surface launch even though it drives the same model.
    const launchProfileId = resolveLaunchProfile(args.model)
    if (launchProfileId === "fast") {
      // Capability-availability prerequisites for the EXACT fast roster —
      // not an allowlist of models selectable later. Checked once, here,
      // against the catalog `setupAndServe` just populated; a partial
      // catalog fails the whole launch rather than silently substituting
      // or dropping an agent.
      const prereqCheck = validateFastProfilePrerequisites(state.models)
      if (!prereqCheck.ok) {
        const message = formatFastPrerequisiteFailure(prereqCheck.missing)
        await fastFatal(message)
      }
    } else if (launchProfileId === "max") {
      const prereqCheck = validateMaxProfileLaunch(state.models)
      if (!prereqCheck.ok) {
        const message = formatMaxPrerequisiteFailure(prereqCheck.missing)
        await fastFatal(message)
      }
    } else if (launchProfileId === "cheap" || launchProfileId === "cheap1m") {
      // The cheap family shares fast's exact-roster discipline, but its
      // context gate is LEAD-ONLY and profile-specific: cheap1m requires the
      // Gemini leader to advertise 1M, while cheap only needs it to clear
      // the 200K default floor it actually runs at. Every subagent runs at
      // the 200K default window and only needs tool calls, its fixed effort,
      // and a supported endpoint (see `validateCheap*ProfilePrerequisites`).
      const prereqCheck =
        launchProfileId === "cheap1m"
          ? validateCheap1mProfilePrerequisites(state.models)
          : validateCheapProfilePrerequisites(state.models)
      if (!prereqCheck.ok) {
        const message =
          launchProfileId === "cheap1m"
            ? formatCheap1mPrerequisiteFailure(prereqCheck.missing)
            : formatCheapPrerequisiteFailure(prereqCheck.missing)
        await fastFatal(message)
      }
    } else if (isCheapestFamily(launchProfileId)) {
      // `cheapest` and `cheapest2` validate the same roster against their own
      // family contract (the `-2` sibling swaps the Sol identities and the
      // Advisor effort).
      const prereqCheck = validateCheapestProfilePrerequisites(
        state.models,
        {},
        launchProfileId,
      )
      if (!prereqCheck.ok) {
        await fastFatal(
          formatCheapestPrerequisiteFailure(prereqCheck.missing, launchProfileId),
        )
      }
    } else if (isBalancedFamily(launchProfileId)) {
      // The balanced tier runs the Sol lead and every subagent at the 200K
      // default window with fixed efforts/endpoints (see
      // `validateBalancedProfilePrerequisites`).
      const prereqCheck = validateBalancedProfilePrerequisites(
        state.models,
        {},
        launchProfileId,
      )
      if (!prereqCheck.ok) {
        await fastFatal(
          formatBalancedPrerequisiteFailure(prereqCheck.missing, launchProfileId),
        )
      }
    } else if (isLocalFamily(launchProfileId)) {
      // The lead and every native role run on the local endpoint, which has no
      // Copilot catalog entry and must not be checked against one. Only
      // `local2`'s Advisor is served by Copilot, so only its model is
      // validated; `local` has nothing to check and returns ok unconditionally.
      const prereqCheck = validateLocalProfilePrerequisites(
        state.models,
        launchProfileId,
      )
      if (!prereqCheck.ok) {
        await fastFatal(
          formatLocalPrerequisiteFailure(prereqCheck.missing, launchProfileId),
        )
      }
    } else {
      // Standard profile behavior is unchanged. This branch intentionally keeps
      // all ordinary launches on the existing catalog/model flow.
    }
    let chosenSlug = requestedSlug
    // A local lead id (`opus`/`sonnet`/`haiku`) is NOT a Copilot slug, and
    // `resolveModel`'s opus-family preference would rewrite it to
    // `claude-opus-5.5` — a model the local server has never heard of, and one
    // the catalog warning below would then chase. Resolve nothing on this path.
    let resolvedSlug = isLocalFamily(launchProfileId)
      ? chosenSlug
      : resolveModel(chosenSlug)

    if (usingDefault && state.models && !isLocalFamily(launchProfileId)) {
      const inCache = (slug: string) =>
        state.models?.data.some((m) => m.id === resolveModel(slug)) ?? false
      if (!inCache(chosenSlug)) {
        for (const fallback of DEFAULT_CLAUDE_MODEL_FALLBACKS) {
          if (inCache(fallback)) {
            // Re-derive through pickClaudeDefault so 1M detection runs against
            // the FALLBACK's own family. The constant holds bare slugs, so
            // assigning one directly silently drops [1m] accounting on a
            // family that is 1M-capable — the user lands on a working model
            // with a 200k context budget it did not need to accept.
            // `inCache` already proved the family is present, so this cannot
            // trigger pickClaudeDefault's family-absent warning.
            const fallbackSlug = pickClaudeDefault(
              fallback.replace(/^claude-opus-/, ""),
            )
            consola.info(
              `Default model "${chosenSlug}" not in your Copilot model list; falling back to "${fallbackSlug}".`,
            )
            chosenSlug = fallbackSlug
            resolvedSlug = resolveModel(fallbackSlug)
            break
          }
        }
      }
    }

    if (resolvedSlug !== chosenSlug) {
      consola.info(`Model "${chosenSlug}" resolved to "${resolvedSlug}"`)
    }
    const modelEntry = isLocalFamily(launchProfileId)
      ? undefined
      : state.models?.data.find((m) => m.id === resolvedSlug)
    // A local lead id is deliberately absent from the Copilot catalog; warning
    // that `opus` is "not found" would be reporting the design as a fault.
    if (!modelEntry && !isLocalFamily(launchProfileId)) {
      const available = listModelsForEndpoint("/v1/messages")
      consola.warn(
        `Model "${resolvedSlug}" not found. Available claude models: ${available.join(", ")}`,
      )
    }

    // Banner shows the round-trip so the user sees both names. Claude Code's
    // UI will display the chosenSlug; Copilot upstream sees resolvedSlug.
    const banner =
      chosenSlug === resolvedSlug
        ? chosenSlug
        : `${chosenSlug} → ${resolvedSlug}`
    // Print to stderr directly — consola's terminal reporter is already gone
    process.stderr.write(`Server ready on ${serverUrl}, launching Claude Code (${banner})...\n`)

    // Add the profile's live-catalog-gated rows through Claude Code's supported
    // `modelPicker` setting. This is independent of MCP wiring, so Standard
    // `--no-codex-mcp` still gets the same picker. The target is the per-launch
    // mirror provisioned above, never the operator's real settings.json.
    // Preserve an existing user-curated modelPicker wholesale. Its effective
    // row ids still feed the launch-global compaction minimum. Failures are
    // visible but non-fatal: explicit `-m` remains available and env setup
    // falls back to the router-declared profile rows.
    // Pinned profiles (fast/cheap/cheap1m/cheapest/balanced) run router-provided
    // surfaces only. The mirror is a disposable per-launch snapshot, so
    // purging user-supplied agents and guarded hooks here never touches
    // the operator's real `~/.claude/` — it just keeps a stale custom
    // picker/guard/subagent from surviving into the pinned session.
    // Router hook/agent injection below re-adds the profile's own rows.
    // (Kept in lockstep with `routerWinsPicker` in model-picker-settings:
    // every profile whose picker the router overwrites gets its mirror
    // purged too, so a stale `[1m]`-frontmatter custom agent cannot survive
    // into a strict-200K session.)
    if (isPinnedLaunchProfile(launchProfileId)) {
      try {
        const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
        const purgedHooks = await purgeNonRouterHooksForPinnedProfile(settingsPath)
        if (purgedHooks.removed > 0) {
          consola.info(
            `Removed ${purgedHooks.removed} non-router hook entries from this launch's isolated settings (${launchProfileId} provides its own hooks).`,
          )
        }
      } catch (err) {
        consola.warn(
          `Non-router hook purge skipped: ${err instanceof Error ? err.message : String(err)}.`,
        )
      }
      try {
        const purgedAgents = await purgeNonRouterAgentsFromMirror()
        if (purgedAgents > 0) {
          consola.info(
            `Removed ${purgedAgents} non-router subagent files from this launch's isolated agents dir (${launchProfileId} provides its own roster).`,
          )
        }
      } catch (err) {
        consola.warn(
          `Non-router subagent purge skipped: ${err instanceof Error ? err.message : String(err)}.`,
        )
      }
    }
    let pickerModels: string[] | undefined
    try {
      const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
      const picker = await injectModelPickerSettingsFile(settingsPath, launchProfileId)
      pickerModels = picker.models
      if (picker.reason === "user-set") {
        consola.info(
          "Preserving the user-configured modelPicker for this launch; router-curated rows were not merged.",
        )
      } else if (picker.reason === "router-overwrite") {
        consola.info(
          "Replaced a stale modelPicker in this launch's isolated settings with the router-curated rows for this profile.",
        )
      }
    } catch (err) {
      consola.warn(
        `Model-picker settings injection skipped: ${
          err instanceof Error ? err.message : String(err)
        }. Use an explicit -m model if the curated rows are unavailable.`,
      )
    }
    const envVars = getClaudeCodeEnvVars(
      serverUrl,
      chosenSlug,
      launchProfileId,
      pickerModels,
    )

    // Pinned-profile guarantee check: cheap/cheapest/balanced must never carry a
    // `[1m]` accounting bracket on any selectable id (lead, tier rows, or
    // picker rows) — warn loud if one slipped through so it gets fixed at
    // the seeding layer rather than silently relying on the request-time
    // backstop. `fast`/`cheap1m` leads intentionally keep 1M. These profiles
    // also seed CLAUDE_CODE_DISABLE_1M_CONTEXT=1, which gates the client's
    // `[1m]` unlock entirely — so a decorated row here would be doubly wrong
    // (a "(1M)" label that still budgets 200K). No exemptions: every picker
    // row in these profiles is bare.
    if (launchProfileId === "cheap" || isCheapestFamily(launchProfileId) || isBalancedFamily(launchProfileId) || isLocalFamily(launchProfileId)) {
      const suspectKeys = [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_CUSTOM_MODEL_OPTION",
      ].filter((key) => typeof envVars[key] === "string" && /\[1m\]/i.test(envVars[key] as string))
      const suspectPicker = (pickerModels ?? []).filter((id) => /\[1m\]/i.test(id))
      if (suspectKeys.length > 0 || suspectPicker.length > 0) {
        consola.warn(
          `Pinned-profile context leak (${launchProfileId} must be bare 200K): `
          + [...suspectKeys.map((key) => `env:${key}`), ...suspectPicker.map((id) => `picker:${id}`)].join(", "),
        )
      }
      // The 200K accounting itself comes from CLAUDE_CODE_DISABLE_1M_CONTEXT=1
      // (bare ids alone don't deliver it: every row maps via `behavesAs` onto
      // a known Claude model whose client-side profile is native-1M — verified
      // against Claude Code 2.1.288). The check reads the EFFECTIVE value
      // (seeded vars, else the inherited parent env) because the client's
      // gate is a raw truthiness read: a parent "0" also disables 1M, so only
      // a falsy effective value (unset or "") means ~1M accounting. If the
      // seed is ever skipped, the session silently budgets ~1M, so say so
      // loudly.
      const effectiveDisable1M = envVars.CLAUDE_CODE_DISABLE_1M_CONTEXT
        ?? process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      if (!effectiveDisable1M) {
        consola.warn(
          `Pinned-profile context leak (${launchProfileId} must be bare 200K): `
          + "CLAUDE_CODE_DISABLE_1M_CONTEXT is not effectively set — the lead may budget ~1M despite bare ids.",
        )
      }
    }
    if (isPinnedLaunchProfile(launchProfileId)) {
      consola.info(
        `Pinned launch: profile=${launchProfileId} lead=${chosenSlug} pickerRows=${pickerModels?.length ?? 0}.`,
      )
      // Cheapest/balanced default-row breadcrumb (launch makes no model calls, so
      // this is free): the FIRST Luna picker row must be bare 200K, no
      // lead-capable env var may carry the `[1m]` bracket, the 1M-context
      // disable flag must be seeded (bare ids alone do NOT deliver 200K —
      // every row's `behavesAs` target is native-1M in the client catalog),
      // and the session effort must resolve to the contracted lead effort
      // (`max` — the client stamps its `high` default onto lead requests and
      // the proxy keeps explicit lead effort, so without the seed the wire
      // runs high; verified by live capture). A decorated first row, a
      // decorated env value, a missing flag, or an unrecognized effort value
      // would make Claude Code default the session to ~1M accounting or
      // off-contract effort; surface that loudly instead of silently.
      if (isCheapestFamily(launchProfileId) || isBalancedFamily(launchProfileId)) {
        const rows = pickerModels ?? []
        const firstLuna = rows.find((id) => id.replace(/(?:\[1m\])+$/i, "") === "gpt-6-luna")
        // When picker injection was skipped (pickerModels undefined) the
        // default row cannot be verified — report, don't fail the check.
        const rowsVerified = pickerModels !== undefined
        const defaultRowBare = !rowsVerified || (firstLuna !== undefined && !/\[1m\]/i.test(firstLuna))
        const bracketedLeadEnv = [
          "ANTHROPIC_MODEL",
          "ANTHROPIC_DEFAULT_OPUS_MODEL",
          "ANTHROPIC_DEFAULT_SONNET_MODEL",
          "ANTHROPIC_DEFAULT_HAIKU_MODEL",
          "ANTHROPIC_CUSTOM_MODEL_OPTION",
        ].filter((key) => typeof envVars[key] === "string" && /\[1m\]/i.test(envVars[key] as string))
        const disableSeeded = Boolean(
          envVars.CLAUDE_CODE_DISABLE_1M_CONTEXT
            ?? process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT,
        )
        const effectiveEffort = (
          envVars.CLAUDE_CODE_EFFORT_LEVEL
          ?? process.env.CLAUDE_CODE_EFFORT_LEVEL
          ?? ""
        ).trim()
        // Exact match against the canonical lowercase contract values: client
        // case-sensitivity is unverified, so "MAX" warns (actionable — use
        // "max") rather than assuming it works. A recognized-but-off-contract
        // level is an operator override (presence guard respected it), so it
        // gets an info note, not the regression warn; only an unrecognized or
        // empty value means the contract is actually broken.
        const contractedEffort = isCheapestFamily(launchProfileId)
          ? cheapestContractFor(launchProfileId).leadEffort
          : balancedContractFor(launchProfileId).leadEffort
        const effortOk = effectiveEffort === contractedEffort
        const effortRecognized = ["low", "medium", "high", "xhigh", "max"].includes(
          effectiveEffort.toLowerCase(),
        )
        consola.info(
          `Pinned default-row check (${launchProfileId}): firstLunaRow=${firstLuna ?? "none"} defaultRowBare=${rowsVerified ? defaultRowBare : "unverified"} bracketedLeadEnv=${bracketedLeadEnv.length === 0 ? "none" : bracketedLeadEnv.join(",")} disable1m=${disableSeeded} leadEffort=${effectiveEffort || "none"}.`,
        )
        if (!defaultRowBare || bracketedLeadEnv.length > 0 || !disableSeeded || !effortOk) {
          if (effortOk || effortRecognized) {
            if (!effortOk) {
              consola.info(
                `Operator lead-effort override (${launchProfileId}): session runs at ${effectiveEffort} instead of contracted ${contractedEffort}; subagent/advisor/oracle efforts are unaffected.`,
              )
            }
            if (!defaultRowBare || bracketedLeadEnv.length > 0 || !disableSeeded) {
              consola.warn(
                `Pinned default-row regression (${launchProfileId}): the lead row is not bare 200K — the session may default to 1M accounting.`,
              )
            }
          } else {
            consola.warn(
              `Pinned default-row regression (${launchProfileId}): the lead row is not bare 200K at contracted effort — the session may default to 1M accounting or off-contract effort.`,
            )
          }
        }
      }
    }

    // Forward unrecognized flags (e.g. --print / --output-format / --resume)
    // to the spawned Claude Code child. citty is non-strict, so those land in
    // the parsed `args` object with their values swallowed rather than in
    // `args._`; walking rawArgs and dropping only github-router's OWN flags
    // makes `github-router claude -m <model> --print "…"` work headless
    // without requiring the `--` separator. See collectChildPassthroughArgs.
    let extraArgs = collectChildPassthroughArgs(rawArgs, claudeArgs)
    if (launchProfileId === "fast") {
      // Claude Code renders/persists Advisor identity from its own session
      // setting, independently of the proxy's nested Advisor dispatch. Pin both
      // layers to the same fixed model and remove every caller-supplied value so
      // a mirrored `advisorModel` or passthrough flag cannot make the UI lie.
      extraArgs = withFixedFastAdvisorArg(
        extraArgs,
        fastAdvisorClientEnabled(process.env),
      )
    } else if (launchProfileId === "cheap" || launchProfileId === "cheap1m" || isBalancedFamily(launchProfileId)) {
      // Same pinning discipline as fast, but to the BARE 200K Advisor slug
      // (see `CHEAP_PROFILE_ADVISOR_CLIENT_MODEL`). Balanced shares cheap's
      // Sol Advisor identity, so it reuses the same pin.
      extraArgs = withFixedCheapAdvisorArg(
        extraArgs,
        cheapAdvisorClientEnabled(process.env),
      )
    } else if (isCheapestFamily(launchProfileId)) {
      // The family's own Advisor identity: `cheapest` pins `gpt-5.6-sol`,
      // `cheapest2` pins `gpt-6.2-sol`, both BARE (200K default window).
      extraArgs = withFixedCheapestAdvisorArg(
        extraArgs,
        cheapestAdvisorClientEnabled(process.env),
        cheapestContractFor(launchProfileId).advisorClientModel,
      )
    } else if (isLocalFamily(launchProfileId)) {
      // Both local members carry the curated Advisor. The client label comes
      // from the family contract: `local2` pins its billed Sol slug, while
      // `local` pins the opaque id its endpoint publishes. Caller-supplied
      // values are stripped (including after `--`) and the operator opt-out
      // still wins.
      extraArgs = withFixedCheapestAdvisorArg(
        extraArgs,
        cheapestAdvisorClientEnabled(process.env),
        localContractFor(launchProfileId).advisorClientModel,
      )
    }

    // LLM toolbelt: materialize curated CLI tools (rg/fd/jq/sd/sg/yq)
    // into the router bin dir prepended to the agent's PATH (the prepend
    // itself is done in getClaudeCodeEnvVars). Materialization runs in
    // the BACKGROUND so it never delays launch; the awareness one-liner
    // lists EVERY curated tool reachable this launch (system installs +
    // the toolbelt bin), appended to the mirrored CLAUDE.md so the main
    // agent AND descendants know which fast tools to prefer. Best-effort.
    if (toolbeltEnabled()) {
      void provisionToolbelt().catch((err) =>
        consola.debug("Toolbelt provisioning failed:", err),
      )
      const toolbeltLine = buildToolbeltAwareness(availableToolCommands())
      if (toolbeltLine) {
        try {
          await appendToolbeltAwarenessToMirroredClaudeMd(toolbeltLine)
        } catch (err) {
          consola.warn(
            `Toolbelt CLAUDE.md append failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      }
    }

    // Best-effort ColBERT semantic-search provision + background index of
    // the launch cwd (if a git repo). Opt-IN via --search (no-op otherwise);
    // never blocks launch, never throws.
    void provisionAndIndexColbert()

    // Surface a terminally-failed semantic index to the HUMAN. Without this
    // the only signals are a `notice` the model reads and a log line, so a
    // degraded index can (and did) go unnoticed for weeks. Fire-and-forget:
    // lexical search still works, so this must never delay or fail a launch.
    void colbertDegradedWarning(undefined, { logsToFile: true })
      .then((warning) => {
        if (warning) process.stderr.write(`${warning}\n`)
      })
      .catch(() => {})

    // Best-effort, bounded launch warm-up: ready one tree-sitter worker.
    // Opt out with GH_ROUTER_DISABLE_TS_POOL_WARMUP=1.
    void warmTreeSitterPool()

    // Best-effort: keep the machine awake while the proxy/Claude Code
    // session runs (win32 default-on; opt out GH_ROUTER_DISABLE_KEEP_AWAKE=1).
    // Released via stopKeepAwake() in the shutdown chain below AND via the
    // module's own self-registered SIGINT/SIGTERM/exit reaper.
    startKeepAwake()

    // Best-effort: materialize the browser extension + bridge into the
    // stable app-dir and stamp the running version, so a one-time "Load
    // unpacked" survives npx/bunx upgrades. Gated on --browse; never
    // blocks launch, never throws.
    if (browserToolsEnabled()) {
      void provisionBrowserAssets().catch((err) =>
        consola.debug("Browser extension provisioning failed:", err),
      )
    }

    // Peer-MCP wiring. Default-on. When enabled:
    //   1. Decide between HTTP backend (always works, read-only personas)
    //      and the `--codex-cli` stdio backend (requires codex 0.129+,
    //      adds the implementer persona).
    //   2. Resolve the profile's third-lab peer from the live Copilot catalog
    //      (standard prefers Gemini Pro; max uses Grok/high then Gemini Flash/high).
    //   3. Generate a per-launch nonce, write the MCP config tempfile
    //      under PATHS.CLAUDE_RUNTIME_DIR with mode 0o600, AND write
    //      one .md subagent file per peer agent into ~/.claude/agents/
    //      (Phase 2.5 — `--agents` JSON does NOT populate Claude Code's
    //      Task subagent_type enum on v2.1.138; .md files in the canonical
    //      agents dir do).
    //   4. Inject `--mcp-config <path>` into the spawned Claude Code's
    //      argv. Add `--strict-mcp-config` if the user explicitly opts
    //      out of their existing MCP servers. The `--agents` JSON path
    //      is intentionally NOT passed: the .md registration in the
    //      canonical agents dir is the authoritative surface.
    //   5. Plumb `cleanup()` into launchChild's onShutdown so tempfiles
    //      are unlinked on signal exit.
    //
    // The per-launch CLAUDE_CONFIG_DIR mirror is ALWAYS cleaned up on
    // shutdown (regardless of codex-mcp), since `ensureClaudeConfigMirror`
    // above always provisioned it. We chain the peer-MCP cleanup
    // (if any) ahead of the mirror removal so files inside the mirror
    // get unlinked first via known paths; the recursive `fs.rm` is
    // belt-and-braces for everything else.
    const baseShutdown = async (): Promise<void> => {
      await stopKeepAwake()
      const { disposeBluebirdClients } = await import("./lib/bluebird-client")
      await disposeBluebirdClients()
      const { disposeAdoClients } = await import("./lib/ado-tools")
      await disposeAdoClients()
      const { disposeWorkiqClients } = await import("./lib/workiq-tools")
      await disposeWorkiqClients()
      await removeOwnClaudeConfigMirror()
      await removeAicLedgerFile()
    }
    let onShutdown: () => Promise<void> = baseShutdown
    // Captured inside the codex-mcp block (when built) so the always-on
    // operating-defaults injection below can ride the peer-awareness snippet
    // along in the SAME --append-system-prompt arg. Undefined when codex-mcp is
    // off (then only the operating-defaults directive is injected).
    let peerAwarenessSnippet: string | undefined
    let peerAwarenessSummary: string | undefined
    let operatingGroupKeys: Partial<Record<McpGroup, string>> = {}
    const isCheapLaunch =
      launchProfileId === "cheap"
      || launchProfileId === "cheap1m"
      || isCheapestFamily(launchProfileId)
      || isBalancedFamily(launchProfileId)
    let fastWiringComplete = launchProfileId !== "fast" && !isCheapLaunch
    const astraAvailable = (launchProfileId === "fast" || launchProfileId === "cheap1m")
      && Boolean(fastAstraModel())
    // A local launch keeps the direct browser tools — they drive a local
    // extension — but not `worker-browse`, which is a Pi worker running on a
    // Copilot model. `--browse` therefore means the `browser` group alone
    // here, and every downstream predicate reads this one flag.
    const browseAgentAvailable = browseAgentEnabled() && !isLocalFamily(launchProfileId)
    const directBrowserAvailable = browserToolsEnabled()
    const artifactAvailable = artifactToolsEnabled()
    const resolvedMaxReviewerModel = launchProfileId === "max"
      ? resolveMaxReviewerModel()
      : undefined
    const resolvedMaxReviewerEffort = launchProfileId === "max"
      ? MAX_PROFILE_NATIVE_EFFORTS.reviewer
      : undefined
    // Three of them are dropped rather than downgraded when their chain misses,
    // and a prompt naming a dropped agent sends the lead at something absent
    // from the Task `subagent_type` enum.
    // Restricted profiles use exact, catalog-validated role resolvers rather
    // than the standard fallback chains. The launch prerequisite checks above
    // guarantee every mandatory Fast and Max role resolves.
    const nativeAgentModels: Partial<Record<NativeAgentName, string | undefined>> =
      launchProfileId === "fast"
        ? {
            Explore: fastScoutModel(),
            Plan: fastPlanModel(),
            "General-Purpose": fastGeneralPurposeModel(),
            reviewer: fastReviewerModel(),
          }
        : launchProfileId === "cheap" || launchProfileId === "cheap1m"
          ? {
              Explore: CHEAP_PROFILE_NATIVE_MODELS.Explore,
              Plan: CHEAP_PROFILE_NATIVE_MODELS.Plan,
              "General-Purpose": CHEAP_PROFILE_NATIVE_MODELS["General-Purpose"],
              reviewer: cheapReviewerModel(),
            }
        : isCheapestFamily(launchProfileId)
          ? {
              Explore: cheapestContractFor(launchProfileId).nativeModels.Explore,
              "General-Purpose":
                cheapestContractFor(launchProfileId).nativeModels["General-Purpose"],
              reviewer: cheapestReviewerModel(launchProfileId),
            }
        : isBalancedFamily(launchProfileId)
          ? {
              Explore: balancedContractFor(launchProfileId).nativeModels.Explore,
              "General-Purpose":
                balancedContractFor(launchProfileId).nativeModels["General-Purpose"],
              reviewer: balancedReviewerModel(launchProfileId),
            }
        : isLocalFamily(launchProfileId)
          ? {
              // The local endpoint's OWN tier ids, read from the contract rather
              // than resolved against the Copilot catalog: `opus`/`sonnet`/`haiku`
              // are not catalog ids and every resolver here would either miss or
              // alias-rewrite them.
              Explore: localContractFor(launchProfileId).nativeModels.Explore,
              "General-Purpose":
                localContractFor(launchProfileId).nativeModels["General-Purpose"],
              reviewer: localContractFor(launchProfileId).nativeModels.reviewer,
            }
        : launchProfileId === "max"
          ? {
              Explore: MAX_PROFILE_MODELS.luna,
              Plan: MAX_PROFILE_MODELS.sol,
              "general-purpose": MAX_PROFILE_MODELS.luna,
              implementer: MAX_PROFILE_MODELS.gemini,
              reviewer: resolvedMaxReviewerModel ?? MAX_PROFILE_MODELS.sonnet,
              brainstorm: MAX_PROFILE_MODELS.opus,
            }
        : {
            implementer: nativeSubagentModel(),
            "implementer-fast": implementerFastModel(),
            reviewer: reviewerModel(),
            "reviewer-fast": reviewerFastModel(),
            brainstorm: brainstormModel(),
            scout: scoutModel(),
            scribe: scribeModel(),
            "general-purpose-fast": generalPurposeFastModel(),
          }
    const nativeAvailability: NativeAgentAvailability = {
      scoutAvailable:
        (launchProfileId === "fast"
          || launchProfileId === "cheap"
          || launchProfileId === "cheap1m"
          || isCheapestFamily(launchProfileId)
          || isBalancedFamily(launchProfileId)
          || isLocalFamily(launchProfileId)
          ? nativeAgentModels.Explore
          : nativeAgentModels.scout)
        != null,
      implementerFastAvailable: nativeAgentModels["implementer-fast"] != null,
      reviewerFastAvailable: nativeAgentModels["reviewer-fast"] != null,
      generalPurposeFastAvailable: nativeAgentModels["general-purpose-fast"] != null,
      // Read from the FINAL `chosenSlug`, after the fallback walk above may have
      // reassigned it, so the prose describes the lead this session actually
      // got rather than the one it asked for.
      budgetLead: isBudgetClaudeLead(chosenSlug),
      // Hard roster RESTRICTION (not a catalog-availability signal) — see
      // `NativeAgentAvailability.profile`'s doc. The fast branch of
      // `buildOperatingDefaultsDirective` / `buildPeerAwarenessSnippet` /
      // `buildPeerAwarenessSummary` ignores every other flag above and
      // renders a short, self-contained fast-profile surface instead.
      profile: launchProfileId,
    }
    // Resolve before any settings/runtime file can persist a self-command. The
    // launcher publication must finish before those writes, never race them.
    const selfInvocation = await resolveSelfInvocation()
    // Surface a fallback to the HUMAN. `enableFileLogging()` has already run by
    // here, so a consola.warn would land in the error log where nobody looks —
    // same reasoning (and same shape) as the colbert degraded warning above.
    {
      const warning = hookLauncherDegradedWarning(selfInvocation)
      if (warning) process.stderr.write(`${warning}\n`)
    }
    if (codexMcpEnabled) {
      try {
        const requestedCli =
          ((args as Record<string, unknown>)["codex-cli"] as boolean | undefined) ?? false
        const isFastProfile = launchProfileId === "fast"
        const isMaxProfile = launchProfileId === "max"
        const isCheapProfile =
          launchProfileId === "cheap"
          || launchProfileId === "cheap1m"
          || isCheapestFamily(launchProfileId)
          || isBalancedFamily(launchProfileId)
        // A local launch is pinned (fixed HTTP surface, fixed roster, fixed
        // prose) but NOT cheap-shaped everywhere: it has no Copilot oracle or
        // advisor to resolve, and its role models come from its own contract.
        // Keeping it a separate flag lets each branch below opt in explicitly
        // instead of inheriting a catalog assumption.
        const isLocalProfile = isLocalFamily(launchProfileId)
        // Fast and the cheap family share the exact fixed HTTP surface; max has its own.
        const isPinnedProfile = isFastProfile || isMaxProfile || isCheapProfile || isLocalProfile
        if ((isFastProfile || isCheapProfile || isLocalProfile) && requestedCli) {
          process.stderr.write(
            "Fast/cheap profile uses its fixed HTTP MCP surface; ignoring --codex-cli.\n",
          )
        }
        const backend = isPinnedProfile
          ? "http"
          : resolveCodexCliBackend({
              requested: requestedCli,
              codexInfo: requestedCli ? getCodexVersion() : null,
            })
        const geminiModelsAvailable = isMaxProfile
          ? maxGeminiModel() !== undefined
          : geminiAvailable()
        if (!geminiModelsAvailable) {
          consola.info(
            isMaxProfile
              ? "Neither Grok 4.6/high nor Gemini 3.8 Flash 1M/high is usable; max third-lab personas and stand_in will not be registered."
              : "gemini-3.1-pro-preview not found in your Copilot model catalog; gemini-critic persona will not be registered.",
          )
        }

        // Which scoped MCP servers to register. `peers` + `search` are
        // always on; `workers` / `decide` / `browser` only when their gate
        // passes at launch (avoids registering a server whose tools would
        // all be filtered out of tools/list). Resolve each group's
        // `.claude.json` config key ONCE (bare, or `gh-router-<group>` on
        // collision) and thread it into every channel — the mcpServers
        // entries, the persona .md routing strings, and the awareness
        // snippet — so a user-side `browser`/`search` MCP never silently
        // hijacks or drops one of ours.
        //
        // `fastDescriptor.allowedGroups` (defined only for the fast profile)
        // is a HARD deny applied to the base/catalog-gated groups only —
        // `workers`/`orchestrate` are dropped for fast regardless of
        // `workerToolsEnabled()`'s own verdict, per "no environment flag or
        // catalog gate may re-enable workers or orchestrate in a fast
        // session". The independently opted-in groups (`decide`/`browser`/
        // `fleet`/`first-mate`) are appended AFTER the filter and stay under
        // their own predicates regardless of profile, per plan section 6.
        const fastDescriptor = profileDescriptor(launchProfileId)
        const baseGroups: Array<McpGroup> = isPinnedProfile
          ? ["peers", "search"]
          : ["peers", "search", "orchestrate"]
        if (workerToolsEnabled() && !isPinnedProfile) baseGroups.push("workers")
        if (isPinnedProfile && browseAgentAvailable) baseGroups.push("workers")
        const enabledGroups: Array<McpGroup> = fastDescriptor.allowedGroups
          ? baseGroups.filter((g) => fastDescriptor.allowedGroups!.has(g))
          : baseGroups
        // A profile can register an EMPTY persona allow-list, which keeps the
        // peers group only for the artifact tools that live in it. Without the
        // artifact gate the server would connect and answer `tools/list` with
        // nothing, so it is dropped rather than published empty — the same rule
        // `resolvePiSurfaces` applies on the Pi side.
        if (
          fastDescriptor.personaAllowlist
          && fastDescriptor.personaAllowlist.size === 0
          && !artifactAvailable
        ) {
          const peersIndex = enabledGroups.indexOf("peers")
          if (peersIndex >= 0) enabledGroups.splice(peersIndex, 1)
        }
        if (!isPinnedProfile && standInToolEnabled()) enabledGroups.push("decide")
        if (
          isMaxProfile
          && maxOpusModel() !== undefined
          && standInToolEnabled({ maxProfile: true })
        ) {
          enabledGroups.push("decide")
        }
        if (directBrowserAvailable && (!fastDescriptor.allowedGroups || fastDescriptor.allowedGroups.has("browser"))) {
          enabledGroups.push("browser")
        }
        // Azure read-only lookups. These are data lookups like `search`, not
        // agent spawners, so every profile that allows `search` allows them
        // too; the descriptor gate is still consulted rather than assumed, so
        // a future profile can drop them without touching this line. `ado` is
        // already false here when its launch probe failed, which is how a
        // listed-but-uncallable group is avoided.
        const allowsGroup = (group: McpGroup): boolean =>
          !fastDescriptor.allowedGroups || fastDescriptor.allowedGroups.has(group)
        if (adoToolsEnabled() && allowsGroup("ado")) enabledGroups.push("ado")
        if (kustoToolsEnabled() && allowsGroup("kusto")) enabledGroups.push("kusto")
        // One switch, write tools included, matching `ado` and `kusto`.
        if (cloudAgentToolsEnabled() && allowsGroup("cloudagent")) enabledGroups.push("cloudagent")
        // Read-only by default; `--workiq-write` is already folded into the
        // launch-time snapshot the gate reports on.
        if (workiqToolsEnabled() && allowsGroup("workiq")) enabledGroups.push("workiq")
        if (!isPinnedProfile && fleetToolsEnabled()) enabledGroups.push("fleet")
        if (!isPinnedProfile && agentToolsEnabled()) enabledGroups.push("first-mate")
        if (isMaxProfile && fleetToolsEnabled()) enabledGroups.push("fleet")
        if (isMaxProfile && agentToolsEnabled()) enabledGroups.push("first-mate")
        const { keys: groupKeys, skipped: skippedGroups } =
          await resolveGroupKeysFromMirror(enabledGroups)
        operatingGroupKeys = groupKeys

        // Fast profile: hard-restrict the emitted native roster + persona
        // set + coordinator, and pin the three fast natives' reasoning
        // effort (see `mcp-capabilities.ts`'s `FAST_*_EFFORT` constants).
        // `fastDescriptor.personaAllowlist` is toolNameHttp-keyed (the MCP
        // wire currency); `agentNamesForToolAllowlist` translates it to the
        // agentName-keyed allowlist `writePeerMcpRuntimeFiles` consumes.
        // Worker dispatcher subagents are ALSO hard-denied for fast — force
        // `workerToolsAvailable: false` regardless of `workerToolsEnabled()`
        // so no worker-* .md (and no injected worker/orchestration skill or
        // guard, both gated on this same flag below) survives the profile
        // restriction even if the catalog gate would otherwise pass.
        // A local launch has no Copilot catalog entries to drift-check: its
        // lead and every native role are the local endpoint's own tier ids.
        // The single Copilot dependency, `local2`'s Advisor, is re-validated
        // here so the check still happens at the write site that the other
        // pinned profiles use, and a miss fails the launch instead of
        // silently dropping the Advisor.
        if (isLocalProfile) {
          const localCheck = validateLocalProfilePrerequisites(
            state.models,
            launchProfileId,
          )
          if (!localCheck.ok) {
            throw new Error(
              formatLocalPrerequisiteFailure(localCheck.missing, launchProfileId),
            )
          }
        }
        // A local consult transport (`cheaplocal`) moves the Advisor and
        // Oracle off Copilot, so neither has a catalog entry to resolve and
        // neither can drift. The reviewer check below still applies: it is a
        // Copilot native either way. Local-family launches never reach this
        // block (`!isLocalProfile`), so the cheapest family is the only one
        // that can be here with a local transport.
        const consultIsLocal =
          isCheapestFamily(launchProfileId)
          && cheapestContractFor(launchProfileId).consultTransport === "local"
        if (
          isPinnedProfile
          && !isLocalProfile
          && ((!consultIsLocal
            && ((isCheapestFamily(launchProfileId)
              ? cheapestOracleModel(launchProfileId)
              : isBalancedFamily(launchProfileId)
                ? balancedOracleModel(launchProfileId)
                : isCheapProfile
                  ? cheapOracleModel()
                  : fastOracleModel()) == null
              || (isBalancedFamily(launchProfileId)
                ? false
                : (isCheapestFamily(launchProfileId)
                  ? cheapestAdvisorModel(launchProfileId)
                  : isCheapProfile
                    ? cheapAdvisorModel()
                    : fastAdvisorModel()) == null)))
            || nativeAgentModels.reviewer == null)
        ) {
          if (isCheapestFamily(launchProfileId)) {
            const contract = cheapestContractFor(launchProfileId)
            throw new Error(
              consultIsLocal
                ? `${launchProfileId} profile prerequisite drift: exact reviewer (${displayModelName(contract.nativeModels.reviewer)}) model no longer resolves`
                : `${launchProfileId} profile prerequisite drift: exact reviewer (${displayModelName(contract.nativeModels.reviewer)}), oracle (${displayModelName(contract.oracleModel)}), or advisor (${displayModelName(contract.advisorModel)}) model no longer resolves`,
            )
          }
          if (isBalancedFamily(launchProfileId)) {
            const contract = balancedContractFor(launchProfileId)
            throw new Error(
              `${launchProfileId} profile prerequisite drift: exact reviewer (${displayModelName(contract.nativeModels.reviewer)}) or oracle (${displayModelName(contract.oracleModel)}) model no longer resolves`,
            )
          }
          if (isCheapProfile) {
            // The cheap roster is fixed by `CHEAP_PROFILE_MODELS`, and all
            // three roles below are drift triggers (oracle + advisor are
            // resolved separately; the reviewer comes from the native agent
            // models). Derive the names so the message can never disagree
            // with the contract it is reporting on.
            throw new Error(
              `cheap profile prerequisite drift: exact reviewer (${displayModelName(CHEAP_PROFILE_MODELS.reviewer)}), advisor (${displayModelName(CHEAP_PROFILE_MODELS.advisor)}), or oracle (${displayModelName(CHEAP_PROFILE_MODELS.oracle)}) model no longer resolves`,
            )
          }
          throw new Error("fast profile prerequisite drift: exact Oracle, Advisor, or reviewer model no longer resolves")
        }
        const leadPeersNonce = (isFastProfile || launchProfileId === "cheap1m") && astraAvailable
          ? randomBytes(32).toString("hex")
          : undefined
        const runtime = await writePeerMcpRuntimeFiles(serverUrl, {
          codexCli: backend === "cli",
          selfInvocation,
          geminiAvailable: geminiModelsAvailable,
          geminiModel: isMaxProfile
            ? maxGeminiModel()
            : resolveGeminiReviewModel(),
          groupKeys,
          parentGroupNonceOverrides: leadPeersNonce ? { peers: leadPeersNonce } : undefined,
          workerToolsAvailable: !isPinnedProfile && workerToolsEnabled(),
          browseAvailable: browseAgentAvailable,
          nativeSubagentModel: nativeAgentModels.implementer,
          reviewerModel: nativeAgentModels.reviewer,
          reviewerFastModel: nativeAgentModels["reviewer-fast"],
          brainstormModel: nativeAgentModels.brainstorm,
          scoutModel:
            (isFastProfile || isCheapProfile || isLocalProfile)
              ? nativeAgentModels.Explore
              : nativeAgentModels.scout,
          scribeModel: nativeAgentModels.scribe,
          implementerFastModel: nativeAgentModels["implementer-fast"],
          generalPurposeFastModel: nativeAgentModels["general-purpose-fast"],
          nativeRoster: fastDescriptor.nativeRoster,
          personaAllowlist: isFastProfile || isCheapProfile || isLocalProfile
            ? undefined
            : fastDescriptor.personaAllowlist
              ? agentNamesForToolAllowlist(fastDescriptor.personaAllowlist)
              : undefined,
          includeCoordinator: fastDescriptor.hasCoordinator,
          semanticSearchAvailable: semanticSearchOptedIn() || state.bluebirdEnabled === true,
          bluebirdEnabled: state.bluebirdEnabled === true,
          ...(isFastProfile
            ? {
                fastProfile: true,
                fastExploreModel: nativeAgentModels.Explore,
                fastPlanModel: nativeAgentModels.Plan,
                fastGeneralPurposeModel: nativeAgentModels["General-Purpose"],
                fastReviewerModel: nativeAgentModels.reviewer,
              }
            : isCheapestFamily(launchProfileId)
              ? {
                  cheapestProfile: true,
                  // The reviewer's protege prose names a consultant, so it
                  // must know whether that consult left Copilot.
                  cheaplocalProfile: consultIsLocal,
                  advisorLocalConsult: consultIsLocalTransport(launchProfileId),
                  cheapestExploreModel: nativeAgentModels.Explore,
                  cheapestGeneralPurposeModel: nativeAgentModels["General-Purpose"],
                  cheapestReviewerModel: nativeAgentModels.reviewer,
                }
            : isBalancedFamily(launchProfileId)
              ? {
                  balancedProfile: true,
                  balancedExploreModel: nativeAgentModels.Explore,
                  balancedGeneralPurposeModel: nativeAgentModels["General-Purpose"],
                  balancedReviewerModel: nativeAgentModels.reviewer,
                }
            : isLocalProfile
              ? {
                  localProfile: true,
                  localExploreModel: nativeAgentModels.Explore,
                  localGeneralPurposeModel: nativeAgentModels["General-Purpose"],
                  localReviewerModel: nativeAgentModels.reviewer,
                  // Both local members carry the Advisor; the reviewer prose
                  // must know which transport serves it so it never claims a
                  // Copilot-served consultant on `local`.
                  advisorAvailable: true,
                  advisorLocalConsult: consultIsLocalTransport(launchProfileId),
                }
            : isCheapProfile
              ? {
                  cheapProfile: true,
                  cheapExploreModel: nativeAgentModels.Explore,
                  cheapPlanModel: nativeAgentModels.Plan,
                  cheapGeneralPurposeModel: nativeAgentModels["General-Purpose"],
                  cheapReviewerModel: nativeAgentModels.reviewer,
                }
            : isMaxProfile
              ? {
                  maxProfile: true,
                  workerToolsAvailable: false,
                  browseAvailable: browseAgentAvailable,
                  maxExploreModel: MAX_PROFILE_MODELS.luna,
                  maxPlanModel: MAX_PROFILE_MODELS.sol,
                  maxGeneralPurposeModel: MAX_PROFILE_MODELS.luna,
                  maxImplementerModel: MAX_PROFILE_MODELS.gemini,
                  maxReviewerModel: resolvedMaxReviewerModel ?? MAX_PROFILE_MODELS.sonnet,
                  maxReviewerEffort: resolvedMaxReviewerEffort,
                  maxBrainstormModel: MAX_PROFILE_MODELS.opus,
                  maxPeerModels: {
                    sol: MAX_PROFILE_MODELS.sol,
                    codex: maxCodexReviewerModel(),
                    sonnet: maxSonnetModel(),
                    luna: MAX_PROFILE_MODELS.luna,
                    opus: maxOpusModel(),
                    gemini: maxGeminiModel(),
                    grok: maxGrokModel(),
                  },
                }
              : {}),
        })
        if (isPinnedProfile) fastRuntimeCleanup = runtime.cleanup
        const maxPersonaNames = isMaxProfile
          ? runtime.personas.map((persona) => persona.toolNameHttp)
          : undefined
        // Keyed launch registry entry for this session: the `/mcp` nonce
        // (already minted by `writePeerMcpRuntimeFiles`) plus a SEPARATE
        // `/v1/messages` identity-preflight secret, scoped to this launch's
        // profile. Replaces the old `state.peerMcpNonce = runtime.nonce`
        // scalar assignment — a bare scalar couldn't express "which
        // profile authenticated this request", so a concurrent fast +
        // standard launch (or a reconnect) had no way to keep their
        // identities from crossing. See `src/lib/launch-registry.ts`.
        const launchSecret = randomBytes(32).toString("hex")
        const launchEntry = registerLaunch({
          profileId: launchProfileId,
          nonce: runtime.nonce,
          leadPeersNonce,
          secret: launchSecret,
          allowedGroups: fastDescriptor.allowedGroups,
          allowedPersonas: fastDescriptor.personaAllowlist,
          // Claude Code has no generated extension and no digest seam, so its
          // consult `context` is always exactly what the model wrote. Surfaces
          // that differ by front-end read this (see `consultBriefIsCurated`).
          surface: "claude",
        })
        if (isPinnedProfile) fastLaunchId = launchEntry.launchId

        // A local launch exists so that its traffic reaches the operator's own
        // endpoint and nothing else. Teammates spawned by the agent-teams
        // primitive inherit CLAUDE_CONFIG_DIR but not ANTHROPIC_CUSTOM_HEADERS,
        // so without this they arrive unbound, resolve their bare tier ids
        // against the Copilot catalog, and are billed there. Mirroring the
        // secret into the per-launch credential gives them the one channel they
        // do carry; `runMessagesIdentityPreflight` turns it back into the same
        // launch binding. Best-effort: the lead session works either way.
        if (isLocalFamily(launchProfileId)) {
          try {
            await writeLaunchBoundSyntheticCredential(launchBoundAccessToken(launchSecret))
          } catch (err) {
            consola.warn(
              `Could not bind this local launch's synthetic credential (${
                err instanceof Error ? err.message : String(err)
              }). Agent-team teammates would send unbound traffic for this session.`,
            )
          }
        }

        // Delivered via `ANTHROPIC_CUSTOM_HEADERS` (an Anthropic SDK env var
        // Claude Code already forwards on every `/v1/messages` request) so
        // the identity preflight in `routes/messages/handler.ts` can bind
        // this launch's profile to its main-loop traffic, not just `/mcp`.
        // Merge rather than overwrite: `getClaudeCodeEnvVars` doesn't set
        // this key today, but a future caller-supplied value must not lose
        // our security header, and ours must not clobber theirs either.
        envVars.ANTHROPIC_CUSTOM_HEADERS = envVars.ANTHROPIC_CUSTOM_HEADERS
          ? `${envVars.ANTHROPIC_CUSTOM_HEADERS}\n${LAUNCH_SECRET_HEADER}: ${launchSecret}`
          : `${LAUNCH_SECRET_HEADER}: ${launchSecret}`
        // Reach-back channel for the advisory-review hooks (hook V2): the
        // detached Stop reviewer and the UserPromptSubmit hook run as separate
        // processes with no in-proc state, so they call the proxy over loopback
        // HTTP using this URL + the per-launch nonce (the same nonce the /mcp
        // handler validates). Set on the spawned child's env so the hooks — and
        // the detached reviewer they spawn — inherit it.
        envVars.GH_ROUTER_HOOK_MCP_URL = serverUrl
        envVars.GH_ROUTER_HOOK_NONCE = runtime.nonce
        onShutdown = isPinnedProfile
          ? async (): Promise<void> => {
              try {
                unregisterLaunch(launchEntry.launchId)
              } finally {
                try {
                  await runtime.cleanup()
                } finally {
                  resetFastRuntimeOwnership()
                  await baseShutdown()
                }
              }
            }
          : async (): Promise<void> => {
              unregisterLaunch(launchEntry.launchId)
              await runtime.cleanup()
              await baseShutdown()
            }

        // Standard-profile subagent MCP visibility: inject `gh-router-peers` (and the
        // `codex-cli` stdio entry when enabled) into the mirrored
        // `<CLAUDE_CONFIG_DIR>/.claude.json` so subagents — Agent-tool
        // subagents, forks, agent-teams subprocesses — discover the peer
        // MCP from persistent (user-scope) config rather than the parent's
        // ephemeral --mcp-config CLI flag. Same nonce as runtime files
        // (the proxy validates Authorization against the launch nonce
        // regardless of which channel the request came through).
        //
        // On collision with a user-side entry of the same name, this
        // returns ok:false; we then keep --mcp-config as the fallback so
        // at least the parent session retains the peer tools (subagents
        // remain blind in that case, by design — explicit branch, not
        // silent precedence).
        // Fast is deliberately different: the parent receives its enabled
        // groups through --mcp-config, while each native gets only its inline
        // role-scoped servers (`Plan` alone receives peers/Oracle; read/search
        // roles receive search; worker-browse receives workers). Do NOT persist
        // proxy MCPs into the shared mirror for this profile: execution roles
        // with inherited tools would otherwise receive Oracle or Artifact tools.
        let subagentVisibility: string
        let injected: Awaited<ReturnType<typeof injectPeerMcpIntoMirror>> | undefined
        if (isFastProfile || isCheapProfile || isLocalProfile) {
          extraArgs.push("--mcp-config", runtime.mcpConfigPath)
          if ((args as Record<string, unknown>)["codex-mcp-only"] === true) {
            extraArgs.push("--strict-mcp-config")
          }
          subagentVisibility =
            "role-scoped (lead via --mcp-config; subagents via inline mcpServers)"
        } else {
          injected = await injectPeerMcpIntoMirror(serverUrl, {
            codexCli: backend === "cli",
            selfInvocation,
            geminiAvailable: geminiModelsAvailable,
            groupKeys,
            nonce: runtime.nonce,
          })

          // Channel selection: prefer the mirror (subagent-visible) when
          // injection succeeded. Only fall back to --mcp-config when
          // injection refused due to a user-side collision. Pushing BOTH
          // would register the same server name twice (mirror + CLI flag),
          // which is ambiguous across Claude Code versions.
          if (!injected.ok) {
            extraArgs.push("--mcp-config", runtime.mcpConfigPath)
            if ((args as Record<string, unknown>)["codex-mcp-only"] === true) {
              extraArgs.push("--strict-mcp-config")
            }
          } else if ((args as Record<string, unknown>)["codex-mcp-only"] === true) {
            // User asked for strict-MCP-only but the mirror inject path
            // can't enforce that (other user-scope MCPs already in the
            // mirror's snapshot are visible). Warn so the flag's mismatch
            // with the new behavior is obvious.
            consola.warn(
              "--codex-mcp-only has no effect when peer MCP is wired via the "
                + "mirrored .claude.json (the user's existing user-scope MCPs in "
                + "the snapshot are still visible). Pass --no-codex-mcp to skip "
                + "peer-MCP wiring entirely.",
            )
          }
          subagentVisibility = injected.ok
            ? `subagent-visible (mirrored mcpServers: [${injected.serversAdded.join(", ")}])`
            : `subagent-INVISIBLE (collision on user-side mcpServers: [${injected.conflictingServers.join(", ")}]; parent-only via --mcp-config)`
        }

        if (isFastProfile || isCheapProfile || isLocalProfile) {
          let fastGuardInstalled = false
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const guardCommand = buildFastDispatchGuardHookCommand(selfInvocation, {
              allowBrowse: browseAgentAvailable,
              allowedTargets: [
                ...(fastDescriptor.nativeRoster ?? []),
                ...(browseAgentAvailable ? ["worker-browse"] : []),
              ],
              // Balanced additionally permits reviewer → Explore for targeted
              // discovery; every other pinned profile keeps the fast graph.
              // The flag adds no privilege: this command is persisted into the
              // per-launch isolated mirror, and anyone able to rewrite it can
              // already remove the hook entirely.
              graph: isBalancedFamily(launchProfileId) ? "balanced" : undefined,
            })
            await injectStopHookIntoSettingsFile(
              settingsPath,
              guardCommand,
              "PreToolUse",
              10,
              FAST_DISPATCH_TOOL_MATCHER,
            )
            fastGuardInstalled = true
          } catch (err) {
            consola.error(`Could not register the fast/cheap native dispatch ACL hook: ${String(err)}`)
          }
          assertFastDispatchGuardInstalled(true, fastGuardInstalled)
          fastWiringComplete = true
        } else if (isMaxProfile) {
          let maxGuardInstalled = false
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const guardCommand = buildMaxDispatchGuardHookCommand(selfInvocation, {
              reviewerModel: resolvedMaxReviewerModel,
              reviewerEffort: resolvedMaxReviewerEffort,
            })
            await injectStopHookIntoSettingsFile(
              settingsPath,
              guardCommand,
              "PreToolUse",
              10,
              MAX_DISPATCH_TOOL_MATCHER,
            )
            maxGuardInstalled = true
          } catch (err) {
            consola.error(`Could not register the max native dispatch ACL hook: ${String(err)}`)
          }
          assertMaxDispatchGuardInstalled(true, maxGuardInstalled)
          fastWiringComplete = true
        }

        const personaNames = runtime.personas.map((p) => p.agentName).join(", ")
        const skippedNote =
          skippedGroups.length > 0
            ? ` WARNING: groups [${skippedGroups.join(", ")}] skipped — both the bare and \`gh-router-<group>\` keys collide with your own mcpServers; those tools are unavailable this session (rename the user-side server to re-enable).`
            : ""
        process.stderr.write(
          `Peer MCP wired (backend=${backend}, personas=[${personaNames}], `
            + `subagent .md files=${runtime.agentMdPaths.length}, ${subagentVisibility}).${skippedNote}\n`,
        )

        // ── Floor-raising agent surface (docs/floor-raising-agent-surface.md) ──
        // NOTE (intentional coupling, gemini integration review): this block is
        // nested in `if (codexMcpEnabled)` — the github-router "enhancement
        // layer" master switch — alongside the MCP server injection above. The
        // skills REQUIRE that injection (they call mcp__workers__* /
        // mcp__orchestrate__* / mcp__search__* tools), so coupling them here is
        // correct. The Stop-gate is MCP-independent and could live outside;
        // keeping it here means `--no-codex-mcp` opts out of the whole layer
        // (consistent: that flag also hides --trust-gate, so the gate was never
        // enabled in such a session anyway). Decoupling the Stop-gate + moving
        // the per-prompt reset out is a clean follow-up.
        // When the worker/orchestrate backend is available, materialize the
        // injected skills into the mirror and register the front-end
        // UserPromptSubmit hook (per-prompt Stop-gate budget reset + advisory
        // goal steer). gh-first-mate is additionally gated on the first-mate MCP
        // server so the slash command does not advertise an unavailable tool.
        // The hooks scope themselves to the top-level session via the payload's
        // agent_type, so subagents/teammates are untouched.
        const sessionCwd = process.cwd()
        // Worker/orchestration skills and their prompt-submit steering belong
        // only to the standard profile. Pinned profiles (fast, max, cheap
        // family, balanced) intentionally omit THOSE slash commands even when
        // the worker catalog gate is otherwise open; they get the SWE
        // pipeline slash commands (/gh-gather-context, /gh-plan,
        // /gh-implement, /gh-swe-pipeline) via injectedSkillsForLaunch ONLY
        // when `--swe` was supplied, regardless of workerSkillsActive.
        const workerSkillsActive = workerToolsEnabled() && launchProfileId === "standard"
        // Export the resolved search capability for child processes (the
        // spawned session and its UserPromptSubmit hook). The `--search` CLI
        // flag lives only in-process as `state.searchEnabled`; without this
        // export the short-lived `internal-prompt-submit` hook could not tell
        // whether semantic search is present and would name it unconditionally.
        process.env.GH_ROUTER_SEARCH_ENABLED = state.searchEnabled === true ? "1" : "0"
        process.env.GH_ROUTER_BLUEBIRD_ENABLED = state.bluebirdEnabled === true ? "1" : "0"
        // Export the launch profile so the short-lived `internal-prompt-submit`
        // hook can gate cheapest-only behavior (the Sol → Luna rewrite branch).
        process.env.GH_ROUTER_PROFILE = launchProfileId
        const skillsToWrite = injectedSkillsForLaunch({
          profileId: launchProfileId,
          workerSkillsActive,
          firstMateEnabled: agentToolsEnabled(),
          sweEnabled,
          searchEnabled: state.searchEnabled === true,
          bluebirdEnabled: state.bluebirdEnabled === true,
        })
        let skillsWritten = 0
        for (const s of skillsToWrite) {
          const r = await writeInjectedSkill(s.name, s.md).catch(() => ({ written: false }))
          if (r.written) skillsWritten++
        }
        // The UserPromptSubmit hook serves standard (budget reset + V2 steer)
        // and cheapest (same, plus the cheapest-only Sol → Luna rewrite branch
        // gated inside decidePromptSubmitV2). Other pinned profiles omit it.
        const promptSubmitHookActive = workerSkillsActive || isCheapestFamily(launchProfileId)
        if (promptSubmitHookActive) {
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const cmd = buildPromptSubmitHookCommand(selfInvocation)
            // Raise the host hook timeout to 90s (default 30s): the V2 path may
            // make one gpt-6-luna scope call + grounding code search (≈22s), and
            // cheapest may instead run the Sol rewrite (≤30s). The two are
            // mutually exclusive — a rewrite success OR timeout is terminal, a
            // clean miss falls to the Luna path — so the host ceiling is the
            // max of the two, with generous headroom. All bounded and fail-open,
            // so 90s is not a tax the user routinely pays.
            await injectStopHookIntoSettingsFile(settingsPath, cmd, "UserPromptSubmit", 90)
          } catch (err) {
            consola.warn(`Could not register the UserPromptSubmit hook: ${String(err)}`)
          }
        }
        // Auto-approve github-router's own injected MCP servers so their tools
        // run WITHOUT a permission prompt in every mode — including plan mode,
        // where the research tools (search / peers / workers-explore / stand_in /
        // orchestrate) are exactly what the model reaches for. MCP tools aren't
        // subject to plan mode's file-edit/shell-write restriction, so a bare
        // `mcp__<server>` allow rule (on the RESOLVED keys) auto-runs them there
        // too. deny/ask and the user's own allow entries are preserved.
        // Auto-approve github-router's own injected MCP servers PLUS the native
        // read-only research tools (WebSearch/WebFetch) so they run WITHOUT a
        // permission prompt in every mode — including plan mode, where that
        // research surface is exactly what the model reaches for. MCP tools and
        // read-only natives aren't subject to plan mode's file-edit/shell-write
        // restriction, so an allow rule auto-runs them there too. deny/ask and
        // the user's own allow entries are preserved.
        //
        // HOISTED OUT of the `workerSkillsActive` block (plan section 6): this
        // must run for EVERY profile, including fast, so the groups that ARE
        // still registered there (peers/search) stay auto-approved even though
        // the worker-only skills/hook/guard above and below are skipped.
        try {
          const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
          // Authoritative list of the servers we actually injected — on the
          // mirror path that's `injected.serversAdded` (includes the `codex-cli`
          // stdio server, not just the HTTP groups); on the collision fallback,
          // reconstruct it from the resolved group keys + codex-cli.
          const injectedServerKeys = injected?.ok
            ? injected.serversAdded
            : [
                ...Object.values(groupKeys).filter((k): k is string => Boolean(k)),
                ...(backend === "cli" ? ["codex-cli"] : []),
              ]
          const res = await injectAllowRules(settingsPath, planModeAllowRules(injectedServerKeys))
          if (res.added.length) {
            consola.debug(`Auto-approved for plan mode: ${res.added.join(", ")}`)
          }
        } catch (err) {
          consola.warn(`Could not auto-approve injected tools: ${String(err)}`)
        }
        const workerGuardActive = workerSkillsActive || (isPinnedProfile && browseAgentAvailable)
        if (workerGuardActive) {
          // Workers non-blocking guard: a PreToolUse hook scoped (matcher) to the
          // active worker tools that DENIES a raw `mcp__<workersKey>__<mode>` call
          // from the main agent (redirecting it to the `worker-<mode>` background
          // dispatcher) and ALLOWS it only from that dispatcher subagent. The
          // resolved workersKey + active modes are baked into the command
          // (dedup-distinct) and the matcher. Local + instant, so a short 10s
          // timeout is ample.
          //
          // GATED ON `injected.ok`: the guard only makes sense when subagents can
          // SEE the workers MCP (mirror injection succeeded). On the collision
          // fallback (parent-only --mcp-config, subagents blind), a `worker-*`
          // dispatcher could not reach the worker tool — registering the guard
          // then would deny the main agent AND leave it no working dispatcher, a
          // fully-broken state. So when injection failed we skip the guard and
          // leave raw (blocking) workers usable on the main thread.
          //
          // HYBRID opt-out (`GH_ROUTER_DISABLE_WORKER_GUARD=1`): keeps the
          // non-blocking guarantee ON by default, but lets an operator restore the
          // raw `mcp__workers__*` escape hatch on demand (e.g. for guaranteed
          // structured-arg fidelity, or when a blocking call is acceptable) — so
          // the worker-* agents COMPLEMENT rather than hard-replace the raw tools.
          const dispatcherCanReachWorkers =
            isFastProfile || isCheapProfile || isLocalProfile || injected?.ok === true
          if (!dispatcherCanReachWorkers) {
            consola.warn(
              "Workers non-blocking guard NOT registered: subagent MCP injection "
                + "fell back to parent-only (--mcp-config), so worker-* dispatchers "
                + "cannot reach the workers server. Raw (blocking) worker tools remain "
                + "usable on the main thread this session.",
            )
          } else if (process.env.GH_ROUTER_DISABLE_WORKER_GUARD === "1") {
            consola.info(
              "Workers non-blocking guard disabled via GH_ROUTER_DISABLE_WORKER_GUARD=1 "
                + "— raw mcp__workers__* is callable on the main thread (blocking); the "
                + "worker-* background agents remain the steered, non-blocking default.",
            )
          } else {
            try {
              const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
              const workersKey = workersKeyOf(groupKeys)
              const modes = isPinnedProfile
                ? (["browse"] as const)
                : activeDispatchModes({ browse: browseAgentAvailable })
              const cmd = buildWorkerGuardHookCommand(
                selfInvocation,
                workersKey,
                modes,
              )
              const matcher = guardToolMatcher(workersKey, modes)
              await injectStopHookIntoSettingsFile(settingsPath, cmd, "PreToolUse", 10, matcher)
            } catch (err) {
              consola.warn(`Could not register the workers PreToolUse guard hook: ${String(err)}`)
            }
          }
        }
        if (skillsWritten > 0) {
          const skillNames = skillsToWrite.map((s) => `/${s.name}`).join(", ")
          process.stderr.write(
            `Injected skills (${skillsWritten}/${skillsToWrite.length}): ${skillNames}.\n`,
          )
        }

        // In operator/`--agents` mode, keep local worker/orchestrate MCP tools
        // subagent-only for the MAIN operator. File-authoring tools and Bash stay
        // available; steering to cloud-agent delegation lives in the banner and
        // /gh-first-mate skill. Fail-closed only for this reduced PreToolUse guard.
        if (agentToolsEnabled()) {
          let shapingInstalled = false
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const guardCmd = buildFirstMateGuardHookCommand(selfInvocation)
            await injectStopHookIntoSettingsFile(
              settingsPath,
              guardCmd,
              "PreToolUse",
              undefined,
              FIRST_MATE_GUARD_MATCHER,
            )
            shapingInstalled = true
          } catch (err) {
            consola.error(
              `Could not register the operator worker/orchestrate guard hook: ${String(err)}`,
            )
          }
          assertShapingInstalled(true, shapingInstalled)

          // Surface the scaffold allowlist AT STARTUP rather than only as a
          // refusal deep inside a tool call. `scaffold_repo` creates branches,
          // commits files and opens PRs, so it is deny-by-default — but a user
          // upgrading into that gate would otherwise discover it as an opaque
          // mid-mission failure naming an env var they have never seen. One
          // line at launch turns a surprise into a setting.
          if (!process.env.GH_ROUTER_FM_SCAFFOLD_REPOS?.trim()) {
            consola.info(
              "first-mate: scaffold_repo is disabled (it writes to real repositories). "
              + "Set GH_ROUTER_FM_SCAFFOLD_REPOS to a comma-separated list of owner/name "
              + "entries, or owner/* for a whole org, to enable it.",
            )
          }
        }

        // ai-or-die session binding. When launched inside an ai-or-die Terminal
        // tab, ai-or-die sets AIORDIE_CLAUDE_BIND to a per-tab sidecar path.
        // Register a SessionStart/SessionEnd hook that records the active claude
        // session id + transcript path to that sidecar on every startup / resume
        // / clear / compact, so ai-or-die can bind the tab's sticky-note
        // summariser to the exact transcript (surviving /resume, /clear and
        // exit→relaunch). The path is baked into the hook command (not env), and
        // AIORDIE_CLAUDE_BIND is stripped from the child's env (sanitizeParentEnv),
        // so a nested `github-router claude` can't hijack the parent tab; the hook
        // itself also skips subagent/teammate payloads (agent_id/agent_type).
        const aiordieSidecar = (process.env.AIORDIE_CLAUDE_BIND ?? "").trim()
        // The path is baked into the hook command string (double-quoted, like
        // buildStopHookCommand). It is app-controlled (ai-or-die's data dir + a
        // uuid), so it never contains a double-quote; refuse defensively if it
        // somehow does rather than emit a malformed command (ai-or-die then falls
        // back to its inference path).
        if (aiordieSidecar.length > 0 && !aiordieSidecar.includes('"')) {
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const command = buildSessionBindHookCommand(selfInvocation, aiordieSidecar)
            await injectStopHookIntoSettingsFile(settingsPath, command, "SessionStart")
            await injectStopHookIntoSettingsFile(settingsPath, command, "SessionEnd")
          } catch (err) {
            consola.warn(`Could not register the ai-or-die session-bind hook: ${String(err)}`)
          }
        }

        // Default-on plan review in the artifact panel: when inside an ai-or-die
        // tab, the artifact_* tools reach a real review panel, so materialize the
        // gh-artifact-review skill and steer the agent to open plans there by
        // default. Skill is written here (not in INJECTED_SKILLS) so it only
        // appears inside a tab; the CLAUDE.md directive reaches descendants.
        // Both best-effort.
        //
        // Gated on `artifactAvailable` (the full trio), NOT on
        // `AIORDIE_SESSION_ID` alone: the skill's whole loop calls
        // `mcp__<peers>__artifact_*`, which `artifactToolsEnabled()` hides when
        // BASE_URL or TOKEN is missing. Materializing it in that state would
        // teach the model a playbook whose every step fails.
        if (artifactAvailable) {
          const artifactReviewSkill = buildArtifactReviewSkill(groupKeys.peers)
          await writeInjectedSkill(artifactReviewSkill.name, artifactReviewSkill.md)
            .catch(() => ({ written: false }))
          try {
            await prependArtifactPanelDirectiveToMirroredClaudeMd(groupKeys.peers)
          } catch (err) {
            consola.warn(`Artifact-panel directive prepend failed: ${String(err)}`)
          }
          // Hands-off auto-open: write the artifact creds to a mode-600 mirror
          // file (AIORDIE_TOKEN is stripped from the child env, and argv leaks to
          // ps), then register a PostToolUse(ExitPlanMode) hook so the finalized
          // plan opens in the panel without the model calling artifact_open.
          try {
            await writeArtifactCredsToMirror(shouldUseInsecureTls(process.env.AIORDIE_BASE_URL ?? ""))
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const cmd = buildArtifactOpenHookCommand(selfInvocation)
            await injectStopHookIntoSettingsFile(settingsPath, cmd, "PostToolUse", undefined, "ExitPlanMode")
          } catch (err) {
            consola.warn(`Could not register the artifact auto-open hook: ${String(err)}`)
          }
        }

        // Advisory plan review: a SECOND PostToolUse(ExitPlanMode) hook, separate
        // from artifact auto-open. It is default-on when the hook MCP runtime is
        // wired, top-level-only at runtime, and never blocks ExitPlanMode; material
        // findings are written to the shared findings store for the next prompt.
        if (!isFastProfile && !isCheapProfile && !isLocalProfile && hookMcpRuntimeFromEnv(envVars) && planReviewEnabled()) {
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const command = buildPlanReviewHookCommand(selfInvocation)
            await injectStopHookIntoSettingsFile(settingsPath, command, "PostToolUse", undefined, "ExitPlanMode")
          } catch (err) {
            consola.warn(`Could not register the advisory plan-review hook: ${String(err)}`)
          }
        }

        // Structural-gate Stop hook — CONSENT-GATED per repo (default OFF; it
        // never runs an UNTRUSTED repo's scripts). `--trust-gate` records consent
        // for this repo; GH_ROUTER_ENABLE_STOP_GATE force-enables. The hook also
        // re-checks trust at runtime and scopes to the top-level session.
        if (!isFastProfile && !isCheapProfile && !isLocalProfile && !isMaxProfile && (args as Record<string, unknown>)["trust-gate"] === true) {
          try {
            const root = await trustRepo(sessionCwd)
            process.stderr.write(
              `Structural gate trusted for this repo (${root}); it will run on launch here from now on.\n`,
            )
          } catch (err) {
            consola.warn(`Could not record gate trust: ${String(err)}`)
          }
        }
        const gateDisabled = isPinnedProfile || stopGateDisabled(args as Record<string, unknown>)
        const forceEnabled = parseBoolEnv(process.env.GH_ROUTER_ENABLE_STOP_GATE) === true
        const includeTests = parseBoolEnv(process.env.GH_ROUTER_STOP_GATE_RUN_TESTS) === true
        const gateRoot = await repoRoot(sessionCwd).catch(() => sessionCwd)
        // Resolve the gate source: the deterministic parser first (the bun/TS
        // sealed fast-path OR a parsed multi-language check set), then the cached
        // model-discovered record. A cache MISS marks `discovering` (background
        // discovery arms the gate on the NEXT launch — no launch-time model
        // latency). Discovery is OPT-IN (GH_ROUTER_ENABLE_GATE_DISCOVERY=1): it
        // runs a read-only worker that reads repo files, so it stays off by
        // default; the parser covers the common ecosystems with no model at all.
        let descriptor: GateDescriptor | null = null
        let discovering = false
        if (!gateDisabled) {
          descriptor = await parseGateDescriptor(gateRoot, { includeTests }).catch(() => null)
          if (!descriptor) {
            const cached = await readDiscoveredGate(gateRoot).catch(() => null)
            if (cached) {
              descriptor = {
                kind: "discovered",
                checks: cached.checks,
                ecosystem: cached.ecosystem,
                workdir: gateRoot,
                evidence: cached.evidence,
              }
              // Force-enable wants a gate NOW (not a next-launch background discovery);
              // when nothing parsed/cached, it falls back to the sealed default below.
            } else if (!forceEnabled && workerToolsEnabled() && parseBoolEnv(process.env.GH_ROUTER_ENABLE_GATE_DISCOVERY) === true) {
              discovering = true
            }
          }
        }
        // Enable when forced-on, already trusted, or auto-trust-on-detection (a
        // resolved descriptor OR a kicked discovery is consent-by-launching). The
        // gate only ever runs the launched repo's own checks and is
        // baseline-isolated; opt out entirely with GH_ROUTER_DISABLE_STOP_GATE=1.
        let gateEnabled = gateDisabled ? false : await stopGateEnabledForRepo(sessionCwd).catch(() => false)
        let autoTrusted = false
        if (!gateEnabled && !gateDisabled && (descriptor || discovering)) {
          try {
            await trustRepo(sessionCwd)
            gateEnabled = true
            autoTrusted = true
          } catch (err) {
            consola.warn(`Could not auto-trust this repo for the structural gate: ${String(err)}`)
          }
        }
        // Force-enable (GH_ROUTER_ENABLE_STOP_GATE / --trust-gate) with no parsed
        // or discovered descriptor falls back to the sealed default gate, matching
        // the legacy behavior of explicit enablement (takes precedence over a
        // background discovery, which `forceEnabled` already suppressed above).
        if (gateEnabled && !descriptor && !discovering) {
          descriptor = { kind: "sealed", gateId: stopGateId(), workdir: gateRoot }
        }
        if (gateEnabled && descriptor) {
          const armed = descriptor
          try {
            const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
            const command = buildStopHookCommand(selfInvocation)
            // Arm the matching runtime resolver (env reaches the child via envVars).
            if (armed.kind === "sealed") envVars.GH_ROUTER_STOP_GATE_ID = armed.gateId
            else if (armed.kind === "parsed") envVars.GH_ROUTER_STOP_GATE_PARSED = "1"
            else envVars.GH_ROUTER_STOP_GATE_DISCOVERED = "1"
            if (includeTests) envVars.GH_ROUTER_STOP_GATE_RUN_TESTS = "1"
            await injectStopHookIntoSettingsFile(settingsPath, command)
            // Capture the baseline at LAUNCH (pre-mutation) for the dynamic paths,
            // so an agent-introduced failure is a regression — not silently adopted
            // as the baseline at first stop. Sealed keeps its legacy first-stop
            // baseline (unchanged). Fire-and-forget: never blocks the launch.
            if (armed.kind !== "sealed") {
              const checks = checksForDescriptor(armed)
              const descriptorKey = descriptorHash(armed)
              // Per-launch token isolates concurrent sessions' baselines; the child
              // reads it back to recompute the same launch-baseline key.
              const token = randomBytes(8).toString("hex")
              envVars.GH_ROUTER_STOP_GATE_BASELINE_TOKEN = token
              void (async () => {
                await captureLaunchBaseline({
                  checks,
                  workdir: armed.workdir,
                  exec: liveExec,
                  descriptorKey,
                  token,
                  baseline: fileBaselineStore(nodePath.join(tmpdir(), "gh-router-stopgate-baseline")),
                })
              })().catch(() => {})
            }
            const tail =
              "A regression or a gate-weakening diff blocks stopping until fixed (per-prompt, max 2). "
              + "Opt out with GH_ROUTER_DISABLE_STOP_GATE=1.\n"
            if (armed.kind === "sealed") {
              process.stderr.write(
                (autoTrusted
                  ? `Structural-gate Stop hook enabled by default for this repo (gate=${armed.gateId}; runs typecheck/test/lint at stop). `
                  : `Structural-gate Stop hook enabled (gate=${armed.gateId}). `) + tail,
              )
            } else {
              const ids = checksForDescriptor(armed).map((c) => c.id).join(", ")
              const testNote = includeTests
                ? "Full test suite ON. "
                : "Full test suite off by default (enable with GH_ROUTER_STOP_GATE_RUN_TESTS=1). "
              process.stderr.write(
                `Structural-gate Stop hook armed for this ${armed.ecosystem} repo (checks: ${ids}; `
                  + `from ${armed.evidence.join(", ")}). ${testNote}${tail}`,
              )
            }
          } catch (err) {
            // Never fail the launch over the hook; surface and continue.
            consola.warn(`Could not register the structural-gate Stop hook: ${String(err)}`)
          }
        } else if (gateEnabled && discovering) {
          // Kick a background discovery; the gate arms on the next launch.
          process.stderr.write(
            "Structural Stop-gate: no checks parsed for this repo — discovering check commands in the "
              + "background (arms on the next launch). Disable with GH_ROUTER_ENABLE_GATE_DISCOVERY=0.\n",
          )
          void (async () => {
            try {
              const disc = await discoverGateCommands(gateRoot, {
                includeTests,
                signal: AbortSignal.timeout(120_000),
              })
              if (disc) {
                const [fingerprint, sh] = await Promise.all([
                  repoFingerprint(gateRoot).catch(() => ""),
                  sourcesHash(gateRoot).catch(() => ""),
                ])
                await writeDiscoveredGate({
                  root: gateRoot,
                  fingerprint,
                  sourcesHash: sh,
                  discoveredAt: new Date().toISOString(),
                  model: "gemini-3.5-flash",
                  ecosystem: disc.ecosystem,
                  checks: disc.checks,
                  confidence: disc.confidence,
                  evidence: disc.evidence,
                })
              }
            } catch {
              /* best-effort: discovery never blocks or fails the launch. */
            }
          })().catch(() => {})
        } else if (!gateDisabled && !descriptor && !discovering) {
          // The original "silent skip" fix: say WHY the gate is off.
          process.stderr.write(
            "Structural Stop-gate not enabled: no checks found in this repo "
              + "(looked at package.json scripts / CI workflows / Makefile / Cargo.toml / go.mod / pyproject). "
              + "Force a sealed gate with GH_ROUTER_ENABLE_STOP_GATE=1"
              + (workerToolsEnabled() ? ", or let a model discover them with GH_ROUTER_ENABLE_GATE_DISCOVERY=1" : "")
              + ".\n",
          )
        }

        // Awareness has two complementary renderings. The compact summary
        // joins --append-system-prompt for the main agent; the full, gate-aware
        // inventory is appended to mirrored CLAUDE.md for the lead and native
        // descendants. Each role/tool description remains the routing layer.
        //
        // Capability gates: worker_* and stand_in mentions are gated on
        // the same predicates the /mcp tools/list uses (workerToolsEnabled
        // / standInToolEnabled), so the snippet never names a tool that
        // is missing from the live catalog.
        //
        // Previously gated by GH_ROUTER_PEER_AWARENESS (default-on).
        // The flag was dropped (per plan: it served no purpose now that
        // the snippet is default-on across both surfaces). Existing
        // `GH_ROUTER_PEER_AWARENESS=0` shell exports are silent no-ops.
        const peerSnippet = buildPeerAwarenessSnippet({
          codexCli: backend === "cli",
          maxPersonaNames,
          geminiAvailable: geminiModelsAvailable,
          geminiModel: isMaxProfile
            ? maxGeminiModel()
            : resolveGeminiReviewModel(),
          workerToolsAvailable: isMaxProfile ? false : workerToolsEnabled(),
          standInAvailable: isMaxProfile
            ? (maxOpusModel() !== undefined && standInToolEnabled({ maxProfile: true }))
            : standInToolEnabled(),
          browseAvailable: browseAgentAvailable,
          browserToolsAvailable: directBrowserAvailable,
          compoundBrowseAvailable: isMaxProfile ? false : browserCompoundToolsEnabled(),
          powerBrowseAvailable: isMaxProfile ? false : state.powerBrowseEnabled,
          fleetAvailable: fleetToolsEnabled(),
          agentToolsAvailable: agentToolsEnabled(),
          artifactToolsAvailable: artifactAvailable,
          astraAvailable,
          semanticSearchAvailable: semanticSearchOptedIn() || state.bluebirdEnabled === true,
          bluebirdEnabled: state.bluebirdEnabled === true,
          ...nativeAvailability,
          profile: launchProfileId,
          groupKeys,
        })
        // Capture the peer-awareness snippet; the always-on operating-defaults
        // injection after this block composes the single --append-system-prompt
        // (operating-defaults first, then this summary).
        peerAwarenessSnippet = peerSnippet
        peerAwarenessSummary = buildPeerAwarenessSummary({
          workerToolsAvailable: isMaxProfile ? false : workerToolsEnabled(),
          standInAvailable: isMaxProfile
            ? (maxOpusModel() !== undefined && standInToolEnabled({ maxProfile: true }))
            : standInToolEnabled(),
          browseAvailable: browseAgentAvailable,
          browserToolsAvailable: directBrowserAvailable,
          fleetAvailable: fleetToolsEnabled(),
          agentToolsAvailable: agentToolsEnabled(),
          artifactToolsAvailable: artifactAvailable,
          astraAvailable,
          semanticSearchAvailable: semanticSearchOptedIn() || state.bluebirdEnabled === true,
          bluebirdEnabled: state.bluebirdEnabled === true,
          ...nativeAvailability,
          profile: launchProfileId,
          nativeAgentModels,
          groupKeys,
        })
        // Ordering invariant: this MUST run AFTER ensureClaudeConfigMirror()
        // has resolved (above in this same handler), so the snapshot of
        // the user's ~/.claude/CLAUDE.md is already in place before we
        // append our marker block. The helper's own mirror-only safety
        // guard rejects writes outside CLAUDE_CONFIG_DIR as defence in
        // depth. Failures warn-and-continue: this CLAUDE.md copy is now the
        // primary full-inventory surface (the system prompt carries only a
        // summary of it), so on the rare write failure the agent falls back to
        // the tool descriptions in tools/list, not a launch-blocker.
        try {
          await appendPeerAwarenessToMirroredClaudeMd(peerSnippet)
        } catch (err) {
          consola.warn(
            `Peer-awareness CLAUDE.md append failed (agent keeps tool descriptions via tools/list, loses the inventory overview): ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
        // Style directive: prepend a short writing/communication style
        // directive at the TOP of the mirrored CLAUDE.md so every
        // spawned agent reads it first. Independent marker fence from
        // the peer-awareness block, so the two coexist (style at top,
        // user content in the middle, peer-awareness at the bottom).
        // Best-effort like the append above.
        try {
          await prependStyleDirectiveToMirroredClaudeMd()
        } catch (err) {
          consola.warn(
            `Style-directive CLAUDE.md prepend failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      } catch (err) {
        if (isPinnedLaunchProfile(launchProfileId) || launchProfileId === "max") {
          if (fastLaunchId) unregisterLaunch(fastLaunchId)
          await disposeFastRuntime().catch(() => {})
          await server.close(true).catch(() => {})
          await baseShutdown().catch(() => {})
          resetFastRuntimeOwnership()
          const profileLabel =
            launchProfileId.charAt(0).toUpperCase() + launchProfileId.slice(1)
          const message = `${profileLabel} profile wiring failed; refusing to launch an unguarded session: ${err instanceof Error ? err.message : String(err)}`
          consola.error(message)
          process.stderr.write(`${message}\n`)
          process.exit(1)
        }
        consola.warn(
          `Peer MCP wiring failed (claude will launch without it): ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }

    // Operating-defaults directive (orchestrator posture + hybrid excellence
    // lens): injected by DEFAULT, NOT gated on codex-mcp, so the posture always
    // reaches the agent even under --no-codex-mcp. Two surfaces:
    //   1. --append-system-prompt (main agent, highest salience): the single
    //      such arg for the session carries a condensed digest, with a compact
    //      summary of the peer-awareness inventory riding along after it.
    //   2. the mirrored CLAUDE.md TOP (main agent and descendant agents): the
    //      full directive is prepended after the style directive when that ran.
    // ensureClaudeConfigMirror() ran unconditionally above, so the mirror exists
    // regardless of codex-mcp; the prepend is best-effort (warn-and-continue).
    // Peer-awareness inventory lives ONCE, in the mirrored CLAUDE.md (appended
    // above), which the main agent and descendants both read. The system prompt
    // carries only a compact summary, not the full ~1.1k-token snippet, so
    // the inventory is not duplicated in the context window on every turn. The
    // full operating-defaults directive lives in CLAUDE.md, while a condensed
    // digest keeps those defaults at top salience in --append-system-prompt.
    // If the CLAUDE.md append happened to fail, the agent still has every tool's
    // own description in tools/list (the real routing signal); it just loses this
    // higher-level overview.
    const operatingDefaultsDigest = buildOperatingDefaultsDigest({
      profile: launchProfileId,
      astraAvailable,
      sweEnabled,
    })
    extraArgs.push(
      "--append-system-prompt",
      peerAwarenessSnippet && peerAwarenessSummary
        ? `${operatingDefaultsDigest}\n\n${peerAwarenessSummary}`
        : operatingDefaultsDigest,
    )
    try {
      await prependOperatingDefaultsToMirroredClaudeMd(
        buildOperatingDefaultsDirective({
          ...nativeAvailability,
          fastRuntimeAvailable: fastWiringComplete,
          browseAvailable: browseAgentAvailable,
          browserToolsAvailable: directBrowserAvailable,
          artifactAvailable,
          astraAvailable,
          semanticSearchAvailable: semanticSearchOptedIn() || state.bluebirdEnabled === true,
          bluebirdEnabled: state.bluebirdEnabled === true,
          groupKeys: operatingGroupKeys,
          peersKey: operatingGroupKeys.peers,
          sweEnabled,
        }),
      )
    } catch (err) {
      consola.warn(
        `Operating-defaults CLAUDE.md prepend failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }

    // Deterministic backstop for the injected no-attribution style directive:
    // write `attribution: {commit:"", pr:""}` into the mirrored settings.json so
    // Claude Code's harness suppresses the commit/PR bylines at the source, not
    // just via the advisory CLAUDE.md prose. Presence-guarded (an existing
    // user `attribution`/`includeCoAuthoredBy` wins) and best-effort. Opt out
    // with GH_ROUTER_DISABLE_NO_ATTRIBUTION=1.
    if (process.env.GH_ROUTER_DISABLE_NO_ATTRIBUTION !== "1") {
      try {
        const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
        await injectAttributionSuppressionIntoSettingsFile(settingsPath)
      } catch (err) {
        consola.warn(
          `No-attribution settings backstop skipped: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }

    // AIC status line: this session's AI-credit total (`[AIC 12.42]`) in
    // Claude Code's status bar. Pinned profiles (fast/cheap/cheap1m/
    // cheapest) always render the router's native rich line; standard
    // wraps a pre-existing user command when one is present
    // (wrap-don't-clobber). Best-effort; opt out with
    // GH_ROUTER_DISABLE_AIC_STATUSLINE=1.
    if (process.env.GH_ROUTER_DISABLE_AIC_STATUSLINE !== "1") {
      try {
        // Reap orphaned ledger files from dead launches (best-effort,
        // fire-and-forget — never blocks spawn).
        void sweepStaleAicLedgerFiles()
        const settingsPath = nodePath.join(PATHS.CLAUDE_CONFIG_DIR, "settings.json")
        const statusCommand = buildAicStatusHookCommand(selfInvocation)
        const routerWinsStatusLine = isPinnedLaunchProfile(launchProfileId)
        const injected = await injectAicStatusLineIntoSettingsFile(
          settingsPath,
          statusCommand,
          routerWinsStatusLine ? { routerWins: true } : {},
        )
        if (injected.written) {
          envVars[AIC_LEDGER_ENV] = aicLedgerPath()
          if (injected.mode === "wrapped" && injected.userCommand) {
            envVars[AIC_USER_STATUSLINE_ENV] = injected.userCommand
          }
          if (injected.mode === "forced") {
            consola.info(
              `Pinned status line installed natively for ${launchProfileId}; a pre-existing statusLine was backed up in this launch's isolated settings and will not run.`,
            )
          }
        }
      } catch (err) {
        consola.warn(
          `AIC status line skipped: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }

    launchChild(
      { kind: "claude-code", envVars, extraArgs, model: chosenSlug },
      server,
      {
        onShutdown,
        // Session AIC total + discounted per-model cost table, printed
        // after cleanup on every exit path. The table is default-on (not
        // debug-gated): every value in it is upstream-measured, and the
        // ~$ column carries the same static-discount approximation as the
        // status line. Per-model credit splits stay verbose-only — they
        // imply billing-grade attribution the estimates can't support.
        onExitSummary: () => {
          const snapshot = aicSnapshot()
          if (snapshot.requests === 0 || snapshot.totalNanoAiu <= 0) {
            return undefined
          }
          const summary = formatAicExitSummary(snapshot, {
            verbose: consola.level >= 4,
          })
          const table = formatDiscountedCostTable(
            snapshot,
            discountedUsdForSnapshot(snapshot),
          )
          return table ? `${summary}\n${table}` : summary
        },
      },
    )
  },
})

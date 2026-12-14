import { test, expect, mock, describe, beforeEach } from "bun:test"
import { EventEmitter } from "node:events"
import path from "node:path"

// --- ExitError for process.exit mock ---
class ExitError extends Error {
  code: number
  constructor(code: number) {
    super(`exit(${code})`)
    this.code = code
  }
}

// All test files share the same mock.module shapes for node:child_process,
// node:process, and consola to avoid cross-file pollution.

const execFileSyncMock = mock()
const execFileMock = mock()
const spawnMock = mock()
const spawnSyncMock = mock()

mock.module("node:child_process", () => ({
  execFileSync: execFileSyncMock,
  execFile: execFileMock,
  spawn: spawnMock,
  // worker-agent/bash.ts and lifecycle.ts use spawnSync (Windows
  // taskkill, exit-handler sweep that can't await async). Without
  // this, the static import graph pulled in by peer-mcp-personas →
  // worker-agent fails at load with `Export named 'spawnSync' not
  // found in module 'node:child_process'`.
  spawnSync: spawnSyncMock,
}))

const exitMock = mock((code: number) => {
  throw new ExitError(code)
})
const processOnMock = mock()
const stderrWriteMock = mock()
let isTTY = true
// Mutable env that the mocked `process` exposes. Tests can write to this
// to drive env-conditional code paths (e.g. GH_ROUTER_PEER_AWARENESS opt-out).
const mockProcessEnv: Record<string, string | undefined> = {}

mock.module("node:process", () => ({
  default: {
    platform: "linux",
    env: mockProcessEnv,
    exit: exitMock,
    on: processOnMock,
    // claude.ts's wiring calls `process.cwd()` (the structural Stop-gate's
    // sessionCwd). Without this the wiring throws and the outer catch swallows
    // it, silently dropping --append-system-prompt / the skill + hook wiring.
    cwd: () => "/repo",
    stdout: { get isTTY() { return isTTY } },
    stderr: { write: stderrWriteMock },
  },
}))

const setupAndServeMock = mock()
const parseSharedArgsMock = mock()
const getClaudeCodeEnvVarsMock = mock()
const getCodexEnvVarsMock = mock()
const injectModelPickerSettingsFileMock = mock()
const buildMaxDispatchGuardHookCommandMock = mock()

mock.module("~/lib/model-picker-settings", () => ({
  injectModelPickerSettingsFile: injectModelPickerSettingsFileMock,
}))

mock.module("~/internal-max-dispatch-guard", () => ({
  buildMaxDispatchGuardHookCommand: buildMaxDispatchGuardHookCommandMock,
}))

mock.module("~/lib/server-setup", () => ({
  setupAndServe: setupAndServeMock,
  parseSharedArgs: parseSharedArgsMock,
  getClaudeCodeEnvVars: getClaudeCodeEnvVarsMock,
  getCodexEnvVars: getCodexEnvVarsMock,
  sharedServerArgs: {
    port: { alias: "p", type: "string" as const },
    verbose: { alias: "v", type: "boolean" as const, default: false },
    "account-type": { alias: "a", type: "string" as const, default: "enterprise" },
    manual: { type: "boolean" as const, default: false },
    "rate-limit": { alias: "r", type: "string" as const },
    wait: { alias: "w", type: "boolean" as const, default: false },
    "github-token": { alias: "g", type: "string" as const },
    "show-token": { type: "boolean" as const, default: false },
    "proxy-env": { type: "boolean" as const, default: false },
    "extended-betas": { type: "boolean" as const, default: false },
  },
}))

// Closure-captured impl for the pickClaudeDefault mock. Tests rebind this
// in beforeEach (and per-test) to drive the cap-aware default behavior
// without needing to load the real state module from the mock factory
// (Bun deadlocks if a mock.module factory dynamically resolves another
// module via require / import at factory-eval time). The optional
// `family` arg mirrors the real `pickClaudeDefault(opusFamily?)` so
// the `-m 4.7` / `-m 4.8` shorthand path is exercisable. It MUST honor
// that arg: the fallback chain re-derives each candidate through
// pickClaudeDefault so 1M detection runs for the fallback's own family,
// so a family-ignoring stub reports the default slug for every fallback
// and silently inverts what these tests appear to prove.
let pickClaudeDefaultImpl: (family?: string) => string = (family) =>
  `claude-opus-${(family ?? "5.5").replace(/\./g, "-")}`
let pickClaudeDefaultCalls: Array<string | undefined> = []

// Stands in for `withOneMSuffixForLead`, which the real `resolveLeadSlugArg`
// applies to the `-m fast` and full-slug branches. Identity by default (a bare
// catalog advertises no 1M window), rebound by the tests that assert the
// bracket reaches ANTHROPIC_MODEL. Kept as a seam rather than inlined so the
// mock cannot quietly disagree with the source about WHICH branches decorate.
let leadOneMDecorateImpl: (slug: string) => string = (slug) => slug

mock.module("~/lib/port", () => ({
  // Anthropic-published dashed slug (per plan §14) — Claude Code's `/model`
  // UI registry expects this, and the proxy's resolver normalizes it to
  // the dotted `claude-opus-5.5` catalog id at request time.
  DEFAULT_CLAUDE_MODEL: "claude-opus-5-5",
  DEFAULT_CLAUDE_MODEL_FALLBACKS: ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"],
  // Delegates to the closure-captured impl so tests can swap behavior
  // per-case (cap-aware-default tests set this to return "...[1m]").
  // Records every call's `family` arg so shorthand-routing tests can
  // assert the right value was forwarded from `-m 4.X` to the picker.
  pickClaudeDefault: (family?: string) => {
    pickClaudeDefaultCalls.push(family)
    return pickClaudeDefaultImpl(family)
  },
  // launch.ts imports DEFAULT_CODEX_MODEL transitively via claude.ts → launchChild;
  // re-export it so the module mock doesn't break sibling imports.
  DEFAULT_CODEX_MODEL: "gpt-5.6-sol",
  DEFAULT_CODEX_MODEL_FALLBACKS: ["gpt-5.6-sol", "gpt-5.5", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex"],
  DEFAULT_PORT: 8787,
  // The worker-agent surface (registered via peer-mcp-personas → tools.ts →
  // create-responses.ts) statically imports these from ~/lib/port. The
  // mock has to re-export them or any test that loads the worker static
  // graph fails at import time with `Export named 'UPSTREAM_FETCH_TIMEOUT_MS'
  // not found in module`. Values are the real defaults (per src/lib/port.ts).
  UPSTREAM_FETCH_TIMEOUT_MS: 0,
  UPSTREAM_INACTIVITY_TIMEOUT_MS: 300_000,
  // Budget-mode surface. `claude.ts` and `server-setup.ts` both import these
  // statically, so the mock has to carry them for the same reason as the
  // timeouts above — a partial module mock fails at import time, not at the
  // call site, so an omission here takes down the whole file.
  //
  // These are real reimplementations rather than stubs: the tests below assert
  // on which lead `-m` resolves to, and a stub that always returned false would
  // make the budget-mode assertions vacuously pass.
  FAST_LEAD_MODEL: "gemini-3.8-flash",
  BUDGET_SMALL_FAST_SLUG: "claude-haiku-4-5",
  BUDGET_SMALL_FAST_CATALOG_ID: "claude-haiku-4.5",
  isBudgetClaudeLead: (slug?: string) =>
    slug != null && /claude|anthropic/i.test(slug) && !/opus/i.test(slug),
  resolveLeadSlugArg: (modelArg?: string) => {
    // Mirrors the real helper including its trim, so the CLI-level assertions
    // above exercise the same normalization the source does.
    const arg = modelArg?.trim()
    if (!arg) {
      pickClaudeDefaultCalls.push(undefined)
      return pickClaudeDefaultImpl(undefined)
    }
    // Mirrors src/lib/port.ts post-split: `-m fast` and `-m cheap1m` run the
    // catalog-gated `[1m]` decoration (via `leadOneMDecorateImpl`, the stand-in
    // for `withOneMSuffixForLead`), while `-m cheap` deliberately returns the
    // BARE leader with NO decoration — its whole cost lever is the 200K
    // default lead window.
    if (arg.toLowerCase() === "fast") return leadOneMDecorateImpl("gemini-3.8-flash")
    if (arg.toLowerCase() === "cheap1m") return leadOneMDecorateImpl("gemini-3.8-flash")
    if (arg.toLowerCase() === "cheap") return "gemini-3.8-flash"
    // The pinned families also return BARE leaders — `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`
    // pins them to the 200K default window, so decoration would be a lie.
    if (arg.toLowerCase() === "cheapest") return "gpt-6-luna"
    if (arg.toLowerCase() === "balanced") return "gpt-5.6-sol"
    if (arg.toLowerCase() === "cheapest2") return "gpt-6-luna"
    if (arg.toLowerCase() === "balanced2") return "gpt-6.2-sol"
    const shorthand = arg.match(/^(\d+\.\d+)$/)?.[1]
    if (shorthand) {
      pickClaudeDefaultCalls.push(shorthand)
      return pickClaudeDefaultImpl(shorthand)
    }
    return leadOneMDecorateImpl(arg)
  },
}))

mock.module("consola", () => ({
  default: {
    error: mock(),
    info: mock(),
    warn: mock(),
    debug: mock(),
    success: mock(),
    level: 1,
    options: { reporters: [], throttle: 1000 },
    setReporters: mock(),
  },
}))

// MCP wiring mocks — keep tests hermetic. Real fs operations (and the
// real per-launch nonce generation) are exercised in
// tests/isolated/codex-mcp-config.test.ts; here we just verify that claude.ts
// invokes the wiring with the expected args and threads the resulting
// flags into spawnMock.
const writePeerMcpRuntimeFilesMock = mock()
const resolveCodexCliBackendMock = mock()
const injectPeerMcpIntoMirrorMock = mock()
const resolveGroupKeysFromMirrorMock = mock()
const getCodexVersionMock = mock()

mock.module("~/lib/codex-mcp-config", () => ({
  writePeerMcpRuntimeFiles: writePeerMcpRuntimeFilesMock,
  resolveCodexCliBackend: resolveCodexCliBackendMock,
  injectPeerMcpIntoMirror: injectPeerMcpIntoMirrorMock,
  resolveGroupKeysFromMirror: resolveGroupKeysFromMirrorMock,
  // Pure key resolver (claude.ts uses it to build the workers PreToolUse
  // guard matcher/command); mirror the real fallback behavior.
  workersKeyOf: (groupKeys?: Record<string, string>) => groupKeys?.workers ?? "workers",
}))

// Capability-gate predicates. claude.ts imports these from
// ~/lib/mcp-capabilities to decide which scoped MCP servers to register
// (workers / decide / browser / first-mate only when their catalog or token
// gate passes). Pin them OFF by default so the enabled-group set is the
// deterministic `["peers", "search"]` for every test that doesn't override;
// tests that exercise a group's gate rebind the relevant mock per-case.
const workerToolsEnabledMock = mock(() => false)
const standInToolEnabledMock = mock(() => false)
const browserToolsEnabledMock = mock(() => false)
const browserCompoundToolsEnabledMock = mock(() => false)
const fleetToolsEnabledMock = mock(() => false)
const agentToolsEnabledMock = mock(() => false)
const artifactToolsEnabledMock = mock(() => false)
// Azure groups: pinned OFF by default so a launch under test resolves the
// same enabled-group set regardless of the machine's git remotes. A test that
// exercises either gate rebinds the matching mock per case — without these,
// `setupAndServe` would still run the real git-remote discovery and the
// enabled-group assertion would depend on where the repo was cloned.
const adoToolsEnabledMock = mock(() => false)
const kustoToolsEnabledMock = mock(() => false)
const cloudAgentToolsEnabledMock = mock(() => false)
// Work IQ is opt-in and needs a sign-in, so it is off unless a test turns it on.
const workiqToolsEnabledMock = mock(() => false)
// Cheap-profile resolvers. Named consts (rather than inline factories) so the
// prerequisite-drift test can force one of them to miss and assert the
// resulting message. Values mirror `CHEAP_PROFILE_MODELS`.
const cheapOracleModelMock = mock((): string | undefined => "grok-4.6")
const cheapAdvisorModelMock = mock(() => "gpt-5.6-sol")
const cheapReviewerModelMock = mock(() => "gpt-6-luna")
const geminiState: { current: { models?: { data?: Array<{ id?: unknown }> } } | undefined } = { current: undefined }
const geminiAvailableMock = mock(() =>
  Boolean(geminiState.current?.models?.data?.some(
    (model) => typeof model.id === "string" && /^gemini-3\..*pro/i.test(model.id),
  )),
)
mock.module("~/lib/mcp-capabilities", () => ({
  workerToolsEnabled: workerToolsEnabledMock,
  adoToolsEnabled: adoToolsEnabledMock,
  kustoToolsEnabled: kustoToolsEnabledMock,
  cloudAgentToolsEnabled: cloudAgentToolsEnabledMock,
  workiqToolsEnabled: workiqToolsEnabledMock,
  standInToolEnabled: standInToolEnabledMock,
  browserToolsEnabled: browserToolsEnabledMock,
  browserCompoundToolsEnabled: browserCompoundToolsEnabledMock,
  fleetToolsEnabled: fleetToolsEnabledMock,
  agentToolsEnabled: agentToolsEnabledMock,
  artifactToolsEnabled: artifactToolsEnabledMock,
  // handler.ts (pulled in transitively via the static import graph)
  // also imports these; re-export stubs so the module mock doesn't
  // break that import. claude.ts itself only uses the named mocks above.
  browserPowerToolsEnabled: mock(() => false),
  browseAgentEnabled: mock(() => false),
  semanticSearchEnabled: mock(() => false),
  geminiAvailable: geminiAvailableMock,
  nativeSubagentModel: mock(() => undefined),
  reviewerModel: mock(() => undefined),
  reviewerFastModel: mock(() => "gemini-3.8-flash"),
  resolveGeminiReviewModel: mock(() => undefined),
  REVIEW_FAST_DEFAULT_MODEL: "gemini-3.8-flash",
  brainstormModel: mock(() => undefined),
  scribeModel: mock(() => undefined),
  // `scout` is emitted only when a cheap-tier model resolves; undefined here
  // keeps the default agent set deterministic, matching the other gates.
  // `implementer-fast` and `general-purpose-fast` follow the same
  // drop-not-downgrade rule.
  scoutModel: mock(() => "gpt-6-luna"),
  implementerFastModel: mock(() => "gpt-5.6-terra"),
  generalPurposeFastModel: mock(() => "gpt-6-luna"),
  // Fast-launch-profile resolvers/constants (only exercised when `-m fast`
  // is selected; stubbed here so the static import graph resolves for
  // every other test in this file too).
  fastScoutModel: mock(() => "gpt-6-luna"),
  fastPlanModel: mock(() => "gpt-5.6-sol"),
  fastGeneralPurposeModel: mock(() => "gpt-6-luna"),
  fastImplementerModel: mock(() => "gemini-3.8-flash"),
  fastReviewerModel: mock(() => "claude-sonnet-5"),
  fastAdvisorModel: mock(() => "gemini-3.8-flash"),
  fastOracleModel: mock(() => "claude-opus-5.5"),
  fastAstraModel: mock(() => undefined),
  // Cheap-profile resolvers (only exercised under `-m cheap`); stubbed so the
  // static import graph used by mcp/handler.ts resolves for every test here.
  cheapOracleModel: cheapOracleModelMock,
  cheapAdvisorModel: cheapAdvisorModelMock,
  cheapReviewerModel: cheapReviewerModelMock,
  cheapAstraModel: mock(() => "gpt-6-astra"),
  // Cheapest-profile resolvers (only exercised under `-m cheapest`); stubbed
  // for the same static-import-graph reason as the cheap entries above.
  // Family-aware: each takes an optional profile id and the -2 aliases ride
  // the same resolver, so there is no separate cheapest2/balanced2 stub.
  cheapestOracleModel: mock(() => "gpt-5.6-sol"),
  cheapestAdvisorModel: mock(() => "gpt-5.6-sol"),
  cheapestReviewerModel: mock(() => "gpt-6-luna"),
  // Balanced-profile resolvers (only exercised under `-m balanced`); stubbed
  // for the same static-import-graph reason as the cheap entries above.
  balancedOracleModel: mock(() => "grok-4.6"),
  balancedReviewerModel: mock(() => "gpt-5.6-sol"),
  // Local-profile Oracle (only exercised under `-m local` / `-m local2`);
  // stubbed for the same static-import-graph reason as the entries above.
  localOracleModel: mock(() => "gpt-6.2-sol"),
  // Cheaplocal's Oracle answers from the local endpoint, so its gate has no
  // catalog to consult and is always open.
  cheaplocalOracleModel: mock((): true => true),
  FAST_EXPLORE_EFFORT: "high",
  FAST_PLAN_EFFORT: "high",
  FAST_GENERAL_PURPOSE_EFFORT: "max",
  FAST_IMPLEMENTER_EFFORT: "high",
  FAST_REVIEWER_EFFORT: "xhigh",
  // stand-in.ts (pulled in transitively via handler.ts) imports this;
  // stub it so the module mock doesn't break that import.
  resolveOpenAiFrontier: mock(() => "gpt-5.6-sol"),
}))

// The CLAUDE.md append + prepend helpers are the new descendant-reach
// surface; mock both here so the cli-claude test focuses on call/no-call
// assertions and the real filesystem write logic is exercised by
// tests/isolated/claude-md-injection.test.ts in isolation.
const appendPeerAwarenessToMirroredClaudeMdMock = mock()
const prependStyleDirectiveToMirroredClaudeMdMock = mock()
const prependOperatingDefaultsToMirroredClaudeMdMock = mock()
const appendToolbeltAwarenessToMirroredClaudeMdMock = mock()
const prependArtifactPanelDirectiveToMirroredClaudeMdMock = mock()
mock.module("~/lib/claude-md-injection", () => ({
  appendPeerAwarenessToMirroredClaudeMd:
    appendPeerAwarenessToMirroredClaudeMdMock,
  prependStyleDirectiveToMirroredClaudeMd:
    prependStyleDirectiveToMirroredClaudeMdMock,
  prependOperatingDefaultsToMirroredClaudeMd:
    prependOperatingDefaultsToMirroredClaudeMdMock,
  // claude.ts leads the --append-system-prompt with this digest; a stub with
  // a recognizable marker keeps the value assertion meaningful.
  OPERATING_DEFAULTS_DIGEST: "## Operating defaults (test digest; see CLAUDE.md)",
  buildOperatingDefaultsDigest: mock(
    (opts: Record<string, unknown> = {}) =>
      `## Operating defaults (test digest; profile=${String(opts.profile ?? "standard")})`,
  ),
  OPERATING_DEFAULTS_DIRECTIVE: "## Operating defaults (test full directive)",
  // claude.ts builds the directive per-launch so it never names a native that
  // this launch dropped. The stub echoes the availability it was handed, which
  // keeps the prepend assertion meaningful without duplicating the real copy.
  buildOperatingDefaultsDirective: mock(
    (opts: Record<string, unknown> = {}) =>
      `## Operating defaults (test full directive; availability=${JSON.stringify(opts)})`,
  ),
  appendToolbeltAwarenessToMirroredClaudeMd:
    appendToolbeltAwarenessToMirroredClaudeMdMock,
  prependArtifactPanelDirectiveToMirroredClaudeMd:
    prependArtifactPanelDirectiveToMirroredClaudeMdMock,
  // injected-skills/write.ts statically imports these two from this module, so a
  // partial mock trips bun-on-Windows' strict-named-export check ("Export named X
  // not found"). Stub them: `isUnder…` -> false makes `writeInjectedSkill` a clean
  // no-op (it bails before any real write), matching the no-op awareness helpers.
  isUnderClaudeConfigMirrorRealpath: mock(async () => false),
  renameWithRetry: mock(async () => true),
  // The MCP handler is reached from claude.ts (claude.ts -> codex-mcp-config ->
  // peer-mcp-personas -> routes/mcp/handler) and appends these contracts to the
  // consult tool descriptions. Any named export requested through this mock has
  // to exist or bun refuses the whole module — Bun 1.4.x (the CI gate) enforces
  // this at load time while 1.5 does not, which is why CI caught the missing
  // local sibling after the local suite went green. The pin below keeps this
  // mock in sync with every named import from the real module.
  FRESH_CONSULT_CONTRACT: "Consult the peers (test contract).",
  FRESH_LOCAL_CONSULT_CONTRACT: "Consult the peers locally (test contract).",
  // src/lib/codex-mcp-config.ts imports this statically, so the mock has to
  // carry it too. The flat guard below catches any future named import.
  GATHERING_SUBAGENT_CLAUSE: "## Gathering (test clause)",
  // src/lib/pi-models-settings.ts imports this statically for the always-resident
  // digest. The guard below is what caught its absence, in the isolated lane.
  EXPLAIN_PLAINLY_LINE: "- Explain things plainly (test line).",
}))

// Guard the shape of the module mock above without importing the mocked module:
// read the source directly so the check cannot be fooled by mock.module().
// Scan every named import of claude-md-injection under src/, not just the
// transitive path of this one test — a future importer added elsewhere would
// break this same test the moment cli-claude loads the new graph.
describe("claude-md-injection module mock", () => {
  test("covers every named import the source tree makes", async () => {
    const srcDir = path.resolve(import.meta.dirname, "../../src")
    const required = new Set<string>()
    const importPattern =
      /import\s*\{([^}]*)\}\s*from\s*["'][^"']*claude-md-injection["']/g
    const walk = async (dir: string): Promise<void> => {
      for await (const entry of new Bun.Glob("**/*.ts").scan(dir)) {
        const source = await Bun.file(path.join(dir, entry)).text()
        for (const match of source.matchAll(importPattern)) {
          for (const clause of match[1]?.split(",") ?? []) {
            const name = clause.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim()
            if (name) required.add(name)
          }
        }
      }
    }
    await walk(srcDir)
    const runtimeRequired = [...required].filter((name) => name !== "NativeAgentAvailability")
    const mockKeys = new Set(Object.keys(await import("~/lib/claude-md-injection")))
    const missing = runtimeRequired.filter((name) => !mockKeys.has(name))
    expect(missing).toEqual([])
  })
})

// launch.ts also exports buildLaunchCommand etc. — re-export the real
// ones, but stub getCodexVersion so we don't shell out to `codex --version`.
const realLaunch = await import("../../src/lib/launch")
mock.module("~/lib/launch", () => ({
  ...realLaunch,
  getCodexVersion: getCodexVersionMock,
}))

// The structural Stop-gate block in claude.ts calls `detectHarnessGateId` /
// `stopGateEnabledForRepo` / `trustRepo`, which shell out to `git` through the
// MOCKED `node:child_process` spawn — that would consume `spawnMock` calls BEFORE
// `launchChild`, so `spawnMock.mock.calls[0]` would be a git spawn instead of the
// claude launch (the wiring assertions read calls[0]). Spread the real module so
// stop-gate-hook's `isSubagentContext`/`regressions` imports still resolve, and
// override the git-spawners to no-op (gate stays off -> block is inert). The
// language-agnostic gate also calls `repoRoot`/`repoFingerprint` directly (to
// resolve the gate root + cache identity), so those are stubbed too — otherwise
// the real `git rev-parse` runs through the mocked node:child_process and the
// launch hangs / pollutes the spawn-call assertions.
const realStopGatePolicy = await import("../../src/lib/orchestration/stop-gate-policy")
mock.module("~/lib/orchestration/stop-gate-policy", () => ({
  ...realStopGatePolicy,
  detectHarnessGateId: mock(async () => null),
  stopGateEnabledForRepo: mock(async () => false),
  trustRepo: mock(async () => "/repo"),
  repoRoot: mock(async (cwd: string) => cwd),
  repoFingerprint: mock(async () => "test-fingerprint"),
}))

// Fire-and-forget launch work — `void runSelfUpdate()`, `void provisionToolbelt()`,
// `void provisionAndIndexColbert()` in claude.ts — spawns child processes and is
// NOT awaited by the launch. Unmocked, those async calls settle AFTER `await
// run()` returns and leak a `spawn` (the mocked node:child_process) into the
// NEXT test's count — an intermittent "Expected 1, got 2" flake under CI load.
// Mock them to no-op. Mock `~/lib/colbert` with its FULL export set so a
// transitive static import of any export doesn't fail under bun-on-Windows
// (the strict-named-export trap that already bit `semanticSearchEnabled`).
mock.module("~/lib/self-update", () => ({
  runSelfUpdate: mock(async () => {}),
}))
mock.module("~/lib/toolbelt/provision", () => ({
  provisionToolbelt: mock(async () => []),
}))
mock.module("~/lib/colbert", () => ({
  provisionAndIndexColbert: mock(async () => {}),
  // Launch writes a one-line stderr warning when this workspace's semantic
  // index is terminally failed. null = healthy, so the banner stays silent
  // and these launcher assertions see unchanged output.
  colbertDegradedWarning: mock(async () => null),
  semanticSearchOptedIn: mock(() => semanticSearchOptedInImpl),
  colbertSearchEnabled: mock(() => false),
  runSemanticSearch: mock(async () => ({
    status: "unavailable",
    isError: true,
    notice: "",
  })),
  // Service backend re-exports (barrel must stay complete: unified-code-search
  // imports these names, and Bun validates named imports against the mock).
  // Off here — launcher tests never exercise the service path.
  serviceBackendEnabled: mock(() => false),
  runServiceSearch: mock(async () => ({ status: "unavailable" })),
  __resetColbertStartedForTests: mock(() => {}),
}))

// Rebindable semantic-search opt-in for the `~/lib/colbert` mock above.
// Default false (matches the historical mock); tests that need the
// semantic-first awareness text set it true and reset in beforeEach.
let semanticSearchOptedInImpl = false

// --- Import module under test AFTER mocks ---
const { claude } = await import("../../src/claude")
const { state } = await import("../../src/lib/state")
geminiState.current = state

type CommandRunFn = (ctx: {
  args: Record<string, unknown>
  rawArgs?: string[]
}) => Promise<void>

function getRunFn(): CommandRunFn {
  const run = (claude as unknown as { run: CommandRunFn }).run
  // citty always supplies rawArgs at runtime; these unit calls omit it, so
  // default to [] (the child-argv passthrough is derived from rawArgs now,
  // not args._). A test can still pass rawArgs explicitly.
  return (ctx) => run({ rawArgs: [], ...ctx })
}

const fakeServer = { close: mock(async () => {}), url: "http://127.0.0.1:12345" }

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof mock> }
  child.kill = mock()
  return child
}

/**
 * A live-catalog stand-in that satisfies the launch prerequisites of every
 * pinned family exercised by the alias tests: a `gpt-6-luna` lead with the
 * full high/max/xhigh ladder (the cheapest/balanced `explore` floor and the
 * cheap reviewer's `max`), the `gpt-6.2-sol` Sol tier used by cheapest2's
 * Advisor/Oracle and balanced2's lead/reviewer, and BOTH Grok Oracles — 4.6
 * for the cheap family and 4.7 for balanced2.
 */
function pinnedFamilyCatalog(): NonNullable<typeof state.models> {
  return {
    object: "list",
    data: [
      {
        id: "gpt-6-luna",
        capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max", "xhigh"] } },
        supported_endpoints: ["/responses"],
      },
      {
        id: "gpt-6.2-sol",
        capabilities: { limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 950_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high", "xhigh"] } },
        supported_endpoints: ["/responses"],
      },
      {
        id: "gpt-5.6-sol",
        capabilities: { limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 950_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
        supported_endpoints: ["/responses"],
      },
      {
        id: "grok-4.6",
        capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
        supported_endpoints: ["/responses"],
      },
      {
        id: "grok-4.7",
        capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
        supported_endpoints: ["/responses"],
      },
      {
        id: "claude-opus-5.5",
        capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
        supported_endpoints: ["/v1/messages"],
      },
      {
        id: "claude-sonnet-5",
        capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
        supported_endpoints: ["/v1/messages"],
      },
      {
        id: "gemini-3.8-flash",
        capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
        supported_endpoints: ["/v1/chat/completions"],
      },
    ] as unknown as NonNullable<typeof state.models>["data"],
  } as unknown as NonNullable<typeof state.models>
}

beforeEach(() => {
  exitMock.mockReset()
  exitMock.mockImplementation((code: number) => {
    throw new ExitError(code)
  })
  processOnMock.mockReset()
  stderrWriteMock.mockReset()
  // Cheap-profile resolvers: restored per test so the drift case's
  // `mockReturnValueOnce` override cannot leak into a later launch.
  cheapOracleModelMock.mockReset()
  cheapOracleModelMock.mockImplementation(() => "grok-4.6")
  cheapAdvisorModelMock.mockReset()
  cheapAdvisorModelMock.mockImplementation(() => "gpt-5.6-sol")
  cheapReviewerModelMock.mockReset()
  cheapReviewerModelMock.mockImplementation(() => "gpt-6-luna")
  isTTY = true
  semanticSearchOptedInImpl = false

  setupAndServeMock.mockReset()
  setupAndServeMock.mockResolvedValue({
    server: fakeServer,
    serverUrl: "http://127.0.0.1:12345",
  })
  parseSharedArgsMock.mockReset()
  parseSharedArgsMock.mockReturnValue({
    port: undefined,
    verbose: false,
    accountType: "enterprise",
    manual: false,
    rateLimit: undefined,
    rateLimitWait: false,
    githubToken: undefined,
    showToken: false,
    proxyEnv: false,
    extendedBetas: false,
  })
  injectModelPickerSettingsFileMock.mockReset()
  injectModelPickerSettingsFileMock.mockResolvedValue({ written: true, models: [] })
  buildMaxDispatchGuardHookCommandMock.mockReset()
  buildMaxDispatchGuardHookCommandMock.mockReturnValue("max-dispatch-guard")
  getClaudeCodeEnvVarsMock.mockReset()
  getClaudeCodeEnvVarsMock.mockImplementation(
    (serverUrl: string, model?: string) => {
      const vars: Record<string, string> = {
        ANTHROPIC_BASE_URL: serverUrl,
        ANTHROPIC_AUTH_TOKEN: "dummy",
        DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      }
      if (model) vars.ANTHROPIC_MODEL = model
      return vars
    },
  )

  execFileSyncMock.mockReset()
  execFileSyncMock.mockReturnValue(Buffer.from("/usr/bin/claude"))
  spawnMock.mockReset()
  spawnMock.mockReturnValue(createFakeChild())

  // MCP wiring: default-on. Most tests exercise the default path
  // (codex-cli absent) where we get HTTP backend + 2-3 personas.
  writePeerMcpRuntimeFilesMock.mockReset()
  writePeerMcpRuntimeFilesMock.mockResolvedValue({
    mcpConfigPath: "/tmp/peer-mcp-test.json",
    agentsPath: "/tmp/peer-agents-test.json",
    agentMdPaths: [
      "/tmp/.claude/agents/peer-1-deadbeef-codex-critic.md",
      "/tmp/.claude/agents/peer-1-deadbeef-codex-reviewer.md",
      "/tmp/.claude/agents/peer-1-deadbeef-peer-review-coordinator.md",
    ],
    nonce: "test-nonce",
    personas: [
      { agentName: "codex-critic" },
      { agentName: "codex-reviewer" },
    ],
    cleanup: async () => {},
  })
  resolveCodexCliBackendMock.mockReset()
  resolveCodexCliBackendMock.mockReturnValue("http")
  injectPeerMcpIntoMirrorMock.mockReset()
  injectPeerMcpIntoMirrorMock.mockResolvedValue({
    ok: true,
    serversAdded: ["peers", "search"],
  })
  resolveGroupKeysFromMirrorMock.mockReset()
  // Default: no user-side collision → bare keys for the always-on groups.
  resolveGroupKeysFromMirrorMock.mockResolvedValue({
    keys: { peers: "peers", search: "search" },
    skipped: [],
  })
  workerToolsEnabledMock.mockReset()
  workerToolsEnabledMock.mockReturnValue(false)
  standInToolEnabledMock.mockReset()
  standInToolEnabledMock.mockReturnValue(false)
  browserToolsEnabledMock.mockReset()
  browserToolsEnabledMock.mockReturnValue(false)
  browserCompoundToolsEnabledMock.mockReset()
  browserCompoundToolsEnabledMock.mockReturnValue(false)
  fleetToolsEnabledMock.mockReset()
  fleetToolsEnabledMock.mockReturnValue(false)
  agentToolsEnabledMock.mockReset()
  agentToolsEnabledMock.mockReturnValue(false)
  artifactToolsEnabledMock.mockReset()
  artifactToolsEnabledMock.mockReturnValue(false)
  appendPeerAwarenessToMirroredClaudeMdMock.mockReset()
  appendPeerAwarenessToMirroredClaudeMdMock.mockResolvedValue(undefined)
  prependStyleDirectiveToMirroredClaudeMdMock.mockReset()
  prependStyleDirectiveToMirroredClaudeMdMock.mockResolvedValue(undefined)
  prependOperatingDefaultsToMirroredClaudeMdMock.mockReset()
  prependOperatingDefaultsToMirroredClaudeMdMock.mockResolvedValue(undefined)
  appendToolbeltAwarenessToMirroredClaudeMdMock.mockReset()
  appendToolbeltAwarenessToMirroredClaudeMdMock.mockResolvedValue(undefined)
  prependArtifactPanelDirectiveToMirroredClaudeMdMock.mockReset()
  prependArtifactPanelDirectiveToMirroredClaudeMdMock.mockResolvedValue(undefined)
  getCodexVersionMock.mockReset()
  getCodexVersionMock.mockReturnValue({ ok: false })

  // Default pickClaudeDefault to the bare slug for whichever family is
  // asked for; tests that exercise the 1M-detection path rebind this to
  // return a "[1m]"-suffixed slug. Reset the call recorder so per-test
  // assertions see a clean slate.
  pickClaudeDefaultImpl = (family) =>
    `claude-opus-${(family ?? "5.5").replace(/\./g, "-")}`
  pickClaudeDefaultCalls = []
  leadOneMDecorateImpl = (slug) => slug
})

describe("claude command", () => {
  test("TTY check: non-interactive terminal exits with code 1", async () => {
    isTTY = false
    const run = getRunFn()

    await expect(run({ args: {} })).rejects.toThrow(ExitError)
    expect(exitMock).toHaveBeenCalledWith(1)
  })

  test("TTY check: interactive terminal proceeds", async () => {
    isTTY = true
    const run = getRunFn()

    await run({ args: {} })

    expect(setupAndServeMock).toHaveBeenCalled()
  })

  test("TTY check: GH_ROUTER_ALLOW_HEADLESS_CLAUDE unset still rejects a non-TTY stdout", async () => {
    isTTY = false
    delete mockProcessEnv.GH_ROUTER_ALLOW_HEADLESS_CLAUDE
    const run = getRunFn()

    await expect(run({ args: {} })).rejects.toThrow(ExitError)
    expect(exitMock).toHaveBeenCalledWith(1)
  })

  test("TTY check: headless probe flag alone does not bypass the non-TTY rejection", async () => {
    isTTY = false
    mockProcessEnv.GH_ROUTER_ALLOW_HEADLESS_CLAUDE = "1"
    const run = getRunFn()

    await expect(run({ args: {}, rawArgs: [] })).rejects.toThrow(ExitError)
    expect(exitMock).toHaveBeenCalledWith(1)
    delete mockProcessEnv.GH_ROUTER_ALLOW_HEADLESS_CLAUDE
  })

  test("TTY check: headless probe flag plus both stream-json modes bypasses the rejection", async () => {
    isTTY = false
    mockProcessEnv.GH_ROUTER_ALLOW_HEADLESS_CLAUDE = "1"
    const run = getRunFn()

    await run({
      args: {},
      rawArgs: [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
      ],
    })

    expect(setupAndServeMock).toHaveBeenCalled()
    delete mockProcessEnv.GH_ROUTER_ALLOW_HEADLESS_CLAUDE
  })

  test("calls setupAndServe with silent: true", async () => {
    const run = getRunFn()

    await run({ args: {} })

    const setupCall = setupAndServeMock.mock.calls[0][0]
    expect(setupCall.silent).toBe(true)
  })

  test("calls launchChild — verified via spawn mock", async () => {
    const run = getRunFn()

    await run({ args: {} })

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [cmd] = spawnMock.mock.calls[0]
    expect(cmd).toBe("claude")
  })

  test("env vars include ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, DISABLE_ keys", async () => {
    const run = getRunFn()

    await run({ args: {} })

    // No --model and no model cache → claude.ts uses DEFAULT_CLAUDE_MODEL
    // ("claude-opus-5-5"); resolver is a no-op without a cache, so the
    // Anthropic slug flows through unchanged.
    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "claude-opus-5-5",
      "standard",
      [],
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:12345")
    expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe("dummy")
    expect(options.env.DISABLE_NON_ESSENTIAL_MODEL_CALLS).toBe("1")
    expect(options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1")
  })

  test("injects Standard modelPicker settings before spawning", async () => {
    const order: string[] = []
    injectModelPickerSettingsFileMock.mockImplementation(async () => {
      order.push("picker")
      return { written: true, models: [] }
    })
    spawnMock.mockImplementation(() => {
      order.push("spawn")
      return createFakeChild()
    })

    const run = getRunFn()
    await run({ args: {} })

    expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
      expect.stringContaining("settings.json"),
      "standard",
    )
    expect(order).toEqual(["picker", "spawn"])
  })

  test("threads a preserved user picker's models into the compaction env", async () => {
    injectModelPickerSettingsFileMock.mockResolvedValue({
      written: false,
      reason: "user-set",
      models: ["custom-low-ceiling[1m]"],
    })
    const run = getRunFn()

    await run({ args: {} })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "claude-opus-5-5",
      "standard",
      ["custom-low-ceiling[1m]"],
    )
  })

  test("model override sets ANTHROPIC_MODEL", async () => {
    const run = getRunFn()

    await run({ args: { model: "claude-sonnet-4-20250514" } })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "claude-sonnet-4-20250514",
      "standard",
      [],
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4-20250514")
  })

  test("`-m fast` selects the Luna lead end to end", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "claude-opus-5.5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "grok-4.6",
          capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()

    await run({ args: { model: "fast" } })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gemini-3.8-flash",
      "fast",
      [],
    )
    expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
      expect.stringContaining("settings.json"),
      "fast",
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gemini-3.8-flash")
  })

  test("`-m cheap` selects the BARE Gemini lead (no [1m]) with the bare-subagent surface", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "claude-opus-5.5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "grok-4.6",
          capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()

    await run({ args: { model: "cheap" } })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gemini-3.8-flash",
      "cheap",
      [],
    )
    expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
      expect.stringContaining("settings.json"),
      "cheap",
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gemini-3.8-flash")
  })

  test("`-m cheapest2` selects the BARE Luna lead and pins the 6.2 Sol Advisor", async () => {
    state.models = pinnedFamilyCatalog()
    const run = getRunFn()

    await run({
      args: { model: "cheapest2" },
      rawArgs: [
        "-m", "cheapest2", "--advisor", "opus", "--advisor=sonnet",
        "--", "--advisor", "haiku",
      ],
    })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gpt-6-luna",
      "cheapest2",
      [],
    )
    const [, args, options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gpt-6-luna")
    // The family contract's Advisor identity reaches the client flag, so a
    // mirrored/caller-supplied value cannot make the launch show Sol 5.6.
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe("gpt-6.2-sol")
    expect(args.filter((arg: string) => arg === "--advisor")).toHaveLength(1)
    expect(args.some((arg: string) => arg.startsWith("--advisor="))).toBe(false)
    expect(args).not.toContain("opus")
    expect(args).not.toContain("sonnet")
    expect(args).not.toContain("haiku")
    // 200K pin: no role carries [1m] accounting on this family.
    expect(args.join(" ")).not.toContain("[1m]")
  })

  test.each([
    ["local", "advisor", true],
    ["local2", "gpt-6.2-sol", false],
    ["cheaplocal", "advisor", true],
    ["cheapest2", "gpt-6.2-sol", false],
  ])("`-m %s` wires the native reviewer with the right Advisor transport", async (
    profile,
    clientAdvisor,
    localConsult,
  ) => {
    state.models = pinnedFamilyCatalog()
    const run = getRunFn()

    await run({
      args: { model: profile },
      rawArgs: ["-m", profile, "--advisor", "opus", "--", "--advisor", "haiku"],
    })

    const [, args] = spawnMock.mock.calls[0]
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe(clientAdvisor)

    const [, opts] = writePeerMcpRuntimeFilesMock.mock.calls[0]
    expect(opts.advisorAvailable).toBe(
      profile === "local" || profile === "local2" ? true : undefined,
    )
    expect(opts.advisorLocalConsult).toBe(localConsult)
    if (profile === "cheaplocal") expect(opts.cheaplocalProfile).toBe(true)
    else expect(opts.cheaplocalProfile).not.toBe(true)
  })

  test("`-m balanced2` selects the BARE 6.2 Sol lead and inherits the balanced client Advisor pin", async () => {
    state.models = pinnedFamilyCatalog()
    const run = getRunFn()

    await run({
      args: { model: "balanced2" },
      rawArgs: ["-m", "balanced2", "--advisor", "opus", "--", "--advisor", "haiku"],
    })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gpt-6.2-sol",
      "balanced2",
      [],
    )
    const [, args, options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gpt-6.2-sol")
    // The balanced family reuses the cheap profile's CLIENT-side Advisor pin
    // (`balanced` has no advisor on the server path; the flag only fixes the
    // identity the client renders). balanced2's declared delta names the lead,
    // reviewer and Oracle, so it inherits this pin verbatim — asserted here so
    // a future divergence is a deliberate edit rather than an accident.
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe("gpt-5.6-sol")
    expect(args).not.toContain("opus")
    expect(args).not.toContain("haiku")
    expect(args.join(" ")).not.toContain("[1m]")
  })

  test("`-m cheap` prerequisite drift names the contract models, including the Advisor", async () => {
    // The drift message is derived from `CHEAP_PROFILE_MODELS`; a hardcoded
    // value here previously said `grok-4.7` while the cheap Oracle is 4.6, and
    // the Advisor (one of the three drift triggers) was missing entirely.
    state.models = pinnedFamilyCatalog()
    cheapOracleModelMock.mockReturnValueOnce(undefined)
    const run = getRunFn()

    await expect(run({ args: { model: "cheap" } })).rejects.toThrow(ExitError)

    expect(spawnMock).not.toHaveBeenCalled()
    const message = stderrWriteMock.mock.calls
      .map((call) => String(call[0]))
      .join("\n")
    expect(message).toContain("cheap profile prerequisite drift")
    expect(message).toContain("Grok 4.6")
    expect(message).toContain("GPT-5.6 Sol")
    expect(message).not.toContain("Grok 4.7")
  })

  test("`-m cheap1m` selects the [1m]-decorated Gemini lead (catalog-gated) with the same bare-subagent roster", async () => {
    // A 1M-capable catalog makes `withOneMSuffixForLead` decorate the cheap1m
    // leader; the cheap1m lead prereq (1M gate) also requires it.
    leadOneMDecorateImpl = (slug) =>
      slug === "gemini-3.8-flash" ? "gemini-3.8-flash[1m]" : slug
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "claude-opus-5.5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "grok-4.6",
          capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()

    await run({ args: { model: "cheap1m" } })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gemini-3.8-flash[1m]",
      "cheap1m",
      [],
    )
    expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
      expect.stringContaining("settings.json"),
      "cheap1m",
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gemini-3.8-flash[1m]")
    leadOneMDecorateImpl = (slug) => slug
  })

  test("`-m fast` overrides mirrored/caller Advisor identity with fixed Gemini", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "claude-opus-5.5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()
    await run({
      args: { model: "fast" },
      rawArgs: [
        "-m", "fast", "--advisor", "opus", "--advisor=sonnet",
        "--", "--advisor", "haiku",
      ],
    })

    const [, args] = spawnMock.mock.calls[0]
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe("gpt-5.6-sol[1m]")
    expect(args.filter((arg: string) => arg === "--advisor")).toHaveLength(1)
    expect(args.some((arg: string) => arg.startsWith("--advisor="))).toBe(false)
    expect(args).not.toContain("opus")
    expect(args).not.toContain("sonnet")
    expect(args).not.toContain("haiku")
  })

  test("`-m cheap` pins the fixed BARE Advisor identity", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "grok-4.6",
          capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()
    await run({
      args: { model: "cheap" },
      rawArgs: [
        "-m", "cheap", "--advisor", "opus", "--advisor=sonnet",
        "--", "--advisor", "haiku",
      ],
    })

    const [, args] = spawnMock.mock.calls[0]
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe("gpt-5.6-sol")
    expect(args.filter((arg: string) => arg === "--advisor")).toHaveLength(1)
    expect(args.some((arg: string) => arg.startsWith("--advisor="))).toBe(false)
    expect(args).not.toContain("opus")
    expect(args).not.toContain("sonnet")
    expect(args).not.toContain("haiku")
  })

  test("`-m cheap1m` pins the same fixed BARE Advisor identity as cheap", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "grok-4.6",
          capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()
    await run({
      args: { model: "cheap1m" },
      rawArgs: [
        "-m", "cheap1m", "--advisor", "opus", "--advisor=sonnet",
        "--", "--advisor", "haiku",
      ],
    })

    const [, args] = spawnMock.mock.calls[0]
    const advisorAt = args.indexOf("--advisor")
    expect(advisorAt).toBeGreaterThanOrEqual(0)
    expect(args[advisorAt + 1]).toBe("gpt-5.6-sol")
    expect(args.filter((arg: string) => arg === "--advisor")).toHaveLength(1)
    expect(args.some((arg: string) => arg.startsWith("--advisor="))).toBe(false)
    expect(args).not.toContain("opus")
    expect(args).not.toContain("sonnet")
    expect(args).not.toContain("haiku")
  })

  test("`-m fast` omits fixed Advisor under the hard disable", async () => {
    mockProcessEnv.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = "1"
    state.models = {
      object: "list",
      data: [
        { id: "gpt-6-luna", capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } }, supported_endpoints: ["/responses"] },
        { id: "gpt-5.6-sol", capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } }, supported_endpoints: ["/responses"] },
        { id: "claude-opus-5.5", capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } }, supported_endpoints: ["/v1/messages"] },
        { id: "claude-sonnet-5", capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } }, supported_endpoints: ["/v1/messages"] },
        { id: "gemini-3.8-flash", capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } }, supported_endpoints: ["/v1/chat/completions"] },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    const run = getRunFn()
    await run({
      args: { model: "fast" },
      rawArgs: ["-m", "fast", "--advisor", "opus"],
    })

    const [, args] = spawnMock.mock.calls[0]
    expect(args).not.toContain("--advisor")
    expect(args).not.toContain("opus")
    delete mockProcessEnv.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
  })

  test("`-m fast` carries the [1m] bracket all the way into ANTHROPIC_MODEL", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-6-luna",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/responses"],
        },
        {
          id: "claude-opus-5.5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "claude-sonnet-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
          supported_endpoints: ["/v1/messages"],
        },
        {
          id: "gemini-3.8-flash",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
          supported_endpoints: ["/v1/chat/completions"],
        },
      ] as unknown as NonNullable<typeof state.models>["data"],
    }
    leadOneMDecorateImpl = (slug) =>
      slug === "gemini-3.8-flash" ? "gemini-3.8-flash[1m]" : slug
    const run = getRunFn()

    await run({ args: { model: "fast" } })

    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "gemini-3.8-flash[1m]",
      "fast",
      [],
    )
    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("gemini-3.8-flash[1m]")
  })

  test("an explicitly pinned full slug carries [1m] too", async () => {
    // An explicitly pinned Sonnet slug remains on the standard profile and still
    // receives catalog-gated 1M accounting independently of `-m fast`.
    leadOneMDecorateImpl = (slug) =>
      slug === "claude-sonnet-5" ? "claude-sonnet-5[1m]" : slug
    const run = getRunFn()

    await run({ args: { model: "claude-sonnet-5" } })

    const [, , options] = spawnMock.mock.calls[0]
    expect(options.env.ANTHROPIC_MODEL).toBe("claude-sonnet-5[1m]")
  })

  test("a whitespace-only -m behaves like an absent one, fallback walk included", async () => {
    // An independent reviewer caught that `resolveLeadSlugArg` trims and
    // returns the default for `-m "   "`, while `usingDefault` was computed
    // from the UNTRIMMED argument — so the run picked the default model but
    // suppressed the fallback walk that exists to rescue it when the catalog
    // lacks that family.
    //
    // This has to be a DISCRIMINATING test, and a first version of it was not:
    // asserting that the picker was consulted passes either way, because the
    // helper consults it regardless of `usingDefault`. So stage a catalog where
    // the default is ABSENT and only a fallback is present. With the bug,
    // `usingDefault` is false, the walk is skipped, and the run ships the
    // absent `claude-opus-5.5`. With the fix, the walk runs and lands on the
    // fallback.
    state.models = {
      data: [
        { id: "claude-opus-4.8" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "   " } })
      const [, , options] = spawnMock.mock.calls[0]
      expect(options.env.ANTHROPIC_MODEL).toBe("claude-opus-4-8")
      expect(options.env.ANTHROPIC_MODEL).not.toBe("claude-opus-5-5")
    } finally {
      state.models = undefined
    }
  })

  test("default works on enterprise (cap-aware default adds [1m] suffix so Claude Code accounts for 1M context locally)", async () => {
    // Enterprise tier: catalog signals claude-opus-5.5 is natively 1M-capable.
    // pickClaudeDefault returns the bracketed slug so Claude Code accounts
    // for the full context locally, while resolveModel strips the bracket
    // before forwarding the exact single-segment catalog id upstream.
    pickClaudeDefaultImpl = () => "claude-opus-5-5[1m]"
    state.models = {
      data: [
        { id: "claude-opus-5.5" },
        { id: "claude-opus-4.8" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: {} })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-5-5[1m]",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("default works on non-enterprise (no 1M signal in catalog → bare slug, 200K accounting)", async () => {
    // Pro tier: only the 200K variant is available. pickClaudeDefault
    // returns the bare DEFAULT_CLAUDE_MODEL (no [1m] suffix), so Claude Code's
    // local context accounting matches the upstream behavior. The fallback
    // chain doesn't fire because claude-opus-5.5 IS in cache (dashed default
    // matches the dotted catalog id via normalization).
    state.models = {
      data: [
        { id: "claude-opus-5.5" },
        { id: "claude-opus-4.8" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: {} })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-5-5",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("opus-5 absent → fallback chain picks claude-opus-4-8 (load-bearing test)", async () => {
    // Discriminator for the fallback chain firing. Cache has 4.8 but no 5.
    // Walking the chain, claude-opus-4-8 resolves to claude-opus-4.8,
    // which IS in cache, so the first fallback fires.
    state.models = {
      data: [
        { id: "claude-opus-4.8" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: {} })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4-8",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("a 1M-capable fallback keeps its [1m] accounting (regression)", async () => {
    // The fallback constant holds BARE slugs. Assigning one directly would
    // drop [1m] on a fallback family that is 1M-capable, silently handing the
    // user a 200K context budget on a model that supports 1M — a quiet
    // downgrade, since the model still works. The chain must re-derive each
    // candidate through pickClaudeDefault so detection runs for ITS family.
    state.models = {
      data: [
        { id: "claude-opus-4.8" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    pickClaudeDefaultImpl = (family) =>
      family === "4-8" ? "claude-opus-4-8[1m]" : `claude-opus-${(family ?? "5.5").replace(/\./g, "-")}`
    try {
      const run = getRunFn()
      await run({ args: {} })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4-8[1m]",
        "standard",
        [],
      )
      // The re-derivation must ask for the FALLBACK's family, not re-ask for
      // the default one — that is the whole mechanism under test.
      expect(pickClaudeDefaultCalls).toContain("4-8")
    } finally {
      state.models = undefined
    }
  })

  test("default and all fallbacks missing → keeps literal default (warning logged)", async () => {
    // Degenerate case: no Opus models at all. Don't crash; pass the literal
    // Anthropic default through. The /v1/messages route's resolveModelInBody
    // would then return the input unchanged (step 5 with warning) and
    // Copilot would 400 — that's fine, it's a misconfigured environment
    // and the warning surfaces it.
    state.models = {
      data: [
        { id: "gpt-5.5" },
        { id: "claude-sonnet-4.6" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: {} })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-5-5",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("explicit --model is respected even when default 1M is in cache", async () => {
    // Discriminator: only the implicit DEFAULT path uses the fallback chain.
    // If the user explicitly types claude-opus-4.7, they get exactly 4.7.
    state.models = {
      data: [
        { id: "claude-opus-4.7" },
        { id: "claude-opus-4.7-1m-internal" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "claude-opus-4.7" } })
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4.7",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  // --- Opus family shorthand: `-m 4.7` / `-m 4.8` / `-m 4.6` ---

  test("--model 4.7 shorthand routes through pickClaudeDefault(\"4.7\")", async () => {
    // The shorthand pattern /^\d+\.\d+$/ on args.model expands via
    // pickClaudeDefault(family). On enterprise (1M present), the picker
    // returns the bracketed slug; the env var carries the bracket so
    // Claude Code unlocks 1M-context local accounting.
    pickClaudeDefaultImpl = (family?: string) =>
      family === "4.7" ? "claude-opus-4-7[1m]" : "claude-opus-4-8"
    state.models = {
      data: [
        { id: "claude-opus-4.7" },
        { id: "claude-opus-4.7-1m-internal" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "4.7" } })
      expect(pickClaudeDefaultCalls).toContain("4.7")
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4-7[1m]",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("--model 4.8 shorthand routes through pickClaudeDefault(\"4.8\") and returns bracketed slug (base-slug capability signal flips [1m])", async () => {
    // Mirrors the live Copilot catalog as of 2026-06-04: `claude-opus-4.8`
    // ships as a single base slug whose max_context_window_tokens already
    // advertises 1M context. The picker's dual-signal detector flips [1m]
    // on via the base-slug capability path (no -1m sibling exists for 4.8).
    pickClaudeDefaultImpl = (family?: string) =>
      family === "4.8" ? "claude-opus-4-8[1m]" : "claude-opus-4-8"
    state.models = {
      data: [
        { id: "claude-opus-4.8" },
        { id: "claude-opus-4.7-1m-internal" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "4.8" } })
      expect(pickClaudeDefaultCalls).toContain("4.8")
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4-8[1m]",
        "standard",
        [],
      )
      const [, , options] = spawnMock.mock.calls[0]
      expect(options.env.ANTHROPIC_MODEL).toBe("claude-opus-4-8[1m]")
    } finally {
      state.models = undefined
    }
  })

  test("--model 4.6 shorthand routes through pickClaudeDefault(\"4.6\")", async () => {
    pickClaudeDefaultImpl = (family?: string) =>
      family === "4.6" ? "claude-opus-4-6[1m]" : "claude-opus-4-8"
    state.models = {
      data: [
        { id: "claude-opus-4.6-1m" },
        { id: "claude-opus-4.6" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "4.6" } })
      expect(pickClaudeDefaultCalls).toContain("4.6")
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4-6[1m]",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("--model with a full slug is NOT treated as shorthand (passthrough preserved)", async () => {
    // Regression guard: full slugs like `claude-opus-4-7-something` must
    // continue to flow straight through to resolveModel without touching
    // pickClaudeDefault — that's the existing "power-user pinning" path.
    state.models = {
      data: [
        { id: "claude-opus-4.7-1m-internal" },
      ] as unknown as NonNullable<typeof state.models>["data"],
      object: "list",
    }
    try {
      const run = getRunFn()
      await run({ args: { model: "claude-opus-4.7-1m-internal" } })
      expect(pickClaudeDefaultCalls).toEqual([])
      expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
        "http://127.0.0.1:12345",
        "claude-opus-4.7-1m-internal",
        "standard",
        [],
      )
    } finally {
      state.models = undefined
    }
  })

  test("--model garbage (non-numeric) is NOT treated as shorthand", async () => {
    // The regex only matches `\d+\.\d+`; any other string flows through
    // unchanged so e.g. typoed slugs surface the existing model-not-found
    // warning rather than silently triggering a family lookup.
    const run = getRunFn()
    await run({ args: { model: "garbage-slug" } })
    expect(pickClaudeDefaultCalls).toEqual([])
    expect(getClaudeCodeEnvVarsMock).toHaveBeenCalledWith(
      "http://127.0.0.1:12345",
      "garbage-slug",
      "standard",
      [],
    )
  })

  test("extra args passed through to the child (from citty rawArgs, incl. an unknown flag)", async () => {
    const run = getRunFn()

    // citty routes unknown flags (like claude's --print) into rawArgs, not
    // args._; the launcher forwards them by walking rawArgs and dropping only
    // github-router's own flags. `-m …` here is consumed; the rest pass through.
    await run({
      args: { model: "claude-opus-4.7" },
      rawArgs: ["-m", "claude-opus-4.7", "--print", "--debug"],
    })

    const [, args] = spawnMock.mock.calls[0]
    expect(args).toContain("--print")
    expect(args).toContain("--debug")
    // github-router's own -m + its value are NOT forwarded to the child.
    expect(args).not.toContain("-m")
    expect(args).not.toContain("claude-opus-4.7")
  })

  test("error from setupAndServe logs error and exits(1)", async () => {
    setupAndServeMock.mockRejectedValue(new Error("bind failed"))
    const run = getRunFn()

    await expect(run({ args: {} })).rejects.toThrow(ExitError)
    expect(exitMock).toHaveBeenCalledWith(1)
  })

  describe("codex-mcp wiring", () => {
    test("default (mirror inject succeeds) → writes runtime files + inject into mirror; --mcp-config NOT pushed", async () => {
      const run = getRunFn()
      await run({ args: {} })

      // The always-on groups (peers + search) are resolved against the
      // mirror snapshot; workers/decide/browser stay off because their
      // capability mocks return false by default. `orchestrate` is always-on
      // (its verify_workflow/attest_step are pure, ungated), like peers/search.
      expect(resolveGroupKeysFromMirrorMock).toHaveBeenCalledTimes(1)
      const [enabledGroups] = resolveGroupKeysFromMirrorMock.mock.calls[0]
      expect(enabledGroups).toEqual(["peers", "search", "orchestrate"])

      expect(writePeerMcpRuntimeFilesMock).toHaveBeenCalledTimes(1)
      const [serverUrl, opts] = writePeerMcpRuntimeFilesMock.mock.calls[0]
      expect(serverUrl).toBe("http://127.0.0.1:12345")
      expect(opts.codexCli).toBe(false)
      // Resolved group keys thread into the runtime-file builder so the
      // --mcp-config payload points at OUR scoped endpoints.
      expect(opts.groupKeys).toEqual({ peers: "peers", search: "search" })

      // injectPeerMcpIntoMirror is called with the same nonce as runtime files
      // so the proxy validates Authorization regardless of which channel the
      // request came through.
      expect(injectPeerMcpIntoMirrorMock).toHaveBeenCalledTimes(1)
      const [injectUrl, injectOpts] = injectPeerMcpIntoMirrorMock.mock.calls[0]
      expect(injectUrl).toBe("http://127.0.0.1:12345")
      expect(injectOpts.codexCli).toBe(false)
      expect(injectOpts.nonce).toBe("test-nonce")
      // Same resolved group keys thread into the mirror inject so the two
      // channels never drift.
      expect(injectOpts.groupKeys).toEqual({ peers: "peers", search: "search" })

      const [, args] = spawnMock.mock.calls[0]
      // Mirror inject succeeded → MCP is discovered from
      // <CLAUDE_CONFIG_DIR>/.claude.json (subagent-visible), so --mcp-config
      // is NOT pushed. Pushing both channels would register the same server
      // name twice (ambiguous across Claude Code versions).
      expect(args).not.toContain("--mcp-config")
      expect(args).not.toContain("--agents")
      expect(args).not.toContain("--strict-mcp-config")
    })

    test("`-m fast` hard-restricts groups/roster/personas/coordinator/effort, even when workerToolsEnabled() would otherwise pass", async () => {
      // Prerequisite catalog: gpt-6-luna / grok-4.6 / gemini-3.8-flash, all
      // satisfying validateFastProfilePrerequisites (see the earlier "-m fast
      // selects the Luna lead" tests for the exact shape needed).
      state.models = {
        object: "list",
        data: [
          {
            id: "gpt-6-luna",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gpt-5.6-sol",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "claude-opus-5.5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { adaptive_thinking: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "grok-4.6",
            capabilities: { limits: { max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gemini-3.8-flash",
            capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
            supported_endpoints: ["/v1/chat/completions"],
          },
          {
            id: "claude-sonnet-5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
            supported_endpoints: ["/v1/messages"],
          },
        ] as unknown as NonNullable<typeof state.models>["data"],
      }
      // Prove the hard deny: even though the catalog gate for workers passes,
      // `workers`/`orchestrate` must still be excluded for the fast profile
      // (plan: "no environment flag or catalog gate may re-enable workers or
      // orchestrate in a fast session").
      workerToolsEnabledMock.mockReturnValue(true)
      resolveGroupKeysFromMirrorMock.mockResolvedValue({
        keys: { peers: "peers", search: "search" },
        skipped: [],
      })

      const run = getRunFn()
      await run({ args: { model: "fast" } })

      const [enabledGroups] = resolveGroupKeysFromMirrorMock.mock.calls[0]
      expect(enabledGroups).toEqual(["peers", "search"])

      expect(writePeerMcpRuntimeFilesMock).toHaveBeenCalledTimes(1)
      const [, opts] = writePeerMcpRuntimeFilesMock.mock.calls[0]
      // Hard roster/persona/coordinator restriction per FAST_PROFILE.
      expect(opts.nativeRoster).toEqual(new Set(["Explore", "Plan", "General-Purpose", "reviewer"]))
      expect(opts.personaAllowlist).toBeUndefined()
      expect(opts.includeCoordinator).toBe(false)
      expect(opts.fastProfile).toBe(true)
      expect(opts.workerToolsAvailable).toBe(false)
      expect(opts.browseAvailable).toBe(false)
      expect(opts.fastExploreModel).toBe("gpt-6-luna")
      expect(opts.fastPlanModel).toBe("gpt-5.6-sol")
      expect(opts.fastGeneralPurposeModel).toBe("gpt-6-luna")
      expect(opts.fastImplementerModel).toBeUndefined()
      expect(opts.fastReviewerModel).toBe("claude-sonnet-5")
      expect(opts.plannerModel).toBeUndefined()
      expect(opts.criticModel).toBeUndefined()
      expect(opts.brainstormModel).toBeUndefined()
      expect(opts.scribeModel).toBeUndefined()
      expect(opts.generalPurposeFastModel).toBeUndefined()
      expect(opts.scoutEffort).toBeUndefined()
      expect(opts.implementerEffort).toBeUndefined()
      expect(opts.reviewerEffort).toBeUndefined()

      // Fast keeps proxy MCPs out of the persistent mirror. The lead gets the
      // runtime config, while reviewer/planner/Explore receive only their inline
      // role-scoped servers; implementer therefore cannot inherit Oracle.
      expect(injectPeerMcpIntoMirrorMock).not.toHaveBeenCalled()
      const [, args] = spawnMock.mock.calls[0]
      expect(args).toContain("--mcp-config")
      expect(args).toContain("/tmp/peer-mcp-test.json")
    })

    test("a fatal fast-profile prerequisite failure is visible on stderr", async () => {
      state.models = { object: "list", data: [] }
      const run = getRunFn()

      await expect(run({ args: { model: "fast" } })).rejects.toThrow(ExitError)

      expect(stderrWriteMock).toHaveBeenCalledTimes(1)
      const message = String(stderrWriteMock.mock.calls[0][0])
      expect(message).toContain("github-router claude -m fast requires")
      expect(message).toContain("gemini-3.8-flash")
      expect(message).toContain("github-router claude")
    })

    test("standard (non-fast) launch passes no roster/persona/coordinator/effort restriction", async () => {
      const run = getRunFn()
      await run({ args: {} })

      const [, opts] = writePeerMcpRuntimeFilesMock.mock.calls[0]
      expect(opts.nativeRoster).toBeUndefined()
      expect(opts.personaAllowlist).toBeUndefined()
      expect(opts.includeCoordinator).toBe(true)
      expect(opts.scoutEffort).toBeUndefined()
      expect(opts.implementerFastEffort).toBeUndefined()
      expect(opts.reviewerFastEffort).toBeUndefined()
    })

    test("user-side `peers` collision → our peers server registers as gh-router-peers (capability preserved, no drop)", async () => {
      // The user already has a `peers` MCP. resolveGroupKeysFromMirror
      // falls back to the prefixed `gh-router-peers` key for OUR peers
      // server rather than dropping the capability. The bare `search`
      // group is collision-free so it keeps the bare key. Mirror inject
      // STILL succeeds (the resolved keys are collision-free by
      // construction), so subagents stay visible and --mcp-config is NOT
      // pushed.
      resolveGroupKeysFromMirrorMock.mockResolvedValue({
        keys: { peers: "gh-router-peers", search: "search" },
        skipped: [],
      })
      injectPeerMcpIntoMirrorMock.mockResolvedValue({
        ok: true,
        serversAdded: ["gh-router-peers", "search"],
      })
      const run = getRunFn()
      await run({ args: {} })

      // The fallback key threads into BOTH wiring channels so every
      // reference points at OUR server, never the user's same-named one.
      const writeArgs = writePeerMcpRuntimeFilesMock.mock.calls[0][1]
      expect(writeArgs.groupKeys).toEqual({
        peers: "gh-router-peers",
        search: "search",
      })
      const injectArgs = injectPeerMcpIntoMirrorMock.mock.calls[0][1]
      expect(injectArgs.groupKeys).toEqual({
        peers: "gh-router-peers",
        search: "search",
      })

      const [, args] = spawnMock.mock.calls[0]
      // Inject succeeded (collision-free resolved keys) → subagent-visible,
      // so --mcp-config is NOT pushed.
      expect(args).not.toContain("--mcp-config")
    })

    test("mirror inject race refusal → --mcp-config IS pushed as fallback for parent-only visibility", async () => {
      // Distinct from the user-side-collision path above: here
      // resolveGroupKeysFromMirror handed back collision-free keys, but a
      // racing mirror mutation between resolution and write made the
      // inject refuse (ok:false). The parent session stays functional via
      // --mcp-config even though subagents won't see the peer tools.
      injectPeerMcpIntoMirrorMock.mockResolvedValue({
        ok: false,
        conflictingServers: ["peers"],
      })
      const run = getRunFn()
      await run({ args: {} })

      const [, args] = spawnMock.mock.calls[0]
      expect(args).toContain("--mcp-config")
      expect(args).toContain("/tmp/peer-mcp-test.json")
    })

    test("--no-codex-mcp → no MCP wiring, but operating-defaults still injected by default", async () => {
      const run = getRunFn()
      await run({ args: { "codex-mcp": false } })

      // No MCP enhancement layer (peer wiring / skills / peer-awareness / style).
      expect(writePeerMcpRuntimeFilesMock).not.toHaveBeenCalled()
      expect(injectPeerMcpIntoMirrorMock).not.toHaveBeenCalled()
      expect(appendPeerAwarenessToMirroredClaudeMdMock).not.toHaveBeenCalled()
      expect(prependStyleDirectiveToMirroredClaudeMdMock).not.toHaveBeenCalled()
      const [, args] = spawnMock.mock.calls[0]
      expect(args).not.toContain("--mcp-config")
      expect(args).not.toContain("--agents")

      // BUT the operating-defaults directive is injected BY DEFAULT (not gated
      // on codex-mcp): --append-system-prompt carries it WITHOUT the peer
      // snippet, and the CLAUDE.md prepend still fires.
      const idx = args.indexOf("--append-system-prompt")
      expect(idx).toBeGreaterThanOrEqual(0)
      const snippet = args[idx + 1] as string
      expect(snippet).toContain("Operating defaults")
      expect(snippet).not.toContain("Peer review and advisor")
      expect(prependOperatingDefaultsToMirroredClaudeMdMock).toHaveBeenCalledTimes(1)
      // Picker injection is a launcher capability, not part of the optional MCP
      // enhancement layer.
      expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
        expect.stringContaining("settings.json"),
        "standard",
      )
    })

    test("--codex-cli requested + codex absent → falls back to http backend", async () => {
      resolveCodexCliBackendMock.mockReturnValue("http")
      const run = getRunFn()
      await run({ args: { "codex-cli": true } })

      // resolveCodexCliBackend is consulted with requested=true and codex info
      expect(resolveCodexCliBackendMock).toHaveBeenCalledTimes(1)
      const resolveArgs = resolveCodexCliBackendMock.mock.calls[0][0]
      expect(resolveArgs.requested).toBe(true)
      expect(resolveArgs.codexInfo).toEqual({ ok: false })

      // Resulting backend was http, so writePeerMcpRuntimeFiles got codexCli: false
      const writeArgs = writePeerMcpRuntimeFilesMock.mock.calls[0][1]
      expect(writeArgs.codexCli).toBe(false)
    })

    test("--codex-cli with codex 0.129+ → cli backend selected", async () => {
      getCodexVersionMock.mockReturnValue({ ok: true, version: "0.129.0" })
      resolveCodexCliBackendMock.mockReturnValue("cli")
      const run = getRunFn()
      await run({ args: { "codex-cli": true } })

      const writeArgs = writePeerMcpRuntimeFilesMock.mock.calls[0][1]
      expect(writeArgs.codexCli).toBe(true)
      // Mirror inject also gets codexCli=true so the codex-cli stdio entry
      // lands in the mirrored mcpServers map alongside the scoped peers entry.
      const injectArgs = injectPeerMcpIntoMirrorMock.mock.calls[0][1]
      expect(injectArgs.codexCli).toBe(true)
    })

    test("--codex-mcp-only with mirror-inject success → no --strict-mcp-config, warns about ineffective flag", async () => {
      const run = getRunFn()
      await run({ args: { "codex-mcp-only": true } })

      const [, args] = spawnMock.mock.calls[0]
      // Mirror channel can't enforce strict-MCP-only (user's snapshot
      // MCPs are visible) — flag is downgraded to a warning, no
      // --strict-mcp-config push.
      expect(args).not.toContain("--strict-mcp-config")
      expect(args).not.toContain("--mcp-config")
    })

    test("--codex-mcp-only with collision fallback → --strict-mcp-config IS pushed alongside --mcp-config", async () => {
      injectPeerMcpIntoMirrorMock.mockResolvedValue({
        ok: false,
        conflictingServers: ["peers"],
      })
      const run = getRunFn()
      await run({ args: { "codex-mcp-only": true } })

      const [, args] = spawnMock.mock.calls[0]
      expect(args).toContain("--mcp-config")
      expect(args).toContain("--strict-mcp-config")
    })

    test("writePeerMcpRuntimeFiles failure does not block standard claude launch", async () => {
      writePeerMcpRuntimeFilesMock.mockRejectedValue(new Error("disk full"))
      const run = getRunFn()
      await run({ args: {} })

      // Standard launches remain best-effort: claude launches without MCP wiring.
      expect(spawnMock).toHaveBeenCalledTimes(1)
      const [, args] = spawnMock.mock.calls[0]
      expect(args).not.toContain("--mcp-config")
      // Mirror inject was never attempted because runtime files failed first.
      expect(injectPeerMcpIntoMirrorMock).not.toHaveBeenCalled()
    })

    test("fast runtime failure is fatal and does not spawn an unguarded child", async () => {
      state.models = {
        object: "list",
        data: [
          {
            id: "gpt-6-luna",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gpt-5.6-sol",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "claude-opus-5.5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "claude-sonnet-5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["xhigh"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "grok-4.6",
            capabilities: { limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gemini-3.8-flash",
            capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
            supported_endpoints: ["/chat/completions"],
          },
        ] as unknown as NonNullable<typeof state.models>["data"],
      }
      writePeerMcpRuntimeFilesMock.mockRejectedValue(new Error("disk full"))
      const run = getRunFn()
      await expect(run({ args: { model: "fast" } })).rejects.toThrow(ExitError)
      expect(spawnMock).not.toHaveBeenCalled()
      expect(fakeServer.close).toHaveBeenCalled()
    })

    test("cheap1m runtime failure is fatal with the Cheap1m label and does not spawn", async () => {
      state.models = {
        object: "list",
        data: [
          {
            id: "gpt-6-luna",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gpt-5.6-sol",
            capabilities: { limits: { max_context_window_tokens: 1_050_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "claude-opus-5.5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "claude-sonnet-5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["xhigh"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "grok-4.6",
            capabilities: { limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 372_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gemini-3.8-flash",
            capabilities: { limits: { max_context_window_tokens: 1_000_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
            supported_endpoints: ["/chat/completions"],
          },
        ] as unknown as NonNullable<typeof state.models>["data"],
      }
      writePeerMcpRuntimeFilesMock.mockRejectedValue(new Error("disk full"))
      const run = getRunFn()
      await expect(run({ args: { model: "cheap1m" } })).rejects.toThrow(ExitError)
      expect(spawnMock).not.toHaveBeenCalled()
      expect(fakeServer.close).toHaveBeenCalled()
      expect(stderrWriteMock).toHaveBeenCalledTimes(2)
      expect(String(stderrWriteMock.mock.calls[1][0])).toContain("Cheap1m profile wiring failed")
    })

    test("fast plus --no-codex-mcp is rejected before spawning", async () => {
      const run = getRunFn()
      await expect(run({ args: { model: "fast", "codex-mcp": false } })).rejects.toThrow(ExitError)
      expect(spawnMock).not.toHaveBeenCalled()
      expect(writePeerMcpRuntimeFilesMock).not.toHaveBeenCalled()
    })

    test("cheap1m plus --no-codex-mcp is rejected with the cheap1m-specific message", async () => {
      const run = getRunFn()
      await expect(run({ args: { model: "cheap1m", "codex-mcp": false } })).rejects.toThrow(ExitError)
      expect(spawnMock).not.toHaveBeenCalled()
      expect(writePeerMcpRuntimeFilesMock).not.toHaveBeenCalled()
      expect(stderrWriteMock).toHaveBeenCalledTimes(1)
      expect(String(stderrWriteMock.mock.calls[0][0]))
        .toContain("github-router claude -m cheap1m requires codex MCP wiring")
    })

    test("injectPeerMcpIntoMirror failure does not block claude launch", async () => {
      injectPeerMcpIntoMirrorMock.mockRejectedValue(new Error("permission denied"))
      const run = getRunFn()
      await run({ args: {} })

      // Whole codex-mcp block is wrapped in try/catch → spawn still happens.
      expect(spawnMock).toHaveBeenCalledTimes(1)
      const [, args] = spawnMock.mock.calls[0]
      expect(args).not.toContain("--mcp-config")
    })

    test("default env → --append-system-prompt is pushed AND both CLAUDE.md helpers are invoked", async () => {
      delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      const run = getRunFn()
      await run({ args: {} })

      const [, args] = spawnMock.mock.calls[0]
      const idx = args.indexOf("--append-system-prompt")
      expect(idx).toBeGreaterThanOrEqual(0)
      const snippet = args[idx + 1] as string
      // The operating-defaults directive leads the --append-system-prompt.
      expect(snippet).toContain("Operating defaults")
      // The system prompt carries only a compact SUMMARY to the inventory, not
      // the full snippet, so the ~1.1k-token inventory is not duplicated in context.
      expect(snippet).toContain("Peer review and advisor")
      expect(snippet).toContain("CLAUDE.md")
      expect(snippet).toContain("Injected capabilities")
      expect(snippet).not.toContain("ColBERT")

      // The full peer-MCP awareness snippet is appended to CLAUDE.md (the single
      // full copy the main agent and descendants both read); it is NOT copied
      // into the --append-system-prompt value. Default env has no --search,
      // so the snippet is lexical-only and never names semantic search.
      expect(appendPeerAwarenessToMirroredClaudeMdMock).toHaveBeenCalledTimes(1)
      const [appendedSnippet] = appendPeerAwarenessToMirroredClaudeMdMock
        .mock.calls[0]
      expect(appendedSnippet).toContain("Peer review and advisor")
      expect(appendedSnippet).toContain("mcp__search__code")
      expect(appendedSnippet).not.toContain("ColBERT")
      expect(snippet).not.toContain(appendedSnippet as string)

      // The style-directive + operating-defaults prepends at the top of CLAUDE.md.
      expect(prependStyleDirectiveToMirroredClaudeMdMock).toHaveBeenCalledTimes(1)
      expect(prependOperatingDefaultsToMirroredClaudeMdMock).toHaveBeenCalledTimes(1)
    })

    test("--search → appended awareness snippet is semantic-first (ColBERT)", async () => {
      delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      semanticSearchOptedInImpl = true
      const run = getRunFn()
      await run({ args: {} })

      expect(appendPeerAwarenessToMirroredClaudeMdMock).toHaveBeenCalledTimes(1)
      const [appendedSnippet] = appendPeerAwarenessToMirroredClaudeMdMock
        .mock.calls[0]
      expect(appendedSnippet).toContain("Peer review and advisor")
      expect(appendedSnippet).toContain("ColBERT")
    })

    test("--append-system-prompt is pushed exactly once (no accidental double-injection)", async () => {
      delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      const run = getRunFn()
      await run({ args: {} })

      const [, args] = spawnMock.mock.calls[0]
      const occurrences = (args as Array<string>).filter(
        (a) => a === "--append-system-prompt",
      ).length
      expect(occurrences).toBe(1)
    })

    test("GH_ROUTER_PEER_AWARENESS=0 is a no-op (flag was dropped) — --append-system-prompt still pushed", async () => {
      // Per peer-review #8 and the plan: the GH_ROUTER_PEER_AWARENESS
      // flag was removed; the snippet is now default-on across both
      // surfaces. Existing shell exports become silent no-ops. This
      // test guards against accidental re-introduction of the gate.
      mockProcessEnv.GH_ROUTER_PEER_AWARENESS = "0"
      try {
        const run = getRunFn()
        await run({ args: {} })
        const [, args] = spawnMock.mock.calls[0]
        expect(args).toContain("--append-system-prompt")
        expect(
          appendPeerAwarenessToMirroredClaudeMdMock,
        ).toHaveBeenCalledTimes(1)
      } finally {
        delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      }
    })

    test("GH_ROUTER_PEER_AWARENESS='' (empty string) is also a no-op", async () => {
      // Edge case per peer-review S5 — empty-string opt-out parsing
      // was a common bug surface in the old flag. Verify the
      // post-deletion behaviour is uniform across falsy values.
      mockProcessEnv.GH_ROUTER_PEER_AWARENESS = ""
      try {
        const run = getRunFn()
        await run({ args: {} })
        const [, args] = spawnMock.mock.calls[0]
        expect(args).toContain("--append-system-prompt")
        expect(
          appendPeerAwarenessToMirroredClaudeMdMock,
        ).toHaveBeenCalledTimes(1)
      } finally {
        delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      }
    })

    test("GH_ROUTER_PEER_AWARENESS=FALSE is also a no-op", async () => {
      mockProcessEnv.GH_ROUTER_PEER_AWARENESS = "FALSE"
      try {
        const run = getRunFn()
        await run({ args: {} })
        const [, args] = spawnMock.mock.calls[0]
        expect(args).toContain("--append-system-prompt")
        expect(
          appendPeerAwarenessToMirroredClaudeMdMock,
        ).toHaveBeenCalledTimes(1)
      } finally {
        delete mockProcessEnv.GH_ROUTER_PEER_AWARENESS
      }
    })

    test("CLAUDE.md append failure does not block claude launch (warn-and-continue)", async () => {
      // Descendant-reach is enhancement, not a launch-blocker. The
      // main agent still has --append-system-prompt, so a CLAUDE.md
      // write failure should not surface as an error to the user.
      appendPeerAwarenessToMirroredClaudeMdMock.mockRejectedValue(
        new Error("disk full"),
      )
      const run = getRunFn()
      await run({ args: {} })

      expect(spawnMock).toHaveBeenCalledTimes(1)
      const [, args] = spawnMock.mock.calls[0]
      // --append-system-prompt was still pushed for the main agent.
      expect(args).toContain("--append-system-prompt")
    })

    test("`-m max` configures max profile runtime options, groups, and fail-closed cleanup", async () => {
      state.models = {
        object: "list",
        data: [
          {
            id: "gpt-5.6-sol",
            capabilities: { limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 900_000, max_output_tokens: 32_000 }, supports: { tool_calls: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gpt-6-luna",
            capabilities: { limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 900_000, max_output_tokens: 32_000 }, supports: { tool_calls: true, reasoning_effort: ["high", "max"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "claude-opus-5.5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000, max_output_tokens: 32_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high"] } },
            supported_endpoints: ["/v1/messages"],
          },
          {
            id: "grok-4.6",
            capabilities: { limits: { max_prompt_tokens: 372_000, max_output_tokens: 16_000 }, supports: { tool_calls: true, reasoning_effort: ["medium"] } },
            supported_endpoints: ["/responses"],
          },
          {
            id: "gemini-3.8-flash",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 900_000, max_output_tokens: 32_000 }, supports: { tool_calls: true, reasoning_effort: ["medium", "high"] } },
            supported_endpoints: ["/chat/completions"],
          },
          {
            id: "claude-sonnet-5",
            capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000, max_output_tokens: 32_000 }, supports: { tool_calls: true, adaptive_thinking: true, reasoning_effort: ["high", "xhigh", "max"] } },
            supported_endpoints: ["/v1/messages"],
          },
        ] as unknown as NonNullable<typeof state.models>["data"],
      }
      resolveGroupKeysFromMirrorMock.mockResolvedValue({
        keys: { peers: "peers", search: "search" },
        skipped: [],
      })

      const run = getRunFn()
      await run({ args: { model: "max" } })

      expect(writePeerMcpRuntimeFilesMock).toHaveBeenCalledTimes(1)
      const [, opts] = writePeerMcpRuntimeFilesMock.mock.calls[0]
      expect(opts.maxProfile).toBe(true)
      expect(opts.workerToolsAvailable).toBe(false)
      expect(opts.maxImplementerModel).toBe("gemini-3.8-flash")
      expect(opts.maxPlanModel).toBe("gpt-5.6-sol")
      expect(opts.maxReviewerModel).toBe("claude-sonnet-5")
      expect(opts.maxReviewerEffort).toBe("xhigh")
      expect(buildMaxDispatchGuardHookCommandMock).toHaveBeenCalledWith(
        expect.anything(),
        { reviewerModel: "claude-sonnet-5", reviewerEffort: "xhigh" },
      )
      expect(opts.maxPeerModels).toEqual(expect.objectContaining({
        sol: "gpt-5.6-sol",
        codex: undefined,
        sonnet: "claude-sonnet-5",
        opus: "claude-opus-5.5",
        gemini: "gemini-3.8-flash",
      }))
      expect(injectModelPickerSettingsFileMock).toHaveBeenCalledWith(
        expect.stringContaining("settings.json"),
        "max",
      )
    })

    test("gemini availability is probed against state.models catalog", async () => {
      state.models = {
        data: [
          { id: "gemini-3.1-pro-preview" },
          { id: "claude-opus-4.7" },
        ] as unknown as NonNullable<typeof state.models>["data"],
        object: "list",
      }
      try {
        const run = getRunFn()
        await run({ args: {} })
        const writeArgs = writePeerMcpRuntimeFilesMock.mock.calls[0][1]
        expect(writeArgs.geminiAvailable).toBe(true)
      } finally {
        state.models = undefined
      }
    })

    test("gemini absent from catalog → geminiAvailable=false", async () => {
      state.models = {
        data: [
          { id: "gpt-5.5" },
          { id: "claude-opus-4.7" },
        ] as unknown as NonNullable<typeof state.models>["data"],
        object: "list",
      }
      try {
        const run = getRunFn()
        await run({ args: {} })
        const writeArgs = writePeerMcpRuntimeFilesMock.mock.calls[0][1]
        expect(writeArgs.geminiAvailable).toBe(false)
      } finally {
        state.models = undefined
      }
    })
  })
})

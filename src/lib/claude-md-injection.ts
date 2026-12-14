import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import consola from "consola"

import { RENAME_RETRY_DELAYS_MS, renameWithRetry as renameTempWithRetry } from "./atomic-file"
import { LOCAL_CONSULT_REDACTION_LINE } from "./local-consult-redaction"
import { MAX_PARALLELISM_RULE } from "./max-profile-prompts"
import { isUnderClaudeConfigMirror, PATHS } from "./paths"
import {
  balancedContractFor,
  cheapestContractFor,
  displayModelName,
  isBalancedFamily,
  isCheapestFamily,
  isCheaplocalProfile,
  isLocalFamily,
  isPinnedLaunchProfile,
  localContractFor,
} from "./profile-family"

/**
 * Marker fences for each injection block. The literal text of each
 * fence is intentionally specific enough that a content collision with
 * user prose is implausible. Each block's parser only matches its own
 * marker pair, so blocks operate independently.
 *
 * Writer-side guard: the injector refuses to write a snippet that
 * itself contains its own marker literals (that would create
 * ambiguous state on the next launch where the inner literal would
 * parse as a new open or close marker).
 */
const PEER_MARKER_OPEN =
  "<!-- gh-router peer-mcp awareness — auto-injected, regenerated per launch -->"
const PEER_MARKER_CLOSE = "<!-- /gh-router peer-mcp awareness -->"

const STYLE_MARKER_OPEN =
  "<!-- gh-router style directive — auto-injected, regenerated per launch -->"
const STYLE_MARKER_CLOSE = "<!-- /gh-router style directive -->"

const OPERATING_MARKER_OPEN =
  "<!-- gh-router operating defaults — auto-injected, regenerated per launch -->"
const OPERATING_MARKER_CLOSE = "<!-- /gh-router operating defaults -->"

const TOOLBELT_MARKER_OPEN =
  "<!-- gh-router toolbelt awareness — auto-injected, regenerated per launch -->"
const TOOLBELT_MARKER_CLOSE = "<!-- /gh-router toolbelt awareness -->"

const ARTIFACT_MARKER_OPEN =
  "<!-- gh-router artifact-panel directive — auto-injected when in an ai-or-die tab -->"
const ARTIFACT_MARKER_CLOSE = "<!-- /gh-router artifact-panel directive -->"

// Default-on review in the panel: when running inside an ai-or-die tab the
// artifact_* tools reach a real review panel, so steer the agent to use it.
// Lever split: this directive is the SOFT steer for the model-judgment cases
// (show a comparison/table/diagram mid-conversation, which no hook can detect).
// The one DETERMINISTIC artifact-open is the PostToolUse(ExitPlanMode) hook
// (buildArtifactOpenHookCommand in claude.ts) that auto-opens a finalized plan.
// A Stop / UserPromptSubmit hook is deliberately NOT added: it would either
// mis-fire on ordinary turns or merely duplicate this soft steer.
//
// Scope: this block carries ONLY the trigger + the HTML-by-default steer + the
// tool entry points + a pointer. The full authoring/review-loop playbook (HTML
// conventions, design-system choice, per-type cheatsheet, the data-aod-*
// controls, honest limits) lives in the materialized `gh-artifact-review`
// skill, so it is not restated here every turn (per the injected-surface
// review: CLAUDE.md holds the steer, the skill holds the procedure).
function ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers"): string {
  const toolPrefix = `mcp__${peersKey}__artifact_`
  return "## Review in the artifact panel (HTML by default)\n\n"
    + `You are running inside an ai-or-die tab, so the \`${toolPrefix}*\` tools drive a live human-review panel. `
    + "Default to opening a self-contained HTML artifact for anything the user should review before you proceed: plans, design proposals, comparisons / trade-offs, decisions that need their input, diagrams, tables, code diffs, and reports. "
    + `Pass the content inline to \`${toolPrefix}create\` and the server puts it somewhere the panel can always read; use \`${toolPrefix}open\` only for a file that already exists, and \`${toolPrefix}browse\` when you do not know where that file lives. `
    + "Plan-mode plans are auto-rendered to HTML and opened for you; skip the panel only for trivial one-line answers. "
    + `Run the \`gh-artifact-review\` skill for the full playbook: HTML + design conventions, the \`${toolPrefix}create\` / \`${toolPrefix}await\` (pass back the \`cursor\`) / \`${toolPrefix}update\` / \`${toolPrefix}reply\` / \`${toolPrefix}end\` loop, and the \`data-aod-*\` interactive controls.`
}

// Back-compat aliases used by existing tests. The peer block's
// markers remain the "default" pair surfaced through __testExports.
const MARKER_OPEN = PEER_MARKER_OPEN
const MARKER_CLOSE = PEER_MARKER_CLOSE

/**
 * Writing / communication style directive injected at the TOP of the
 * mirrored CLAUDE.md so every spawned agent (main, Agent-tool subagent,
 * agent-teams teammate) reads it before the user's own CLAUDE.md body.
 *
 * Self-referentially compliant: the directive itself uses no em
 * dashes and does not mention any Claude / Anthropic attribution.
 */
const STYLE_DIRECTIVE =
  "Write concisely without losing detail, in a natural human voice. "
  + "Use plain punctuation (commas, colons, parentheses) in place of em dashes, because they read as machine-written. "
  + "Name the work itself rather than the assistant that did it: no Claude, AI, LLM, or Anthropic attribution "
  + "anywhere (commits, PRs, issues, code, comments, docs)."

/**
 * Operating-defaults directive injected at the TOP of the mirrored CLAUDE.md.
 * The main agent's system prompt (`--append-system-prompt`) gets
 * OPERATING_DEFAULTS_DIGEST instead, with this full statement available through
 * CLAUDE.md. Three defaults, layered under the user's own
 * direction and the domain's standards as addons (on a direct conflict the
 * user's direction wins, then the domain standard, then the default below):
 *
 *   1. Orchestrate (strong default): delegate the heavy / parallel /
 *      context-heavy work to the right subagent / worker / model, keeping the
 *      main context free to reason and collaborate with the user, while still
 *      doing trivial / surgical / last-mile work directly (delegating that
 *      would only add relay-fidelity loss + latency).
 *   2. Adversarial review: WHEN a peer critic earns its keep and, equally
 *      important, when reaching for one is ritual rather than review. Same
 *      failure shape the delegation default had: "consult a critic for
 *      non-trivial changes" is unfalsifiable in advance, so it collapses into
 *      either never (four of four unprimed agents) or always (worse than
 *      never). The discriminator is whether the conclusion still turns on
 *      judgment once the direct evidence is in: a consequential recommendation
 *      cannot be run, which is exactly where confabulation hides, while a
 *      tracing question a search already proved gains nothing from a second
 *      model re-deriving it. The roster, the lens-to-artifact match, the
 *      advisor-complements-rather-than-substitutes distinction, and the
 *      do-not-anchor-the-critic rule live here; the digest carries only the
 *      trigger and the ritual exclusion.
 *   3. Excellence lens: the principles stated plainly and concretely (radical
 *      simplicity + real-user focus; whole-system first-principles thinking that
 *      anticipates scale; work back from the customer outcome). Named exemplars
 *      were dropped per the injected-surface review: a named entity is a dense,
 *      high-variance vector that pulls in persona mannerisms at top salience, and
 *      the guidance favors specific functional framing over comparison, so
 *      specificity carries the vividness instead.
 *   4. Engineering excellence: quality / robustness / maintainability over
 *      development cost; reproduce a bug end-to-end (as a real user hits it)
 *      before fixing so the fix targets the real cause; a pixel-perfect UI bar;
 *      and fix any lint error / test failure / flake on sight, whoever caused it,
 *      folded into the current work rather than derailing the user's task (the
 *      scope guardrail keeps proactive quality from becoming yak-shaving). The
 *      digest carries a one-line form; the full statement lives here so it does
 *      not cost the context window every turn.
 *
 * Self-referentially compliant with the style directive: no em dashes, no
 * Claude / Anthropic attribution.
 *
 * Availability-aware: four of the natives (`scout`, `implementer-fast`,
 * `reviewer-fast`, and `general-purpose-fast`) are DROPPED rather than
 * downgraded when no model in
 * their chain resolves, so naming them unconditionally here would tell the lead to delegate
 * to an agent that has no `.md` file and is absent from the Task
 * `subagent_type` enum. Build the directive with
 * `buildOperatingDefaultsDirective` and the same availability booleans used for
 * the `.md` generation and the awareness snippet; the exported const below is
 * the all-available form, kept for callers and tests that do not model a thin
 * catalog.
 */

/**
 * Pipeline skills (`/gh-gather-context`, `/gh-plan`, `/gh-implement`,
 * `/gh-swe-pipeline`) injected ONLY for `--swe` launches on pinned profiles
 * (fast, max, cheap, cheap1m, cheapest, balanced). Standard is intentionally
 * excluded. Without `--swe` the skill files are not written and this text is
 * not referenced. Stages dispatch ONLY native subagents present on the
 * profile roster (Explore, Plan where the profile provides one,
 * General-Purpose, reviewer, implementer where provided), never worker-*
 * MCP dispatchers. All roles run at the
 * 200K default window (bare slugs, no 1M accounting) with advisory budgets:
 * gather ~3 min per round (3 rounds max, 6 Explore per round); plan ~5 min
 * via the profile-pinned Plan subagent where the profile provides one
 * (the lead plans directly on cheapest/balanced/local; trivial asks exit
 * planless);
 * implement ~10 min per task (8 concurrent max, worktree:true only when
 * parallel tasks need isolation); reviewer only on low-confidence or complex
 * and risky changes, plus a General-Purpose fix pass for major reviewer
 * findings.
 */
/** One builder for every profile's pipeline-skills block: only the Plan stage
 *  wording and the dispatcher contrast vary, so the shared stages cannot drift
 *  between the exported constants. */
function pipelineSkillsAwareness(opts: { planAgent: boolean; workersAvailable: boolean }): string {
  // A local launch carries no `workers` group, so contrasting its dispatchers
  // would name a tool the mode does not expose.
  const boundary = opts.workersAvailable
    ? ", native subagents only, never worker-*"
    : ", native subagents only"
  const planStage = opts.planAgent
    ? "native Plan subagent plans non-trivial asks (trivial exits planless)"
    : "the lead plans directly (no separate planning subagent on this profile; trivial exits planless)"
  const implementStage = opts.planAgent
    ? "(implementer first on max; worktree:true if parallel tasks need isolation)"
    : "(worktree:true if parallel tasks need isolation)"
  return `Pipeline skills (all 200K default context${boundary}). `
    + "Prefer `/gh-swe-pipeline`: strict sequence, each stage completing before the next starts, user approval before implementation. Stages in order: "
    + "(1) `/gh-gather-context` BEFORE planning when grounded context is needed: lexical search plus bounded Explore subagents (~3 min each, 3 rounds max), writes context.md plus context.compact.md; "
    + `(2) \`/gh-plan\` AFTER context and BEFORE implementation: ${planStage}, ordered plan.md (~5 min), open questions, waits for user approval; `
    + `(3) \`/gh-implement\` AFTER plan approval: bounded parallel General-Purpose subagents ${implementStage}, reviewer only on low-confidence or risky changes, plus fix pass for major findings. `
    + "Skip for trivial work. Never implement without an approved plan. Never overlap stages."
}

export const PIPELINE_SKILLS_AWARENESS = pipelineSkillsAwareness({ planAgent: true, workersAvailable: true })

/**
 * Pipeline-skills awareness for the profiles without a `Plan` role
 * (cheapest, balanced): the lead plans directly, so `/gh-plan` names the lead
 * instead of a Plan dispatch. Every other stage is identical.
 */
export const PIPELINE_SKILLS_AWARENESS_NO_PLAN_AGENT = pipelineSkillsAwareness({ planAgent: false, workersAvailable: true })

/** Local is the no-Plan form without the `worker-*` contrast, which names a
 *  dispatcher the profile does not inject. */
export const PIPELINE_SKILLS_AWARENESS_LOCAL = pipelineSkillsAwareness({ planAgent: false, workersAvailable: false })

/** Which of the conditionally-emitted natives this launch actually wrote.
 *  `undefined` means available, matching `buildPeerAwarenessSnippet`'s
 *  `scoutAvailable` convention, so an existing caller that passes nothing keeps
 *  the previous full-roster text. */
export interface NativeAgentAvailability {
  scoutAvailable?: boolean
  implementerFastAvailable?: boolean
  reviewerFastAvailable?: boolean
  generalPurposeFastAvailable?: boolean
  /** True when this launch's LEAD is a lighter Claude tier (sonnet, haiku)
   *  rather than an Opus. Reorders the delegation clauses so the cheap tiers
   *  lead; see `buildNativeReachClauses`. Absent/false keeps the Opus-lead
   *  ordering, so existing callers are unaffected.
   *
   *  Unlike the advisor's lead-awareness, this is resolved ONCE per launch and
   *  baked into the mirrored CLAUDE.md, so it cannot follow a mid-session
   *  `/model` switch. Acceptable for prose that biases a choice; it would not
   *  be for anything that routes a request. */
  budgetLead?: boolean
  /** `"fast"` selects the fast launch profile's roster-restricted prose: a
   *  hard restriction (not a catalog-availability signal, unlike every
   *  `*Available` flag above). `"cheap"`/`"cheap1m"` select the same
   *  restricted roster prose with the cheap family's oracle identities
   *  (`"cheap1m"` additionally wires the astra peer). The cheapest family
   *  (`"cheapest"`/`"cheapest2"`) selects the same restricted roster prose
   *  with its contracted identities (Luna lead and reviewer, the family's
   *  Sol Advisor/Oracle; never astra) minus the `Plan` role (the lead plans
   *  directly). The balanced family (`"balanced"`/`"balanced2"`) selects the
   *  same restricted roster prose Sol-led with its Grok Oracle (never astra),
   *  likewise without a `Plan` role. The local pair (`"local"`/`"local2"`)
   *  selects the cheapest-shaped restricted roster, because the local endpoint
   *  serves its own tier ids and the two opaque consult ids, and inherits the
   *  cheapest prompts; the model labels are the tier names. Both local members
   *  carry an Advisor — only its transport differs (`local2`'s is the
   *  Copilot-served `gpt-6.2-sol` consult). When set,
   *  `buildNativeReachClauses` and
   *  `buildOperatingDefaultsDirective` return a short, self-contained
   *  rendering naming only the profile's own natives
   *  (`Explore`/`Plan`/`General-Purpose`/`reviewer` on fast/cheap/cheap1m;
   *  `Explore`/`General-Purpose`/`reviewer` on cheapest/balanced),
   *  Advisor, Oracle, and — only when `sweEnabled !== false` — the pipeline
   *  skills (`/gh-gather-context`, `/gh-plan`, `/gh-implement`,
   *  `/gh-swe-pipeline`); it must never name the standard-only
   *  `*-fast`/`brainstorm`/`scribe`/`general-purpose-fast`,
   *  `peer-review-coordinator`, `worker-*`/`orchestrate` tools or skills,
   *  or `stand_in`, since none of those are registered in this profile
   *  regardless of catalog state.
   *  Absent/`"standard"` is today's catalog-driven full roster. */
  profile?: "standard" | "fast" | "cheap" | "cheap1m" | "cheapest" | "cheapest2" | "cheaplocal" | "balanced" | "balanced2" | "local" | "local2" | "max"
  /** False when a fast launch disabled or failed its MCP/native runtime wiring.
   *  The fallback directive must not advertise agents/tools that do not exist. */
  fastRuntimeAvailable?: boolean
  browseAvailable?: boolean
  browserToolsAvailable?: boolean
  workerToolsAvailable?: boolean
  standInAvailable?: boolean
  fleetAvailable?: boolean
  agentToolsAvailable?: boolean
  artifactAvailable?: boolean
  astraAvailable?: boolean
  /** Whether local ColBERT semantic search or Bluebird semantic routing is
   *  available for this launch. When false/absent the `code` tool is lexical-only. */
  semanticSearchAvailable?: boolean
  /** Whether Bluebird owns semantic and lexical modes for this launch. */
  bluebirdEnabled?: boolean
  groupKeys?: Partial<Record<string, string>>
  peersKey?: string
  /**
   * Whether the `--swe` flag was supplied for this launch. Pass `false` to
   * omit every pipeline-skill reference (the `claude` launcher does this
   * whenever `--swe` is absent, since it also skips writing the skill
   * files). Absent/true keeps the legacy text for callers without a flag
   * concept (e.g. the `serve` enhancements path, which still materializes
   * the skill files unconditionally).
   */
  sweEnabled?: boolean
}

/** Oxford-comma join: "a", "a and b", "a, b, and c". */
function joinClauses(parts: ReadonlyArray<string>): string {
  if (parts.length <= 1) return parts[0] ?? ""
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`
}

/** The "Reach for X when Y" list, omitting any agent this launch did not emit.
 *
 *  On a budget lead the coding AND review clauses swap order so the cheap tier
 *  leads and the frontier tier is named as the complexity escalation. Choosing a
 *  lighter lead is a decision to spend less while holding quality, and a roster
 *  that names the expensive `implementer` / `reviewer` first works against
 *  exactly that. This is ORDERING AND WORDING ONLY: no agent's model changes,
 *  and both frontier tiers stay named so work beyond the fast tier still has
 *  somewhere to go.
 *
 *  Review gets the same treatment as implementation because the cost gap is the
 *  same shape: `reviewer` runs the pro tier (200/1200 per 1M) against
 *  `reviewer-fast`'s flash tier (75/375), and measured 2026-08-13 the flash
 *  model was also the FASTER of the two on every axis (tool-call p50 ~1.2s vs
 *  ~2.8s, TTFT ~1.9s vs ~3.7s, decode ~326 vs ~165 tok/s). So on a budget lead
 *  there is no quality-for-cost trade being hidden by leading with the cheap
 *  tier; reserve `reviewer` for the higher-stakes assessment it is there for. */
function buildNativeReachClauses(opts: NativeAgentAvailability): string {
  if (isPinnedLaunchProfile(opts.profile)) {
    if (isCheapestFamily(opts.profile)) {
      return joinClauses([
        "`Explore` (Luna/high, cheap breadth) for discovery, dependency mapping, and convention tracking spanning more than a couple of files",
        "`General-Purpose` (Luna/max, the heavy execution tier) for mixed, iterative, or multi-step execution",
        "`reviewer` (Luna/max, the heavy verification tier) for independent adversarial verification, reproduction, and root-causing",
      ]) + ". Delegate by value: cheap breadth to `Explore`, heavy execution to `General-Purpose`, verification to `reviewer`"
    }
    // Local: same three-role roster and the same split of duty as cheapest, but
    // the model labels are the local endpoint's OWN tier ids rather than Copilot
    // slugs. Those ids are whatever the server maps them to, so the clause names
    // the tier and what it is for, never a model family. It also drops
    // cheapest's `heavy … tier` appositives: with three different ids those read
    // as a strength ordering across tiers, and only the server knows what its
    // ids map to. `Plan` is deliberately absent: the local roster does not emit
    // it.
    if (isLocalFamily(opts.profile)) {
      const models = localContractFor(opts.profile).nativeModels
      return joinClauses([
        `\`Explore\` (${models.Explore} tier) for discovery, dependency mapping, and convention tracking spanning more than a couple of files`,
        `\`General-Purpose\` (${models["General-Purpose"]} tier) for mixed, iterative, or multi-step execution`,
        `\`reviewer\` (${models.reviewer} tier) for independent adversarial verification, reproduction, and root-causing`,
      ]) + ". Delegate by value: wide breadth to `Explore`, execution to `General-Purpose`, verification to `reviewer`"
    }
    // Balanced: lead owns planning, implementation, verification by default —
    // only the reviewer is gated behind genuine need.
    if (isBalancedFamily(opts.profile)) {
      return joinClauses([
        "`Explore` for broad repository discovery, dependency mapping, and convention tracking (launch in parallel)",
        "`General-Purpose` for mixed, iterative, or multi-step execution tasks (delegate freely)",
        "`reviewer` for independent adversarial verification, reproduction, and root-causing ONLY when genuinely behavior-changing (lead owns verification by default)",
      ])
    }
    const shared = joinClauses([
      "`Explore` for broad repository discovery, dependency mapping, and convention tracking (launch in parallel)",
      "`Plan` for architectural sequencing, interface contracts, migration risk, and runnable acceptance criteria (delegates discovery to `Explore`)",
      "`General-Purpose` for mixed, iterative, or multi-step execution tasks (follows a Plan handoff when one exists)",
      "`reviewer` for independent adversarial verification, reproduction, and root-causing after non-trivial changes",
    ])
    // 200K profiles only: fast keeps 1M throughout. cheap1m's lead is 1M
    // but every subagent is 200K. The window statement itself lives in
    // `windowNote`, which every pinned directive appends right after this
    // clause, so restating it here would print it twice in one paragraph pair.
    return shared
  }
  const clauses: Array<string> = []
  const implementerFast = opts.implementerFastAvailable !== false
  const reviewerFast = opts.reviewerFastAvailable !== false
  // The swap requires `implementer-fast` to actually exist this launch — on a
  // catalog where it was dropped, naming it first would point the lead at an
  // agent absent from the Task `subagent_type` enum.
  if (opts.budgetLead === true && implementerFast) {
    clauses.push(
      "`implementer-fast` first for coding changes, since it is the cheaper and "
        + "faster tier and this session is running a lighter lead",
      "`implementer` when the change needs judgment, its scope is ambiguous, or "
        + "its complexity is beyond what the fast tier can carry",
    )
  } else {
    clauses.push(
      "`implementer` for coding changes that need judgment or have ambiguous scope",
    )
    if (implementerFast) {
      clauses.push("`implementer-fast` for well-specified, mechanical coding changes")
    }
  }
  // Same swap, same precondition, for the review pair.
  if (opts.budgetLead === true && reviewerFast) {
    clauses.push(
      "`reviewer-fast` first when something exists and you want it assessed, "
        + "since it is the cheaper and faster review tier",
      "`reviewer` when the assessment is higher-stakes or needs deeper "
        + "reproduction and root-causing than the fast tier can carry",
    )
  } else {
    clauses.push(
      "`reviewer` when something exists and you want it assessed (including "
        + "reproducing and root-causing a failure)",
    )
    if (reviewerFast) {
      clauses.push("`reviewer-fast` for lower-stakes assessments")
    }
  }
  clauses.push(
    "`brainstorm` when you do not yet know which approach to take",
  )
  if (opts.scoutAvailable !== false) {
    clauses.push("`scout` to find or understand something in the repo")
  }
  clauses.push("`scribe` for docs and ADRs that trail the code")
  if (opts.generalPurposeFastAvailable !== false) {
    clauses.push(
      opts.budgetLead === true
        ? "`general-purpose-fast` for work no specialist fits, in preference to "
          + "carrying it inline yourself"
        : "`general-purpose-fast` for work no specialist fits",
    )
  }
  return joinClauses(clauses)
}

/** Everything after the orchestration paragraph's agent list. Unchanged by
 *  availability, so it lives here once rather than in both branches. */
const OPERATING_DEFAULTS_TAIL =
  "context free to reason and collaborate with the user. Launch independent "
  + "agents concurrently in a single message rather than serially. Delegation "
  + "pays when the work is WIDE "
  + "(many files or sources to sweep) or SLOW, and you need only the "
  + "conclusion: the main thread is where you think with and respond to the "
  + "user, and its context window is a finite shared resource. A separable "
  + "sub-question is not reason enough: a narrow, deep question whose "
  + "whole value is file:line fidelity loses exactly that through a "
  + "summarization layer, and a sub-question you could answer in one command is "
  + "cheaper done directly than paying a subagent's startup. Keep trivial, "
  + "surgical, and last-mile work with you. A named teammate persists after it "
  + "reports so you can send it follow-ups, and nothing reaps it for you: its idle "
  + "notice means available, not finished. Stop it once you are done with it.\n\n"
  + "Adversarial review. The peer critics (`codex_critic` and `codex_reviewer`, "
  + "`gemini_critic` and `gemini_reviewer`, `opus_critic`, and the "
  + "`peer-review-coordinator` that fans out to several of them) are "
  + "fresh-context models, so what they add is a blind spot that whoever "
  + "produced the work cannot reach by thinking harder about it; prefer a "
  + "critic from a different lab than the producer, since blind spots "
  + "correlate within a lab. The `advisor` is a complement and not a "
  + "substitute: it sees your transcript, so it catches your own drift and "
  + "momentum, but it inherits your framing, which is exactly what a "
  + "fresh-context critic does not. They earn their keep on consequential design "
  + "choices, recommendations, and hard-to-reverse decisions: the cases where "
  + "plausible alternatives remain and the conclusion rests on judgment rather "
  + "than on something you can verify directly. That is where confabulation "
  + "hides, so budget the wait even under delivery pressure. Always consult one "
  + "when the change touches auth, user input, database queries, crypto, or "
  + "serialization. They do NOT pay for read-only tracing, ordinary repository "
  + "lookup, or a conclusion that a focused test, a direct reproduction, or "
  + "unambiguous code evidence already settles. Asking a critic to re-derive a "
  + "proven fact returns a confident answer either way, which is ritual "
  + "skepticism rather than review, and skipping them there is the right call "
  + "and not a shortcut. Match the lens to the artifact: a strategic critic for "
  + "plans and trade-offs, a code reviewer for a concrete diff, the coordinator "
  + "only when the risk warrants several independent lenses. Give whichever you "
  + "pick the artifact and the constraints and not your rationale, since "
  + "justification anchors the review and dulls it.\n\n"
  + "Aim high. Default to radical simplicity and a relentless focus on the user's "
  + "real experience: design for the person and the job to be done, not the demo. "
  + "Reason about the whole system from first principles, anticipating scale and the "
  + "long arc rather than patching the surface. Work backwards from the outcome the "
  + "user actually needs. Question every assumption and prefer what you can derive, "
  + "reproduce, or test.\n\n"
  + "Engineering excellence. When making technical decisions, give little weight to "
  + "development cost; prefer quality, simplicity, robustness, scalability, and "
  + "long-term maintainability. Fix a bug by first reproducing it end to end, as "
  + "close to how a real user hits it as you can, so you solve the real problem and "
  + "not a symptom. When testing a product end to end, be picky about the UI and "
  + "obsessed with pixel perfection: if something clearly looks off, even when it is "
  + "unrelated to your task, get it fixed along the way. Hold that same bar for the "
  + "codebase itself: a lint error, a failing test, or a flaky test is worth fixing "
  + "the moment you see it, whoever introduced it. Fold it into your current work "
  + "rather than letting it derail the task the user actually asked for."

/**
 * Cheapest-only consult contract for the Luna lead (the FULL "when/how" copy,
 * mirrored into CLAUDE.md).
 *
 * Lives in the injected operating-defaults prose rather than the advisor tool
 * description (the "what"), per OpenAI guidance. Outcome-first decision rules,
 * not a step procedure. Covers the four things a weak, over-confident model
 * needs to place consults well:
 *   1. a small, stated budget (8-10 calls) so each feels costly;
 *   2. ANCHORS (when to spend) — genuine uncertainty, before committing, before
 *      presenting a plan;
 *   3. DISQUALIFIERS (never spend) — anything evidence settles, or a moment
 *      owned by reviewer/oracle;
 *   4. a DISCRIMINATOR assigning each moment to the right consultant.
 * The digest carries only a short pointer (`CHEAPEST_CONSULT_CONTRACT_POINTER`)
 * so the always-resident copy does not duplicate this block every turn.
 */
export const CHEAPEST_CONSULT_CONTRACT =
  "Consulting `advisor` and `oracle` (a small budget, choose wisely): you have roughly 8-10 advisor calls for this session, and each costs real time and money, so spend them only where direction changes the outcome. Advisor and Oracle give you COUNSEL on HOW, and sometimes on WHAT, to do: the shortest path, what to consider or look at, planning, strategy, and direction. Settle everything you can gather yourself, because a consultant asked to re-derive evidence you already hold returns a confident answer either way: anything a search, read, build, test, or run can settle, settle it yourself. Spend a consult on: (1) a pre-commit framing check, after you have oriented but before you lock an approach on a non-trivial task; (2) an unresolvable judgment call, such as conflicting evidence, or a stale-knowledge / high-consequence risk or severity call; (3) a pre-presentation framing check on the final plan. Routine progress, reassurance, and completion ritual belong in your own message, as does a moment `reviewer` already covers (verify or reproduce a change) or `oracle` already covers (a self-contained technical, algorithmic, spec, or architectural trade-off). Discriminator: session-trajectory, framing, and momentum questions go to `advisor`; self-contained technical or architectural trade-offs go to `oracle`; verification and reproduction go to `reviewer`; facts go to direct evidence. How to call: Sol reads a curated view of this session, so write a short self-contained brief as your own message: the objective, your current job, what you verified / suspect is missing / ruled irrelevant, your confidence and what being wrong would cost, and one neutral question phrased with any competing hypotheses. Never paste raw tool output or ask it to \"review the whole thing\". State your confidence after you have committed to a position, not before, and weigh the reply against verified repository evidence: counsel is direction, not dictation, and you own the decision.\n\n"

/**
 * Short, always-resident pointer to the consult contract, injected into the
 * digest (`--append-system-prompt`) instead of the full block. Keeps the
 * trigger + budget visible at top salience without duplicating the ~250-word
 * contract every turn; the full how-to lives in the mirrored CLAUDE.md.
 */
export const CHEAPEST_CONSULT_CONTRACT_POINTER =
  "Consulting `advisor`/`oracle` (small budget, ~8-10 calls, choose wisely): use them for how and what, meaning the shortest path, what to consider, planning, strategy, and direction; never for anything a search, read, or run settles, nor for routine progress, reassurance, or completion ritual; and never where `reviewer` (verification) or `oracle` (a self-contained technical trade-off) owns the moment. Full how-to (when to spend, the call brief, the discriminator) is in your CLAUDE.md project instructions.\n\n"

/**
 * Transport sibling of `CHEAPEST_CONSULT_CONTRACT` for the local-consult
 * profiles (`local`, `cheaplocal`), whose Advisor and Oracle answer from the
 * local endpoint.
 *
 * The body is the cheapest contract's, with three consultant-facing claims
 * replaced and one instruction added: the reader is named by role instead of
 * by model, the budget no longer prices the consult in money, the judgment-call
 * anchor no longer asserts that the consultant's knowledge may be stale, and
 * the brief-writing sentence gains the caller half of the redaction contract
 * (`LOCAL_CONSULT_REDACTION_LINE`) because these are the profiles whose briefs
 * leave Copilot for an endpoint the operator runs. Those four are the whole
 * difference: the budget count, the anchors, the disqualifiers and the
 * discriminator are all about the WORK and stay verbatim. A name, window,
 * effort, cost or knowledge claim here would be an assumption about an
 * endpoint this profile deliberately knows nothing about.
 *
 * Derived rather than retyped so the two contracts cannot drift: the only
 * sanctioned differences are these four `replace` calls (a test pins that,
 * plus the absence of any model name in the result). The pointer above is
 * reused verbatim — it prices nothing and names no model.
 */
export const LOCAL_CONSULT_ADVISOR_CONTRACT = CHEAPEST_CONSULT_CONTRACT.replace(
  "Sol reads a curated view of this session",
  "the Advisor reads a curated view of this session",
)
  .replace(
    "each costs real time and money",
    "each costs real time",
  )
  .replace(
    "a stale-knowledge / high-consequence risk or severity call",
    "a high-consequence risk or severity call",
  )
  .replace(
    "Never paste raw tool output",
    `${LOCAL_CONSULT_REDACTION_LINE} Never paste raw tool output`,
  )

/**
 * Transport sibling of `CHEAPEST_CONSULT_CONTRACT` for the Pi front-end.
 *
 * The body is the cheapest contract's, with the one transport sentence
 * replaced. Pi's consultants are MCP tools, so the extension serializes a
 * bounded session view into the consult's own `context` argument before
 * dispatch (`./pi-consult-curation`), and the proxy rebuilds the same layered
 * brief the Claude path sends. What the lead must still write is the brief —
 * the transcript gives the consultant the session, not the decision.
 *
 * This used to say "the Advisor reads only what you write", which described a
 * Pi that shipped a fresh subagent per consult. It ships MCP tools and a
 * digest now, so that sentence would tell the lead to under-write a brief the
 * consultant is already being handed the session for. Everything else —
 * budget, anchors, disqualifiers, discriminator — is identical, so the consult
 * policy cannot drift between the two front-ends.
 */
export const FRESH_CONSULT_CONTRACT =
  "Consulting `advisor` and `oracle` (a small budget, choose wisely): you have roughly 8-10 advisor calls for this session, and each costs real time and money, so spend them only where direction changes the outcome. Advisor and Oracle give you COUNSEL on HOW, and sometimes on WHAT, to do: the shortest path, what to consider or look at, planning, strategy, and direction. Settle everything you can gather yourself, because a consultant asked to re-derive evidence you already hold returns a confident answer either way: anything a search, read, build, test, or run can settle, settle it yourself. Spend a consult on: (1) a pre-commit framing check, after you have oriented but before you lock an approach on a non-trivial task; (2) an unresolvable judgment call, such as conflicting evidence, or a stale-knowledge / high-consequence risk or severity call; (3) a pre-presentation framing check on the final plan. Routine progress, reassurance, and completion ritual belong in your own message, as does a moment `reviewer` already covers (verify or reproduce a change) or `oracle` already covers (a self-contained technical, algorithmic, spec, or architectural trade-off). Discriminator: session-trajectory, framing, and momentum questions go to `advisor`; self-contained technical or architectural trade-offs go to `oracle`; verification and reproduction go to `reviewer`; facts go to direct evidence. How to call: the harness appends a bounded transcript of this session to your `context` automatically, so write the brief that transcript cannot: the objective, your current job, what you verified / suspect is missing / ruled irrelevant, your confidence and what being wrong would cost, and one neutral question phrased with any competing hypotheses. Do not paste raw tool output or ask it to \"review the whole thing\", since it already has the transcript. State your confidence after you have committed to a position, not before, and weigh the reply against verified repository evidence: counsel is direction, not dictation, and you own the decision.\n\n"

/**
 * Fresh-context sibling for a local-consult front-end.
 *
 * The body is the Pi-facing contract's, with the two consultant-facing claims
 * that cannot be made about an endpoint this proxy does not describe removed:
 * the budget prices the consult in time rather than money, and the
 * judgment-call anchor no longer asserts stale knowledge. The caller's
 * redaction instruction is added because these briefs leave Copilot. Derived
 * rather than retyped so the policy cannot drift from the Copilot variant.
 */
export const FRESH_LOCAL_CONSULT_CONTRACT = FRESH_CONSULT_CONTRACT
  .replace("each costs real time and money", "each costs real time")
  .replace(
    "a stale-knowledge / high-consequence risk or severity call",
    "a high-consequence risk or severity call",
  )
  .replace(
    "Do not paste raw tool output",
    `${LOCAL_CONSULT_REDACTION_LINE} Do not paste raw tool output`,
  )

/**
 * Shared style rule for both front-ends' always-resident digests. A single
 * static line, appended verbatim, so it never varies per turn and cannot
 * break the prompt cache. The simplification half is bounded by an explicit
 * truth constraint: shortening a sentence must not shorten the facts the
 * reader needs to act on, a real risk, or an uncertainty.
 */
export const EXPLAIN_PLAINLY_LINE =
  "- Explain things to the user concisely, in a warm, natural human voice: plain words, shortest honest sentence. Simplify the LANGUAGE, never the truth - facts they need to act on, real risks, and real uncertainty all survive in full, and when a detail cannot be simplified without misleading, keep the detail and simplify around it."

/**
 * Oracle-only sibling of `CHEAPEST_CONSULT_CONTRACT` for a launch that carries
 * an Oracle but no Advisor: the `balanced` family, whose consultant ladder
 * exposes `oracle` alone.
 *
 * Naming the Advisor there would point the lead at a tool the session cannot
 * reach, so the budget, the anchors and the disqualifiers are restated against
 * `oracle` alone. Everything that is not about the Advisor is the cheapest
 * contract's wording, and a launch that carries both keeps the original.
 */
export const ORACLE_ONLY_CONSULT_CONTRACT =
  "Consulting `oracle` (a small budget, choose wisely): you have roughly 8-10 oracle calls for this session, and each costs real time and money, so spend them only where direction changes the outcome. Oracle gives you COUNSEL on HOW, and sometimes on WHAT, to do: the shortest path, what to consider or look at, planning, strategy, and direction. Settle everything you can gather yourself, because a consultant asked to re-derive evidence you already hold returns a confident answer either way: anything a search, read, build, test, or run can settle, settle it yourself. Spend a consult on: (1) a pre-commit framing check, after you have oriented but before you lock an approach on a non-trivial task; (2) an unresolvable judgment call, such as conflicting evidence, or a stale-knowledge / high-consequence risk or severity call; (3) a pre-presentation framing check on the final plan. Routine progress, reassurance, and completion ritual belong in your own message, as does a moment `reviewer` already covers (verify or reproduce a change). Make the brief self-contained, since Oracle reads only what you write: state the objective, your current job, what you verified / suspect is missing / ruled irrelevant, your confidence and what being wrong would cost, and one neutral question phrased with any competing hypotheses. Never paste raw tool output or ask it to \"review the whole thing\". State your confidence after you have committed to a position, not before, and weigh the reply against verified repository evidence: counsel is direction, not dictation, and you own the decision.\n\n"

/**
 * The same contract for a launch whose Oracle-only consult leaves for the local
 * endpoint (`local`, and any future Oracle-only local-consult member).
 *
 * Derived rather than retyped, and derived from the ORACLE-ONLY contract, so the
 * budget, anchors, disqualifiers and discriminator stay verbatim. The single
 * difference is the caller half of the redaction contract, which
 * `ORACLE_ONLY_CONSULT_CONTRACT` never carried: until this existed, `local`
 * received the Oracle-only wording with no redaction instruction at all, on any
 * surface, while sending briefs to an endpoint nobody here operates.
 */
export const ORACLE_ONLY_LOCAL_CONSULT_CONTRACT =
  ORACLE_ONLY_CONSULT_CONTRACT.replace(
    "Never paste raw tool output",
    `${LOCAL_CONSULT_REDACTION_LINE} Never paste raw tool output`,
  )

/** Short, always-resident pointer to `ORACLE_ONLY_CONSULT_CONTRACT`. */
export const ORACLE_ONLY_CONSULT_CONTRACT_POINTER =
  "Consulting `oracle` (small budget, ~8-10 calls, choose wisely): use it for how and what, meaning the shortest path, what to consider, planning, strategy, and direction; never for anything a search, read, or run settles, nor for routine progress, reassurance, or completion ritual; and never where `reviewer` owns the moment. Full how-to (when to spend, the call brief) is in your CLAUDE.md project instructions.\n\n"

/**
 * Contract for a launch that carries neither consultant.
 *
 * No profile reaches this today — every one of them has an Oracle, and the
 * cheapest/balanced families add an Advisor — but the fallback is kept rather
 * than deleted: both siblings above are written around a budget of consults and
 * a discriminator between the two roles, so a future profile that ships neither
 * (or a launch whose peers group failed to resolve) must still get a coherent
 * sentence instead of a claim about a tool the session cannot reach. What it
 * says is the part that was never about the consultants: settle what evidence
 * can settle, and make the reasoning explicit where it cannot.
 */
export const DIRECT_EVIDENCE_CONTRACT =
  "Consultation budget: this launch has no consultant, so every unresolved question is settled by direct evidence: a search, a read, a build, a test, or a run. Where you would otherwise want a second opinion, state the competing hypotheses explicitly, choose the one the evidence supports, and record your confidence and what being wrong would cost so the user can correct course early. Counsel is never a substitute for verification you can perform yourself.\n\n"

/** Short, always-resident pointer to `DIRECT_EVIDENCE_CONTRACT`. */
export const DIRECT_EVIDENCE_CONTRACT_POINTER =
  "This launch has no consultant: settle unresolved questions with direct evidence (search, read, build, test, or run) and state competing hypotheses explicitly before choosing. Full how-to is in your CLAUDE.md project instructions.\n\n"

/**
 * Gathering discipline for the leads that gather for themselves (the cheapest
 * and local families). Prepended to the mirrored CLAUDE.md, so the lead and
 * every descendant that reads it get the full rule; the digest carries a
 * condensed copy.
 *
 * Written as a decision rule, not an exhortation. Each half names the tool and
 * the case that selects it, because "use the best search" is not actionable and
 * because the two search surfaces genuinely differ: `code` ranks the whole tree
 * and returns a few files (so it answers "where does X live" in one call),
 * while `Grep` is ripgrep and answers the sets ranking cannot express.
 *
 * It deliberately does NOT assert that a semantic backend exists. `local` and
 * `local2` are lexical launches unless the operator passed `--search`, and the
 * profile-specific ladder further down the same directive is the authority on
 * which modes this launch has; a general clause that promised semantic would
 * contradict it, and a model that reads "semantic for intent", tries it, and
 * gets `lexical-fallback` concludes the index is broken and retries.
 *
 * The parallelism half states the exclusion in the same sentence as the rule.
 * Claude Code runs one assistant message's tool calls concurrently, which is
 * what makes batching worth saying; two edits of one file in that batch race,
 * and a call whose arguments come from an earlier result cannot be batched at
 * all. Omitting the exclusion produces exactly those two failures.
 *
 * Both bounds claims are Claude Code's own documented behaviour: `timeout` is
 * optional and the command that exceeds it moves to the background and keeps
 * running, so re-running it is the wrong recovery. That is the opposite of Pi's
 * `bash`, which kills the process tree at the bound, which is why the two
 * front-ends cannot share this sentence.
 */
export const GATHERING_DIRECTIVE_CLAUSE =
  "Search before you read: `code` ranks the workspace and returns a few files, so ask it first for symbols, filenames, errors, routes, flags, and config keys, and for intent where this launch serves a semantic backend (the search strategy below says which modes this one has). Then reach for the `Grep` tool with a narrow `glob` or `path` for what ranking cannot answer: every occurrence, an exact token, a regex. `Grep` already runs ripgrep, so it covers content search and the shell is free for the work the tools do not express. Prefer several narrow searches to one broad sweep, and batch independent searches, reads, and subagent launches into one turn because they run concurrently; keep dependent calls and same-file edits in separate turns. Give a slow build, test, or install an explicit Bash `timeout`: at the default it moves to the background, so read the output file it names instead of re-running the command. "

/** Digest-sized condensation of {@link GATHERING_DIRECTIVE_CLAUSE}. */
export const GATHERING_DIGEST_SENTENCE =
  "Search `code` before reading broadly, then use the `Grep` tool with a narrow `glob` for exhaustive hits, since it already runs ripgrep; batch independent reads, searches, and subagent launches into one turn; give a slow command an explicit Bash `timeout` and read the background output instead of re-running it. "

/**
 * Subagent-prompt form of the gathering rule, for the Explore/General-Purpose
 * prompts on the same profiles. Shorter than the directive: a subagent is
 * dispatched for one question, so it needs the tool split and the bound, not
 * the delegation reasoning.
 */
export const GATHERING_SUBAGENT_CLAUSE =
  "Batch independent searches and reads in one turn, give slow commands an explicit Bash `timeout` and read the background output instead of re-running them, and use the `Grep` tool for search since it already runs ripgrep."

/**
 * Build the operating-defaults directive for one launch, naming only the
 * natives that launch actually emitted.
 *
 * Callers must pass the SAME availability booleans they used for the `.md`
 * generation and `buildPeerAwarenessSnippet`, so the three surfaces cannot
 * disagree about which agents exist.
 */
export function buildOperatingDefaultsDirective(
  opts: NativeAgentAvailability = {},
): string {
  if (opts.profile === "max") {
    const peersKey = opts.peersKey ?? opts.groupKeys?.peers ?? "peers"
    const artifactClause = opts.artifactAvailable
      ? ` Live human review is available in the artifact panel via \`mcp__${peersKey}__artifact_*\`.`
      : ""
    // Pipeline awareness is --swe-gated: without the flag the skill files are
    // not written, so the directive must not name them. Absent keeps the
    // legacy text for callers without a flag concept (serve path).
    const pipelineClause = opts.sweEnabled === false ? "" : `\n\n${PIPELINE_SKILLS_AWARENESS}`
    return (
      "## Operating defaults (these layer with the user's explicit direction and the domain's own standards as addons, not replacements: follow all three together; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
      + "Max launch profile. The lead owns the outcome. Start with direct repository or runtime evidence. Handle narrow, obvious, surgical, and single-command work directly; delegate a bounded workstream when it is broad, slow, context-heavy, or benefits from a genuinely independent perspective. "
      + MAX_PARALLELISM_RULE
      + " Brief each role with the desired outcome, relevant context, constraints, expected evidence, and verification. Use the roster as complementary capabilities, never as a required Explore → Plan → implement → review sequence. Avoid overlapping assignments and do not ask several models the same generic question. Synthesize results against the repository and executable checks: model agreement is not verification. Use one fresh-context peer only when a consequential judgment remains after direct checks; use the coordinator only when several distinct lenses could change the decision. Advisor is optional, non-binding counsel for one focused consequential uncertainty that evidence and the appropriate roles cannot settle; it has no approval or workflow authority, and a further consultation requires materially new or conflicting evidence."
      + artifactClause
      + pipelineClause
      + `\n\n${EXPLAIN_PLAINLY_LINE}`
    )
  }
  if (isPinnedLaunchProfile(opts.profile)) {
    const isCheap = opts.profile === "cheap" || opts.profile === "cheap1m"
    const isCheapest = isCheapestFamily(opts.profile)
    const isBalanced = isBalancedFamily(opts.profile)
    const isLocal = isLocalFamily(opts.profile)
    // Every pinned profile except the balanced family carries an Advisor;
    // the transport differs between the two local members.
    const hasAdvisor = !isBalanced
    // Every profile has an Oracle, including both local ones: `local` consults
    // the endpoint its lead already uses (`consultTransport: "local"`) and
    // `local2` bills a Copilot consult. The egress policy is about Copilot
    // MODELS, not about consultants, so presence is not a per-family question.
    const hasOracle = true
    // The cheapest family and both local profiles grant `reviewer` a capped
    // Advisor (at most 5 rounds per review), so "lead-only" is false on those
    // launches; the surfaces below say who else may consult instead.
    const advisorReviewerGranted = hasAdvisor && (isCheapest || isLocal)
    const profileLabel = isLocal
      ? "Local"
      : isCheaplocalProfile(opts.profile)
        ? "Cheap local"
        : isCheapest
          ? "Cheapest"
          : isCheap
            ? "Cheap"
            : isBalanced
              ? "Balanced"
              : "Fast"
    // The family contract names the Oracle identity, so `balanced` renders
    // Grok 4.6 and `balanced2` Grok 4.7 without a parallel literal here. Local
    // resolves through its own contract: `cheapestContractFor` hands back a
    // Copilot lead/reviewer identity for a launch that must never name one.
    const familyContract = isCheapest
      ? cheapestContractFor(opts.profile)
      : isBalanced
        ? balancedContractFor(opts.profile)
        : isLocal
          ? localContractFor(opts.profile)
          : undefined
    // The transport lives on the contract so this file never branches on the
    // profile id: a future local-consult member inherits the prose for free.
    const consultIsLocal = familyContract?.consultTransport === "local"
    // A local consult renders no identity and no tier: the endpoint was never
    // asked what answers there, and neither its window nor its effort is
    // something this prose should claim. The profile does state an effort and a
    // 4096 output budget, but that is a property of the declared request (the
    // same `effort` this contract's `oracleEffort` names), not a fact to teach
    // the lead. Only the Oracle carries a descriptor in this builder (the
    // Advisor's is written by the consultation ladder below, from the same
    // contract).
    const oracleDescriptor = consultIsLocal
      ? "the local model"
      : familyContract
        ? `${displayModelName(familyContract.oracleModel)} (200K/${familyContract.oracleEffort})`
        : isCheap
          ? "Grok 4.6 (200K/medium)"
          : "exact Opus 5.5 (1M/high)"
    const astraDescriptor = isCheap && !isCheapest ? "200K/medium" : "200K/high"
    // Cheapest/balanced/local have no Plan role; fast/cheap/cheap1m still do.
    const expensiveModels = isCheapest || isBalanced || isLocal
      ? "(reviewer, Oracle)"
      : "(Plan, reviewer, Oracle)"
    // A launch whose consultants are not catalog models must not price the
    // roles it delegates to: `cheaplocal`'s delegates stay on Copilot, but its
    // two consults leave it, so "expensive models" would be a claim about an
    // endpoint the profile knows nothing about. Name the roles instead.
    // With no Oracle on the launch the only delegate left is `reviewer`, so
    // the sentence carries its own verb rather than a shared plural one.
    const subsetTail = isLocal && !hasOracle
      ? "`reviewer` sees only the synthesized subset, never raw search output."
      : `${isLocal || consultIsLocal ? "`reviewer` and Oracle" : `expensive models ${expensiveModels}`} see only the synthesized subset, never raw search output.`
    // Same reasoning for the ladder's cost framing. "Most direct first" keeps
    // the ordering advice (search before fan-out) without asserting that
    // searching is cheaper than the model answering.
    const strategyOpener = isLocal
      ? "Search strategy (most direct first): "
      : "Search strategy (cheapest first): "
    // "LOCAL" here means in-process, but inside a `local` launch that reads as
    // "the local model". Drop the qualifier there rather than re-scope the
    // word; the mode names still carry the meaning.
    const lexicalLabel = isLocal ? "LEXICAL" : "LOCAL LEXICAL"
    const searchGuidance = opts.bluebirdEnabled === true
      ? "Search strategy: use Bluebird `code` search in `lexical` mode for indexed keyword queries and `semantic` mode for intent/concept questions. Bluebird failures remain visible and never fall back locally; `exact`, `regex`, and `ast` stay on the local live tree. `Explore` subagents read the narrowed files and return file:line conclusions; " + subsetTail + " "
      : opts.semanticSearchAvailable === true
        ? strategyOpener + "(1) " + lexicalLabel + " `code` search (mode:\"lexical\"/\"exact\", plus Grep/Glob) for symbols, filenames, errors, routes, flags, and config keys; (2) local ColBERT SEMANTIC `code` search for intent and concept questions where literal keywords may not appear, with lexical fallback while its index is unavailable; (3) `Explore` subagents read the narrowed files and return file:line conclusions; " + subsetTail + " "
        : strategyOpener + lexicalLabel + " `code` search (mode:\"lexical\"/\"exact\", plus Grep/Glob) for symbols, filenames, errors, routes, flags, and config keys. `Explore` subagents read the narrowed files and return file:line conclusions; " + subsetTail + " "
    if (opts.fastRuntimeAvailable === false) {
      return (
        "## Operating defaults (these layer with the user's explicit direction and the domain's own standards as addons, not replacements: follow all three together; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
        + `${profileLabel} profile runtime wiring is unavailable. Work directly, use only tools actually listed in this session, verify with the repository's relevant build/tests before declaring done, report uncertainty, and do not invent unavailable capabilities.`
      )
    }
    const peersKey = opts.peersKey ?? opts.groupKeys?.peers ?? "peers"
    const searchKey = opts.groupKeys?.search ?? "search"
    const browserKey = opts.groupKeys?.browser ?? "browser"
    const workersKey = opts.groupKeys?.workers ?? "workers"
    const directBrowserAvailable = opts.browserToolsAvailable ?? opts.browseAvailable
    const browserClause = directBrowserAvailable ? ` \`mcp__${browserKey}__*\` provides direct browser control.` : ""
    // `worker-browse` is a Pi worker, so it only exists where the workers group
    // does. Both local profiles drop that group (every subagent there is meant
    // to run on the local model), so naming it would point the lead at an agent
    // the session cannot reach. The launcher already reports `browseAvailable`
    // false for them; this keeps the prose true even for a caller that does not.
    const workerBrowseAvailable = opts.browseAvailable && !isLocal
    const workerBrowseClause = workerBrowseAvailable
      ? ` \`worker-browse\` runs delegated autonomous browsing tasks through \`mcp__${workersKey}__browse\`.`
      : ""
    // Artifact rows live in the `peers` group, which both local profiles
    // register while the artifact panel is available even though neither admits
    // a Copilot persona: human review is not model inference. Without that
    // panel the group holds nothing and the launcher drops it.
    const artifactClause = opts.artifactAvailable
      ? ` \`mcp__${peersKey}__artifact_*\` provides human review in the artifact panel with auto-open on plan completion.`
      : ""

    const astraClause = opts.astraAvailable && (opts.profile === "fast" || opts.profile === "cheap1m")
      ? ` \`mcp__${peersKey}__astra\` (GPT-6 Astra ${astraDescriptor}) is the terminal escalation consultant for the lead only, reserved strictly for the hardest dead ends when direct evidence, Advisor, and Oracle have all failed to produce a defensible path (consulted at most 1-2 times per decision with concise context and specific questions).`
      : ""

    // `worker-browse` is emitted only when browse is on AND the launch carries
    // the workers group, so a delegation graph must not name it otherwise; same
    // predicate as the adjacent `workerBrowseClause`.
    const leadLeaf = workerBrowseAvailable
      ? "`Explore`, `reviewer`, and `worker-browse`"
      : "`Explore` and `reviewer`"
    const balancedLeaf = workerBrowseAvailable
      ? "`Explore` and `worker-browse`"
      : "`Explore`"
    // A local lead runs on an endpoint whose model and speed the profile knows
    // nothing about, so only the opener differs; the behavioural tail is
    // model-neutral and stays verbatim.
    const disciplineOpener = isLocal
      ? "Execution discipline: "
      : "Work to your strengths as a fast, cost-efficient model: "

    // Cheapest is tuned for straightforward tasks: no proactive fan-out push,
    // so the lead handles simple work inline instead of paying handoff
    // overhead. The lead plans directly (no Plan role) and reviews the
    // final plan with the Advisor before presenting it. Balanced diverges
    // from the fast/cheap phase pipeline: search-first, and the lead owns
    // planning, implementation, and verification by default (reviewer ONLY
    // on genuine need; Explore/General-Purpose freely). The lead narrows
    // scope with code/web search before paying for Explore fan-out, and the
    // reviewer may invoke Explore for targeted discovery (see
    // BALANCED_PROFILE_DELEGATION_GRAPH).
    const pipeline = isCheapest || isLocal
      ? `${profileLabel} launch profile. The lead owns the outcome and handles straightforward work directly. `
        + buildNativeReachClauses(opts)
        + ". Handle trivial, surgical, single-file, or single-command tasks directly; you do not need to justify skipping delegation. "
        + "`Explore` may be used for discovery spanning more than a couple of files; `General-Purpose` for mixed multi-step execution; `reviewer` for behavior-changing or risk-sensitive changes. "
        + "In plan mode, produce the plan and acceptance criteria directly and do not edit files"
        // Every pinned profile except the balanced family carries an Advisor.
        + (hasAdvisor ? "; before presenting the final plan to the user, consult `advisor` once for a framing check. " : ". ")
        + disciplineOpener
        + "verify by execution rather than memory; before a non-trivial task, write a short plan (steps, files involved, the check settling each step) and execute it; persist through tool failures with a rephrased attempt before asking the user; stop searching when further results stop changing the answer; tag claims verified, inferred, or unverified, and state that something passes, compiles, or is covered only after you have seen the output. "
        + GATHERING_DIRECTIVE_CLAUSE
        + "Delegation graph: the lead may invoke all three; `General-Purpose` may invoke `reviewer`; " + leadLeaf + " cannot invoke native subagents.\n\n"
        + (hasAdvisor
          ? consultIsLocal
            ? LOCAL_CONSULT_ADVISOR_CONTRACT
            : CHEAPEST_CONSULT_CONTRACT
          : hasOracle
            ? consultIsLocal
              ? ORACLE_ONLY_LOCAL_CONSULT_CONTRACT
              : ORACLE_ONLY_CONSULT_CONTRACT
            : DIRECT_EVIDENCE_CONTRACT)
      : isBalanced
        ? `${profileLabel} launch profile. The lead coordinates execution across specialized native roles: `
        + buildNativeReachClauses(opts)
        + ". Lead owns planning, implementation, and verification by default: in plan mode, produce the plan and acceptance criteria directly and do not edit files. "
        + "Phase pipeline (budget gather, budget execution, expensive verification). "
        + "GATHER: narrow scope first with `code` (lexical, then semantic when available) and `web` search to rule out hypotheses, cheapest and always first. Delegate to `Explore` only when search is insufficient: launch one or more `Explore` subagents in parallel with scoped evidence questions and let them return file:line citations; read directly only the small subset you must touch to decide or edit. "
        + "PLAN: lead owns planning: sequence interfaces, invariants, and acceptance criteria directly. "
        + "EXECUTE: lead implements directly by default. Delegate to `General-Purpose` FREELY for multi-step work combining investigation, tool workflows, and code changes; brief with outcome, constraints, files in scope, and verification. "
        + "VERIFY: lead owns verification: run relevant build/tests, read the code, and reproduce before declaring done. Invoke `reviewer` ONLY when the change is genuinely behavior-changing, cross-boundary, or risk-sensitive; `reviewer` narrows scope with search first and may invoke `Explore` for targeted discovery. "
        + "Handle trivial, surgical, single-file, or single-command tasks directly; you do not need to justify skipping delegation. "
        + "`Explore` is cheap and may be launched in parallel across independent discovery questions. Send independent subagent calls in parallel within a single turn. "
        + "Delegation graph: the lead may invoke all three; `General-Purpose` may invoke `reviewer`; `reviewer` may invoke `Explore` for targeted discovery; " + balancedLeaf + " cannot invoke native subagents.\n\n"
        : `${profileLabel} launch profile. The lead coordinates execution across specialized native roles: `
        + buildNativeReachClauses(opts)
        + ". In plan mode or when designing changes with complex sequencing, interface contracts, or acceptance criteria, delegate architectural planning to `Plan` (in plan mode, produce the plan and acceptance criteria; do not edit files). "
        + "Phase pipeline (budget gather, expensive plan, budget execution, expensive verification). "
        + "GATHER: delegate to `Explore` instead of exploring yourself. For any question spanning more than a couple of files, launch one or more `Explore` subagents in parallel with scoped evidence questions and let them return file:line citations; read directly only the small subset you must touch to decide or edit. `Plan` follows the same rule when it needs repository facts. "
        + "PLAN: `Plan` produces handoff-ready steps (ordered, file:line, done conditions, acceptance criteria) for a `General-Purpose` executor that cannot see its reasoning; `Plan` may consult Oracle on unresolved trade-offs and reports any remaining gap to the lead. "
        + "EXECUTE: delegate mixed multi-step work and Plan handoffs to `General-Purpose` in a fresh context to preserve lead context; brief with outcome, constraints, files in scope, and verification. "
        + "VERIFY: after behavior-changing, cross-boundary, or risk-sensitive implementation, run relevant build/tests then invoke `reviewer` before declaring done. "
        + "Handle trivial, surgical, single-file, or single-command tasks directly; you do not need to justify skipping delegation. "
        + "`Explore` is cheap and may be launched in parallel across independent discovery questions. Send independent subagent calls in parallel within a single turn. "
        + "Delegation graph: the lead may invoke all four; `Plan` may invoke `Explore` and `reviewer`; `General-Purpose` may invoke `reviewer`; " + leadLeaf + " cannot invoke native subagents.\n\n"

    // 200K profiles: every role the lead can reach runs at the 200K default
    // window (cheap1m's lead excepted at 1M), so the directive names targeted
    // reads once instead of repeating it per role. `cheaplocal`'s consultants
    // answer from an endpoint whose window this profile never asked about, so
    // its note names the roles the window is actually known for.
    const windowNote = isCheapest || isBalanced || isLocal
      ? (isCheaplocalProfile(opts.profile)
          ? "The lead and every native subagent run at a 200K context window"
          : "All roles run at a 200K context window")
        + ". Use targeted reads (search, Grep, Read specific files) over full file reads.\n\n"
      : isCheap
        ? "The lead runs at a 200K context window on `-m cheap` (1M on `-m cheap1m`) and every subagent runs at 200K, so use targeted reads (search, Grep, Read specific files) over full file reads.\n\n"
        : ""

    // Pipeline awareness is --swe-gated: without the flag the skill files are
    // not written, so the directive must not name them. Absent keeps the
    // legacy text for callers without a flag concept (serve path).
    const swePipelineClause = opts.sweEnabled === false
      ? ""
      : `${isLocal
        ? PIPELINE_SKILLS_AWARENESS_LOCAL
        : isCheapest || isBalanced
          ? PIPELINE_SKILLS_AWARENESS_NO_PLAN_AGENT
          : PIPELINE_SKILLS_AWARENESS}\n\n`
    // Balanced has no Advisor, so Oracle is its only consultant, framed as a
    // second opinion on a precise question — never a discovery tool. For
    // unknowns, only search (then Explore) helps. Cheapest, balanced, and
    // local have no Plan role, so Oracle is lead-only there; fast/cheap/cheap1m
    // keep lead-and-Plan Oracle access.
    const oracleLeadOnly = isCheapest || isBalanced || isLocal
    // Cost framing is a claim about the endpoint being billed. A local launch
    // bills the operator's own endpoint at a rate this profile knows nothing
    // about, so both halves drop the cost vocabulary while keeping the
    // ordering advice intact.
    const consultOpener = isLocal
      ? "Consultation guidance: verify claims against real evidence first. "
      : "Consultation guidance: funnel unknowns cheapest-first. "
    const consultCostTail = isLocal
      ? "Prefer direct evidence over delegation when the question is narrow. "
      : "Optimize for accuracy, intelligence, and correctness at the lowest cost, and prefer direct evidence over delegation when the question is narrow. "
    const consultation = !hasAdvisor
      ? consultOpener
        + "(1) `code` and `web` search narrow scope and rule out hypotheses, always first. (2) `Explore` subagents for targeted breadth only when search is insufficient. "
        + (hasOracle
          ? `\`mcp__${peersKey}__oracle\` is ${oracleDescriptor}, a second opinion for precise, self-contained architectural/spec trade-offs that search and \`Explore\` cannot settle; available to the lead; \`reviewer\` and other subagents cannot call Oracle. `
          : "")
        + consultCostTail
      : "Consultation guidance: Follow an evidence-first escalation ladder. Direct empirical evidence (search, code, tests, builds) settles factual questions first. "
        + (advisorReviewerGranted
          ? "Advisor is an optional, non-binding, transcript-aware sounding board available to the lead and `reviewer` (at most 5 rounds per review) for trajectory guidance or framing checks (direction, not dictation), and never use it for routine progress, waiting, directly verifiable facts, or completion ritual. "
          : "Advisor is an optional, non-binding, lead-only transcript-aware sounding board for trajectory guidance or framing checks (direction, not dictation), and never use it for routine progress, waiting, directly verifiable facts, or completion ritual. ")
        + `\`mcp__${peersKey}__oracle\` is ${oracleDescriptor}, an expert consultant ${oracleLeadOnly ? "available to the lead" : "available to the lead and `Plan`"}, preferred over advisor for difficult conceptual, algorithmic, spec/protocol, or architectural tradeoffs evaluated in a self-contained brief; \`reviewer\` and other subagents cannot call Oracle. Discriminator: transcript-aware trajectory/framing/momentum → advisor; a self-contained technical/architectural trade-off → Oracle.${isCheapest || isLocal ? "" : " `Plan` may consult Oracle on unresolved trade-offs, and reports any remaining tie-breaking gap to the lead."}${astraClause} `
    return (
      "## Operating defaults (these layer with the user's explicit direction and the domain's own standards as addons, not replacements: follow all three together; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
      + pipeline
      + windowNote
      + consultation
      + searchGuidance
      + `\`mcp__${searchKey}__web\` provides citable sources.${browserClause}${workerBrowseClause}${artifactClause}\n\n`
      + swePipelineClause
      + "Verify claims with concrete repository evidence and tests before declaring work done. User instructions outrank delegation triggers. Stop named teammates when finished."
      + `\n\n${EXPLAIN_PLAINLY_LINE}`
    )
  }
  return (
    "## Operating defaults (these layer with the user's explicit direction and the domain's own standards as addons, not replacements: follow all three together; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
    + "Orchestrate. Delegate research, implementation, review, and large reads to the "
    + "right subagent, worker, or model. Reach for "
    + buildNativeReachClauses(opts)
    + "; worker-* agents for background "
    + "non-blocking runs; Task subagents for parallel work; peer critics for review. "
    + "That keeps your own "
    + OPERATING_DEFAULTS_TAIL
    + `\n\n${EXPLAIN_PLAINLY_LINE}`
  )
}

/** The all-available form of the directive. Prefer
 *  `buildOperatingDefaultsDirective` on any path that knows which natives
 *  resolved; this const is the default for callers and tests that do not model
 *  a thin catalog. */
export const OPERATING_DEFAULTS_DIRECTIVE = buildOperatingDefaultsDirective()

const STANDARD_OPERATING_DEFAULTS_DIGEST =
  "## Operating defaults (these layer with the user's direction and the domain's standards as addons: follow all three; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
  + "Delegate when the work is WIDE (many files or sources to sweep) or SLOW and you need only the "
  + "conclusion, to protect the main thread's finite context and keep it free for reasoning and "
  + "interacting with the user; run independent work in parallel. A narrow, deep question belongs "
  + "with you: its whole value is file:line fidelity, which a summarization layer loses, and one "
  + "command answers it cheaper than a subagent's startup. Trivial, surgical, and last-mile work is "
  + "yours too. Stop a named teammate once you are done with it: it persists for follow-ups, its idle "
  + "notice means available rather than finished, and nothing reaps it for you.\n\n"
  + "Verify by running it. Read the file, run the code, check the exit code: a claim in prose is "
  + "worthless against state you did not check, and a check that cannot fail proves nothing. "
  + "Reproduce a bug end to end, the way a real user hits it, before fixing it. Fix a lint error, "
  + "failing test, or flake the moment you see it, whoever introduced it, folding it into the task at "
  + "hand. Prefer quality and long-term maintainability over development cost.\n\n"
  + "Verification has a blind spot: a consequential recommendation, a design or trade-off call, or "
  + "a hard-to-reverse decision that still turns on judgment among plausible alternatives once the "
  + "direct evidence is in. That is where confabulation hides, so put it past a peer critic before "
  + "you ship it and budget the wait even under delivery pressure. When a test, a run, a "
  + "reproduction, or a search would settle the claim, settle it that way instead; a critic asked "
  + "to re-derive what you can already prove is ritual, not review.\n\n"
  + "The agent roster, the tool surface, and the reasoning behind these defaults are in your "
  + "CLAUDE.md project instructions. Read them when choosing HOW to work; the rules above apply "
  + "without a lookup."

export function buildOperatingDefaultsDigest(
  opts: { profile?: "standard" | "fast" | "cheap" | "cheap1m" | "cheapest" | "cheapest2" | "cheaplocal" | "balanced" | "balanced2" | "local" | "local2" | "max"; astraAvailable?: boolean; sweEnabled?: boolean } = {},
): string {
  // --swe-gated pipeline sentence: without the flag the skill files are not
  // written, so the digest must not name them. Absent keeps the legacy text
  // for callers without a flag concept. Cheapest/balanced/local have no Plan
  // role, so their sentence names lead-direct planning instead of a Plan
  // dispatch.
  const digestPipelineSentence = opts.sweEnabled === false
    ? ""
    : isCheapestFamily(opts.profile) || isBalancedFamily(opts.profile) || isLocalFamily(opts.profile)
      ? "Pipeline skills (all 200K default, native subagents only): `/gh-gather-context` before planning when context is needed, `/gh-plan` before implementation (the lead plans directly on this profile; trivial exits planless, waits for user approval), `/gh-implement` after approval with parallel subagents and conditional reviewer. Skip for trivial work.\n\n"
      : "Pipeline skills (all 200K default, native subagents only): `/gh-gather-context` before planning when context is needed, `/gh-plan` before implementation (trivial exits planless, waits for user approval), `/gh-implement` after approval with parallel subagents and conditional reviewer. Skip for trivial work.\n\n"
  if (opts.profile === "max") {
    return (
      "## Operating defaults (these layer with the user's direction and the domain's standards as addons: follow all three; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
      + "Max launch profile. The lead owns the outcome. Start with direct repository or runtime evidence. Do narrow, obvious, surgical, and single-command work directly; delegate bounded work that is broad, slow, context-heavy, or independently valuable. "
      + MAX_PARALLELISM_RULE
      + " Give delegated workstreams non-overlapping scopes and state the outcome, constraints, evidence, and verification expected.\n\n"
      + digestPipelineSentence
      + "Synthesize and verify: run the code, inspect outputs, and check tests. Agent count and agreement are not evidence. Use a fresh-context peer only for consequential judgment that remains after direct checks, and use the coordinator only when several distinct lenses could change the decision. Advisor is optional, non-binding, primary-lead-only counsel for one focused consequential uncertainty; it is not an approval or completion gate."
      + `\n\n${EXPLAIN_PLAINLY_LINE}`
    )
  }
  if (isPinnedLaunchProfile(opts.profile)) {
    const isCheap = opts.profile === "cheap" || opts.profile === "cheap1m"
    const isCheapest = isCheapestFamily(opts.profile)
    const isBalanced = isBalancedFamily(opts.profile)
    const isLocal = isLocalFamily(opts.profile)
    // Every pinned profile except the balanced family carries an Advisor;
    // the transport differs between the two local members.
    const hasAdvisor = !isBalanced
    // Every profile has an Oracle, including both local ones: `local` consults
    // the endpoint its lead already uses (`consultTransport: "local"`) and
    // `local2` bills a Copilot consult. The egress policy is about Copilot
    // MODELS, not about consultants, so presence is not a per-family question.
    const hasOracle = true
    // The cheapest family and both local profiles grant `reviewer` a capped
    // Advisor (at most 5 rounds per review), so "lead-only" is false on those
    // launches; the surfaces below say who else may consult instead.
    const advisorReviewerGranted = hasAdvisor && (isCheapest || isLocal)
    const profileLabel = isLocal
      ? "Local"
      : isCheaplocalProfile(opts.profile)
        ? "Cheap local"
        : isCheapest
          ? "Cheapest"
          : isCheap
            ? "Cheap"
            : isBalanced
              ? "Balanced"
              : "Fast"
    const familyContract = isCheapest
      ? cheapestContractFor(opts.profile)
      : isBalanced
        ? balancedContractFor(opts.profile)
        : isLocal
          ? localContractFor(opts.profile)
          : undefined
    // The transport is a contract field, so neither builder branches on the
    // profile id: a future local-consult member inherits this rendering.
    const consultIsLocal = familyContract?.consultTransport === "local"
    // Every family here is lead-only on Oracle (none has a Plan role), so one
    // contract-derived form serves them all: `balanced` Grok 4.6 →
    // `balanced2` Grok 4.7, `cheapest` GPT-5.6 Sol → `cheapest2` GPT-6.2 Sol,
    // and local2's contract keeps Oracle on the same Copilot slug. A local
    // consult contributes no identity at all: no slug, no catalog lookup and
    // no tier. The consult still sends the effort its contract declares, but
    // that is a request field, not something to state as a property of an
    // endpoint nobody asked about.
    const oracleDescriptor = consultIsLocal
      ? "(local model, lead-only)"
      : familyContract
        ? `(${displayModelName(familyContract.oracleModel)} 200K/${familyContract.oracleEffort}, lead-only)`
        : isCheap
          ? "(Grok 4.6 200K/medium, lead and Plan)"
          : "(Opus 5 1M/high, lead and Plan)"
    // Every advisor-bearing contract describes the Advisor step. The local
    // family's descriptor is transport-first below, so this one is only read on
    // a Copilot transport; balanced has no Advisor at all.
    const advisorContract:
      | { advisorModel: string; advisorEffort: string }
      | undefined = isCheapest
      ? cheapestContractFor(opts.profile)
      : isLocal
        ? localContractFor(opts.profile)
        : undefined
    const advisorScope = advisorReviewerGranted ? "lead and `reviewer`, capped" : "lead-only"
    // Same rule as the Oracle's: no identity and no tier, only the transport.
    const advisorDescriptor = consultIsLocal
      ? `(local model, ${advisorScope})`
      : advisorContract
        ? `(${displayModelName(advisorContract.advisorModel)}/${advisorContract.advisorEffort}, ${advisorScope})`
        : `(Sol/high, ${advisorScope})`
    const astraStep =
    opts.astraAvailable && (opts.profile === "fast" || opts.profile === "cheap1m")
      ? `; (4) \`astra\` (GPT-6 Astra 200K/${isCheap ? "medium" : "high"}, lead-only) only as a last resort when direct evidence, Advisor, and Oracle cannot produce a defensible path (at most 1-2 calls per decision).`
      : "."
    const delegation = isCheapest || isLocal
      ? `${profileLabel} launch profile. The lead owns the outcome and handles straightforward work directly: use \`Explore\` for discovery spanning more than a couple of files, \`General-Purpose\` for mixed multi-step execution, and \`reviewer\` for behavior-changing or risk-sensitive changes. In plan mode, produce the plan and acceptance criteria directly${hasAdvisor ? "; before presenting the final plan to the user, consult `advisor` once for a framing check." : "."} Plan briefly before non-trivial acts, verify by execution, tag unverified claims, and stop searching when results stop changing the answer. ${GATHERING_DIGEST_SENTENCE}Handle trivial and surgical edits directly. Stop named teammates when finished.\n\n`
        + (hasAdvisor
          ? CHEAPEST_CONSULT_CONTRACT_POINTER
          : hasOracle
            ? ORACLE_ONLY_CONSULT_CONTRACT_POINTER
            : DIRECT_EVIDENCE_CONTRACT_POINTER)
      : isBalanced
        ? `${profileLabel} launch profile. The lead owns planning, implementation, and verification by default: narrow scope first with \`code\` and \`web\` search to rule out hypotheses (cheapest, always first); delegate to \`Explore\` in parallel only when search is insufficient (read directly only files you will act on); delegate to \`General-Purpose\` FREELY for multi-step work combining investigation, tool workflows, and code changes; invoke \`reviewer\` ONLY when the change is genuinely behavior-changing, cross-boundary, or risk-sensitive (\`reviewer\` narrows scope with search first and may invoke \`Explore\` for targeted discovery); handle trivial and surgical edits directly. Send independent subagent calls in parallel within a single turn. Stop named teammates when finished.\n\n`
        : `${profileLabel} launch profile. The lead coordinates execution across specialized roles: delegate broad discovery to \`Explore\` in parallel and do not sweep the repo yourself (read directly only files you will act on); delegate to \`Plan\` in plan mode or when structuring complex multi-step sequencing (\`Plan\` is an advisory planning capability, not an approval gate, and writes handoff-ready steps for \`General-Purpose\`); delegate mixed multi-step execution and Plan handoffs to \`General-Purpose\` in a fresh context; delegate to \`reviewer\` after behavior-changing or risk-sensitive implementation to verify correctness before declaring done; handle trivial and surgical edits directly. Send independent subagent calls in parallel within a single turn. Stop named teammates when finished.\n\n`
    // Balanced has no Advisor, so its ladder is search → Explore → Oracle
    // (second opinion on a framed question, never discovery). Both local
    // profiles carry one and take their own ladder below.
    // The cost vocabulary is gated the same way as the directive's: `local`
    // bills the operator's own endpoint, so neither "cheapest-first" nor
    // "lowest cost" is a claim this profile can make.
    const digestLadderOpener = isLocal
      ? "Verify claims against real evidence: run relevant commands and tests. (1) "
      : "Verify claims against real evidence: run relevant commands and tests. Funnel unknowns cheapest-first: (1) "
    const digestLadderTail = isLocal
      ? "Prefer direct evidence over delegation when the question is narrow."
      : "Optimize for accuracy, intelligence, and correctness at the lowest cost."
    const consultationLadder = !hasAdvisor
      ? !hasOracle
        ? digestLadderOpener
          + "`code` + `web` search narrow scope and rule out hypotheses first; (2) `Explore` for targeted breadth when search is insufficient. " + digestLadderTail
        : digestLadderOpener
          + "`code` + `web` search narrow scope and rule out hypotheses first; (2) `Explore` for targeted breadth when search is insufficient; (3) `oracle` "
          + oracleDescriptor
          + " as a second opinion for precise, self-contained technical/architectural trade-offs that search and `Explore` cannot settle. " + digestLadderTail
      : "Verify claims against real evidence: run relevant commands and tests. Follow a disciplined consultation ladder for unresolved decisions: (1) direct code inspection, search, builds, and tests settle factual questions; (2) `advisor` "
        + advisorDescriptor
        + " for transcript-aware framing checks or trajectory guidance (session momentum/trajectory); (3) `oracle` "
        + oracleDescriptor
        + " for self-contained technical/architectural trade-offs"
        + astraStep
    // Mirror of the directive's windowNote, condensed for the digest.
    const digestWindowNote = isCheapest || isBalanced || isLocal
      ? (isCheaplocalProfile(opts.profile)
          ? "The lead and every native subagent run at a 200K context window"
          : "All roles run at a 200K context window")
        + ". Use targeted reads over full file reads.\n\n"
      : isCheap
        ? "The lead runs at 200K on `-m cheap` (1M on `-m cheap1m`) and every subagent runs at 200K, so use targeted reads over full file reads.\n\n"
        : ""
    return (
      "## Operating defaults (these layer with the user's direction and the domain's standards as addons: follow all three; on a direct conflict the user's direction wins, then the domain standard, then the default below)\n\n"
      + delegation
      + digestPipelineSentence
      + digestWindowNote
      + consultationLadder
      + `\n\n${EXPLAIN_PLAINLY_LINE}`
    )
  }
  return `${STANDARD_OPERATING_DEFAULTS_DIGEST}\n\n${EXPLAIN_PLAINLY_LINE}`
}

/**
 * Condensed digest of OPERATING_DEFAULTS_DIRECTIVE for the spawned session's
 * system prompt (--append-system-prompt). The FULL directive is prepended to
 * the mirrored CLAUDE.md (read by the main agent and descendants); this digest
 * keeps both behavioral directives at top salience without duplicating the full
 * ~310-token block in the context window every turn. Points to the full copy.
 *
 * The unverifiable-claim rule is here rather than in CLAUDE.md alone because it
 * fires at a moment that suppresses lookups: an agent racing to deliver a
 * recommendation is precisely the one that will not stop to consult its project
 * instructions, which is how the check got crowded out in the first place. It
 * also closes a hole in the rule above it, which only covers claims that direct
 * evidence CAN settle. The roster of critics, the lens-to-artifact match, and
 * the reasoning stay in the directive; the always-resident copy carries only
 * the trigger and the ritual exclusion.
 */
export const OPERATING_DEFAULTS_DIGEST =
  `${STANDARD_OPERATING_DEFAULTS_DIGEST}\n\n${EXPLAIN_PLAINLY_LINE}`

/**
 * Skip the helper if the user's `~/.claude/CLAUDE.md` (or, equivalently,
 * the would-be post-write file) has grown past this size.
 * Read-modify-write becomes pathological at very large sizes; CLAUDE.md
 * should never legitimately be a database. The main agent still gets
 * the awareness via `--append-system-prompt`, so skipping here only
 * loses descendant-reach.
 */
const MAX_CLAUDE_MD_BYTES = 1 * 1024 * 1024 // 1 MiB

/**
 * Bounded retry budget for the temp → rename step on Windows where
 * `fs.rename` can transiently fail with EBUSY / EPERM / EACCES when
 * CLAUDE.md is open in an editor, scanned by AV, or indexed by the
 * search service. The retry policy now lives in `./atomic-file` so this and the
 * managed-install pointer share one schedule; re-exported below because
 * `injected-skills/write.ts` and `code-search` reach it through this module.
 */

/**
 * Grep-able error-code prefix. Every warn-and-continue path here
 * starts its message with this token so a Windows user who never sees
 * a fresh marker block in their mirror can `grep CLAUDE_MD_WRITE` in
 * the launcher output and land on the actionable line directly.
 */
const ERROR_CODE = "CLAUDE_MD_WRITE"

interface MarkerBlock {
  openLineIndex: number
  closeLineIndex: number
}

/**
 * Find every well-formed marker block matching the given `markerOpen`
 * + `markerClose` pair. A well-formed block is an exact `markerOpen`
 * line followed somewhere later (any number of intervening lines) by
 * an exact `markerClose` line, with no intervening `markerOpen`.
 * Multiple stale blocks all surface here so the caller can remove
 * all of them.
 *
 * Malformed state (open without close, or close without open) is
 * reported separately via the second return value so the caller can
 * `warn` and leave user prose untouched. We never try to "fix"
 * malformed marker state — that risks corrupting user content.
 */
export function findMarkerBlocks(
  lines: ReadonlyArray<string>,
  markerOpen: string = PEER_MARKER_OPEN,
  markerClose: string = PEER_MARKER_CLOSE,
): {
  blocks: Array<MarkerBlock>
  malformed: boolean
} {
  const blocks: Array<MarkerBlock> = []
  let pendingOpen: number | null = null
  let malformed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === markerOpen) {
      if (pendingOpen !== null) {
        // Two opens with no close between them — malformed.
        malformed = true
      }
      pendingOpen = i
    } else if (line === markerClose) {
      if (pendingOpen === null) {
        // Close with no preceding open — malformed.
        malformed = true
      } else {
        blocks.push({ openLineIndex: pendingOpen, closeLineIndex: i })
        pendingOpen = null
      }
    }
  }
  if (pendingOpen !== null) {
    // Open with no close — malformed.
    malformed = true
  }
  return { blocks, malformed }
}

/**
 * Detect line-ending style of `content`. Returns `"\r\n"` if `\r\n`
 * sequences outnumber bare `\n`; otherwise `"\n"`. Empty content
 * defaults to `\n` (POSIX-style new file).
 *
 * Preserves CRLF on Windows users' existing CLAUDE.md — flipping their
 * line endings under them would be a regression even though Claude
 * Code itself reads either style.
 */
function detectLineEnding(content: string): "\r\n" | "\n" {
  if (content.length === 0) return "\n"
  // Count CRLF occurrences. Bare `\n` count is `\n total - CRLF count`.
  const crlf = (content.match(/\r\n/g) ?? []).length
  const totalLf = (content.match(/\n/g) ?? []).length
  const bareLf = totalLf - crlf
  return crlf > bareLf ? "\r\n" : "\n"
}

/**
 * Strip a leading UTF-8 BOM (`U+FEFF`) if present so the first line's
 * marker comparison is byte-exact. CLAUDE.md authored on Windows in
 * Notepad / VS Code sometimes carries a BOM; without this strip the
 * first marker line would never match (`<BOM><!--...` !== `<!--...`)
 * and successive launches would loop into malformed-state warn paths.
 */
function stripLeadingBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
}

/**
 * Split `content` into lines without losing the line-ending style.
 * The split is done on `\n`; trailing `\r` (from CRLF) is stripped
 * from each line for marker comparison, but the original ending is
 * reconstructed via `detectLineEnding` + `joinLines`.
 */
function splitLines(content: string): Array<string> {
  if (content.length === 0) return []
  const lines = content.split("\n").map((l) =>
    l.endsWith("\r") ? l.slice(0, -1) : l,
  )
  // If the file ends in `\n`, the trailing element is `""` — keep it
  // so we can detect "trailing newline present" when rebuilding.
  return lines
}

function joinLines(lines: ReadonlyArray<string>, eol: "\r\n" | "\n"): string {
  return lines.join(eol)
}

/**
 * Containment check that defeats symlink/junction tricks (peer-review
 * C3). `isUnderClaudeConfigMirror` is purely lexical via
 * `path.resolve()` — it does NOT dereference symlinks, so an attacker
 * (or an unfortunate `~/.claude` symlinked into Dropbox) could escape
 * the mirror while passing the lexical guard. This helper resolves
 * BOTH paths to their canonical form via `fs.realpath()` first.
 *
 * **Fail-closed semantics (advisor follow-up):**
 *
 *   - If the mirror root itself is a symlink (`lstat` reports
 *     `isSymbolicLink() === true`), refuse. A symlinked mirror root
 *     means writes flow through the link to whatever the user (or an
 *     attacker) targeted — the boundary's whole point is to never
 *     mutate real `~/.claude/`, so accepting any symlinked root
 *     undermines it.
 *   - If `realpath` fails on the mirror root OR the target parent,
 *     refuse. The mirror dir is provisioned by `ensureClaudeConfigMirror`
 *     before this helper runs (documented ordering invariant); a
 *     `realpath` failure here signals an unexpected state, and after
 *     the root check has already succeeded a missing parent means the
 *     root vanished between checks (TOCTOU race).
 */
export async function isUnderClaudeConfigMirrorRealpath(
  target: string,
): Promise<boolean> {
  // Fast lexical reject first: if even the lexical check fails the
  // path is clearly wrong and we never need to touch the filesystem.
  if (!isUnderClaudeConfigMirror(target)) return false

  const mirrorRoot = PATHS.CLAUDE_CONFIG_DIR

  // Reject a symlinked mirror root. realpath would happily follow it
  // and the resolved target would still appear "under" the resolved
  // root — masking the escape.
  try {
    const rootLink = await fs.lstat(mirrorRoot)
    if (rootLink.isSymbolicLink()) {
      consola.warn(
        `${ERROR_CODE}: mirror root is a symlink (${mirrorRoot}); refusing to write through it`,
      )
      return false
    }
  } catch (err) {
    consola.warn(
      `${ERROR_CODE}: cannot lstat mirror root ${mirrorRoot}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return false
  }

  // Canonicalize the mirror root. Failure here is fail-closed — the
  // mirror should exist by the time this helper runs.
  let resolvedRoot: string
  try {
    resolvedRoot = await fs.realpath(mirrorRoot)
  } catch (err) {
    consola.warn(
      `${ERROR_CODE}: realpath failed on mirror root ${mirrorRoot}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return false
  }

  // Canonicalize the target's parent. ENOENT here is fail-closed: the
  // mirror root has already been lstat'd and realpath'd successfully
  // above, so a missing parent at this point means the root vanished
  // between checks — exactly the race-window an attacker would use to
  // swap the mirror with a symlink/junction. Refuse rather than grant
  // access (peer-review codex-critic C1).
  const targetParent = path.dirname(target)
  let resolvedTargetParent: string
  try {
    resolvedTargetParent = await fs.realpath(targetParent)
  } catch (err) {
    consola.warn(
      `${ERROR_CODE}: realpath failed on target parent ${targetParent} after root check (TOCTOU?): ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return false
  }

  if (resolvedTargetParent === resolvedRoot) return true
  return resolvedTargetParent.startsWith(resolvedRoot + path.sep)
}

/**
 * Try `fs.rename(temp, target)` with bounded retry + verify-on-fail.
 * Mirrors `injectSyntheticClaudeJsonFields` in `paths.ts`. Windows
 * `fs.rename` can transiently fail with EBUSY / EPERM / EACCES when
 * the destination is held by another process (editor, AV, search
 * indexer). Returns `true` on eventual success, `false` after all
 * retries are exhausted (caller will warn-and-continue).
 *
 * On final failure we read the destination back and check whether it
 * already matches `desiredContent` — a concurrent racer may have
 * landed the same bytes (the snippet is deterministic per launch).
 * In that case treat as success.
 *
 * **No `copyFile` fallback** (peer-review codex-critic C2). `fs.copyFile`
 * follows the destination path — if `target` was replaced with a
 * symlink/junction between our earlier `lstat` and now (TOCTOU), or
 * if `target` is a hardlink to the real `~/.claude/CLAUDE.md`,
 * `copyFile` would mutate user files through the link. The boundary
 * we are defending says "never mutate the real `~/.claude/`". Rename
 * is safe because replacing a path entry doesn't follow the link; the
 * `copyFile` degradation reintroduces the escape. Fail-closed instead.
 */
export async function renameWithRetry(
  tempPath: string,
  target: string,
  desiredContent: string,
): Promise<boolean> {
  let lastErr: unknown
  const renamed = await renameTempWithRetry(tempPath, target, {
    acceptedContent: desiredContent,
    onExhausted: (err) => {
      lastErr = err
    },
  })
  if (renamed) {
    // A racer may have won with identical bytes, in which case our temp is
    // still on disk. Cheap and idempotent either way.
    await fs.unlink(tempPath).catch(() => {})
    return true
  }

  // Fail-closed: no copyFile fallback (would follow symlinks/hardlinks
  // and bypass the never-mutate-user-files boundary). Better to lose
  // descendant-reach for this launch than to risk overwriting the
  // user's real CLAUDE.md.
  await fs.unlink(tempPath).catch(() => {})
  consola.warn(
    `${ERROR_CODE}: rename failed for ${target} after ${RENAME_RETRY_DELAYS_MS.length + 1} attempts (no copyFile fallback to avoid symlink/hardlink escape; descendant-reach via CLAUDE.md disabled this launch; main agent still has --append-system-prompt). rename err: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  )
  return false
}

/**
 * Generic marker-block injection into the mirrored CLAUDE.md.
 * Parameterized on the marker pair (so independent blocks coexist
 * without colliding) and position (`"top"` = prepend, `"bottom"` =
 * append). Encapsulates all the safety invariants; the two exported
 * helpers (`appendPeerAwarenessToMirroredClaudeMd` and
 * `prependStyleDirectiveToMirroredClaudeMd`) are thin wrappers.
 */
interface InjectMarkerBlockOpts {
  snippet: string
  markerOpen: string
  markerClose: string
  position: "top" | "bottom"
  /** Logged in debug messages so the two callers are distinguishable. */
  label: string
}

async function injectMarkerBlock(opts: InjectMarkerBlockOpts): Promise<void> {
  const { snippet, markerOpen, markerClose, position, label } = opts

  // Invariant 7: writer-side guard. Refuse to inject a snippet that
  // contains either marker literal — otherwise the next launch's
  // parser would see the inner literal as a new open/close and
  // either delete user content (the I5 footgun) or trip the
  // malformed-marker path indefinitely. The snippet body should
  // never legitimately contain these strings; failing fast here
  // catches a builder bug at the source.
  if (snippet.includes(markerOpen) || snippet.includes(markerClose)) {
    consola.warn(
      `${ERROR_CODE}: refusing to inject ${label} snippet that contains marker literal; this would corrupt idempotency on the next launch`,
    )
    return
  }

  const target = path.join(PATHS.CLAUDE_CONFIG_DIR, "CLAUDE.md")

  // Invariant 1: mirror-only safety guard (symlink-resolving).
  if (!(await isUnderClaudeConfigMirrorRealpath(target))) {
    consola.warn(
      `${ERROR_CODE}: refusing to write outside resolved mirror dir (target=${target}, mirror=${PATHS.CLAUDE_CONFIG_DIR}) [${label}]`,
    )
    return
  }

  // Invariant 2: refuse to follow symlinks on the leaf. lstat tells
  // us about the link itself; fs.readFile would silently follow.
  let existingContent: string
  let targetExists: boolean
  try {
    const linkStat = await fs.lstat(target)
    if (linkStat.isSymbolicLink()) {
      consola.warn(
        `${ERROR_CODE}: refusing to write through symlinked CLAUDE.md (target=${target}) [${label}]`,
      )
      return
    }
    if (!linkStat.isFile()) {
      // Directory or other non-regular entry sitting where CLAUDE.md
      // should be. Refuse rather than try to fix.
      consola.warn(
        `${ERROR_CODE}: refusing to write non-regular target (target=${target}, mode=${linkStat.mode.toString(8)}) [${label}]`,
      )
      return
    }
    // Early size guard (peer-review codex-critic suggestion #9) — skip
    // before paying the readFile cost. The post-build size guard below
    // catches the runaway-snippet case; this catches the runaway-file
    // case. nlink > 1 also caught here: hardlinked CLAUDE.md to the
    // real user file would otherwise be a path-following escape via
    // fs.writeFile, even with the symlink-refusal above.
    if (linkStat.size > MAX_CLAUDE_MD_BYTES) {
      consola.warn(
        `${ERROR_CODE}: skipping oversized CLAUDE.md (${linkStat.size} bytes > ${MAX_CLAUDE_MD_BYTES}) [${label}]; descendant-reach disabled this launch`,
      )
      return
    }
    if (linkStat.nlink > 1) {
      consola.warn(
        `${ERROR_CODE}: refusing to write to hardlinked CLAUDE.md (nlink=${linkStat.nlink}) [${label}]; would mutate shared inode`,
      )
      return
    }
    targetExists = true
    existingContent = await fs.readFile(target, "utf8")
  } catch (err) {
    if (
      typeof err === "object"
      && err !== null
      && "code" in err
      && (err as { code: string }).code === "ENOENT"
    ) {
      // No existing CLAUDE.md — start from empty content.
      existingContent = ""
      targetExists = false
    } else {
      consola.warn(
        `${ERROR_CODE}: failed to stat/read target (${target}) [${label}]: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return
    }
  }

  // Invariant 4: detect line-ending style from the existing content
  // AND remember whether the file had a UTF-8 BOM so we can preserve
  // it (peer-review codex-critic I5).
  const hadBom = existingContent.charCodeAt(0) === 0xfeff
  const normalizedContent = stripLeadingBom(existingContent)
  const eol = detectLineEnding(normalizedContent)

  // Strip prior well-formed marker blocks of THIS pair only
  // (invariant 5: malformed state is warn-and-leave; we do not edit
  // through user prose). Other marker pairs in the file are untouched
  // so the peer-awareness block and the style block coexist without
  // interfering.
  const lines = splitLines(normalizedContent)
  const { blocks, malformed } = findMarkerBlocks(lines, markerOpen, markerClose)
  if (malformed) {
    consola.warn(
      `${ERROR_CODE}: malformed marker state in ${target} (open without close or vice versa) [${label}]; leaving file untouched`,
    )
    return
  }
  // Remove blocks in reverse order so earlier indices stay valid.
  // Also drop blank-line separators that were inserted around the
  // block on prior writes (loop until non-blank to handle accumulation).
  const cleanedLines = [...lines]
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    cleanedLines.splice(
      block.openLineIndex,
      block.closeLineIndex - block.openLineIndex + 1,
    )
    if (position === "bottom") {
      // Drop trailing blank lines BEFORE the (removed) block.
      while (
        block.openLineIndex - 1 >= 0
        && cleanedLines[block.openLineIndex - 1] === ""
        && cleanedLines.slice(0, block.openLineIndex - 1).some((l) => l !== "")
      ) {
        cleanedLines.splice(block.openLineIndex - 1, 1)
      }
    } else {
      // position === "top": drop leading blank lines AFTER the
      // (removed) block — they were the separator we inserted last
      // time between our prepended block and user content.
      while (
        block.openLineIndex < cleanedLines.length
        && cleanedLines[block.openLineIndex] === ""
        && cleanedLines.slice(block.openLineIndex + 1).some((l) => l !== "")
      ) {
        cleanedLines.splice(block.openLineIndex, 1)
      }
    }
  }

  // Trim trailing blank lines so the bottom-append block sits with
  // exactly one separator; for top-prepend, trim leading blanks
  // analogously.
  if (position === "bottom") {
    while (
      cleanedLines.length > 0
      && cleanedLines[cleanedLines.length - 1] === ""
    ) {
      cleanedLines.pop()
    }
  } else {
    while (cleanedLines.length > 0 && cleanedLines[0] === "") {
      cleanedLines.shift()
    }
  }

  // Build the final content. Position determines whether our block
  // sits at the top or bottom, with exactly one blank-line separator
  // between user content and our block.
  const snippetLines = snippet.split("\n").map((l) =>
    l.endsWith("\r") ? l.slice(0, -1) : l,
  )
  const markerBlockLines = [markerOpen, ...snippetLines, markerClose]
  let finalLines: Array<string>
  if (cleanedLines.length === 0) {
    finalLines = [...markerBlockLines, ""]
  } else if (position === "bottom") {
    finalLines = [...cleanedLines, "", ...markerBlockLines, ""]
  } else {
    finalLines = [...markerBlockLines, "", ...cleanedLines, ""]
  }
  const bodyContent = joinLines(finalLines, eol)
  const finalContent = hadBom ? "﻿" + bodyContent : bodyContent

  // Invariant 3: size guard, measured on the post-build content so a
  // user fixture sitting just below the cap with a stale block can
  // still be cleaned up (peer-review I6).
  if (Buffer.byteLength(finalContent, "utf8") > MAX_CLAUDE_MD_BYTES) {
    consola.warn(
      `${ERROR_CODE}: post-build content exceeds ${MAX_CLAUDE_MD_BYTES} bytes [${label}]; skipping update (descendant-reach disabled this launch)`,
    )
    return
  }

  // Invariant 6: atomic temp + rename, with bounded retry + verify-
  // on-fail. No copyFile fallback (would defeat symlink boundary).
  const tempPath = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await fs.writeFile(tempPath, finalContent, {
      encoding: "utf8",
      flag: "wx",
    })
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {})
    consola.warn(
      `${ERROR_CODE}: temp-file write failed for ${tempPath} [${label}]: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return
  }
  const ok = await renameWithRetry(tempPath, target, finalContent)
  if (!ok) return

  consola.debug(
    `${ERROR_CODE}: ${
      targetExists ? "updated" : "created"
    } ${target} [${label}] (${finalContent.length} bytes, eol=${eol === "\r\n" ? "CRLF" : "LF"})`,
  )
}

/**
 * Append the peer-MCP awareness `snippet` to the mirrored
 * `<CLAUDE_CONFIG_DIR>/CLAUDE.md`. Idempotent across launches: prior
 * well-formed peer-marker blocks are removed before appending a fresh
 * one at the bottom. The original user content is preserved
 * byte-for-byte at the top (modulo line-ending normalization to the
 * file's detected style; leading UTF-8 BOM is preserved).
 *
 * Failures `warn` and return — this surface is the descendant-reach
 * enhancement; the main agent still gets the awareness via
 * `--append-system-prompt`. Every warn message starts with
 * `CLAUDE_MD_WRITE` so users can grep launcher output.
 */
export async function appendPeerAwarenessToMirroredClaudeMd(
  snippet: string,
): Promise<void> {
  await injectMarkerBlock({
    snippet,
    markerOpen: PEER_MARKER_OPEN,
    markerClose: PEER_MARKER_CLOSE,
    position: "bottom",
    label: "peer-mcp-awareness",
  })
}

/**
 * Prepend a writing / communication style directive to the TOP of the
 * mirrored `<CLAUDE_CONFIG_DIR>/CLAUDE.md` so every spawned agent
 * reads it first. The directive itself is hard-coded to
 * `STYLE_DIRECTIVE` above; the parameter exists for tests / future
 * configurability. Idempotent across launches via the
 * style-marker fence (separate from the peer-awareness fence, so the
 * two blocks coexist without colliding).
 */
export async function prependStyleDirectiveToMirroredClaudeMd(
  directive: string = STYLE_DIRECTIVE,
): Promise<void> {
  await injectMarkerBlock({
    snippet: directive,
    markerOpen: STYLE_MARKER_OPEN,
    markerClose: STYLE_MARKER_CLOSE,
    position: "top",
    label: "style-directive",
  })
}

/**
 * Prepend the operating-defaults directive (orchestrator posture + hybrid
 * excellence lens; `OPERATING_DEFAULTS_DIRECTIVE` above) to the TOP of the
 * mirrored CLAUDE.md so the main agent and descendant agents (Agent subagents,
 * agent-teams teammates) inherit the full statement. The main agent also gets
 * OPERATING_DEFAULTS_DIGEST at higher salience via `--append-system-prompt`.
 * Separate marker fence from the style / peer blocks so all coexist;
 * best-effort (warn-and-continue) like its siblings.
 */
export async function prependOperatingDefaultsToMirroredClaudeMd(
  directive: string = OPERATING_DEFAULTS_DIRECTIVE,
): Promise<void> {
  await injectMarkerBlock({
    snippet: directive,
    markerOpen: OPERATING_MARKER_OPEN,
    markerClose: OPERATING_MARKER_CLOSE,
    position: "top",
    label: "operating-defaults",
  })
}

/**
 * Append the toolbelt awareness one-liner (which CLI tools are on PATH)
 * to the bottom of the mirrored CLAUDE.md so descendant agents (Agent
 * subagents, agent-teams teammates) and the main agent learn about the
 * provisioned tools via the mirrored CLAUDE.md. This line is not sent via
 * `--append-system-prompt`.
 * Separate marker fence from the peer-awareness / style blocks.
 */
export async function appendToolbeltAwarenessToMirroredClaudeMd(
  snippet: string,
): Promise<void> {
  await injectMarkerBlock({
    snippet,
    markerOpen: TOOLBELT_MARKER_OPEN,
    markerClose: TOOLBELT_MARKER_CLOSE,
    position: "bottom",
    label: "toolbelt-awareness",
  })
}

/**
 * Prepend the artifact-panel review directive to the TOP of the mirrored
 * CLAUDE.md so plans/artifacts are reviewed in the ai-or-die panel by default.
 * Gated by the caller on `artifactToolsEnabled()` (the full tab env trio, not
 * `AIORDIE_SESSION_ID` alone: the directive names tools that predicate hides).
 * Separate marker fence; best-effort like the style/peer blocks.
 */
export async function prependArtifactPanelDirectiveToMirroredClaudeMd(
  peersKey = "peers",
): Promise<void> {
  await injectMarkerBlock({
    snippet: ARTIFACT_PANEL_DIRECTIVE(peersKey),
    markerOpen: ARTIFACT_MARKER_OPEN,
    markerClose: ARTIFACT_MARKER_CLOSE,
    position: "top",
    label: "artifact-panel-directive",
  })
}

/**
 * Test-only exports — internal helpers exposed so unit tests can
 * exercise marker handling and line-ending logic without writing
 * files. NOT part of the public API.
 */
export const __testExports = {
  MARKER_OPEN,
  MARKER_CLOSE,
  PEER_MARKER_OPEN,
  PEER_MARKER_CLOSE,
  STYLE_MARKER_OPEN,
  STYLE_MARKER_CLOSE,
  STYLE_DIRECTIVE,
  ARTIFACT_MARKER_OPEN,
  ARTIFACT_MARKER_CLOSE,
  ARTIFACT_PANEL_DIRECTIVE,
  PIPELINE_SKILLS_AWARENESS,
  MAX_CLAUDE_MD_BYTES,
  ERROR_CODE,
  RENAME_RETRY_DELAYS_MS,
  detectLineEnding,
  stripLeadingBom,
  splitLines,
  joinLines,
  isUnderClaudeConfigMirrorRealpath,
  renameWithRetry,
}

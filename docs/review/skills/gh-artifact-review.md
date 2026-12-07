# gh-artifact-review

## 1. Identity

- **Name**: `gh-artifact-review`
- **Gate (write)**: `artifactToolsEnabled()` — the same predicate as the tools it drives
  (`src/claude.ts:1179`, `:2043`). It is written OUTSIDE
  `INJECTED_SKILLS` (exported separately at `src/lib/injected-skills/index.ts:16`) so it only
  appears inside an ai-or-die tab, not on every worker-enabled launch.
- **Gate (runtime tools)**: `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845-849`),
  which requires the full trio `AIORDIE_BASE_URL` AND `AIORDIE_TOKEN` AND `AIORDIE_SESSION_ID`.
  The write gate is the SAME expression, so the skill cannot be materialized in a session whose
  tools are hidden.
- **Source**: `src/lib/injected-skills/artifact-review-skill.ts` (`buildArtifactReviewSkill(peersKey = "peers")`,
  the `md` template literal), exported as `ARTIFACT_REVIEW_SKILL`.
- **Registration**: not in `INJECTED_SKILLS`; written directly at `src/claude.ts:2043-2046`,
  alongside a CLAUDE.md directive prepend (`src/claude.ts:2048`) and a
  PostToolUse(ExitPlanMode) auto-open hook (`src/claude.ts:2056-2063`).
- **Write mechanism**: `writeInjectedSkill(ARTIFACT_REVIEW_SKILL.name, ARTIFACT_REVIEW_SKILL.md)`
  → `<CLAUDE_CONFIG_DIR>/skills/gh-artifact-review/SKILL.md`.
- **Body size / structure**: 8303 bytes at the default `peers` key. Headings: `# gh-artifact-review: human review in the
  ai-or-die panel`, `## Default: present HTML, not raw markdown`, `## Two ways to get content
  into the panel` (added in the artifact-panel hardening pass: `artifact_create` versus
  `artifact_open`, with `artifact_browse` for discovery), `## When to reach for an artifact`,
  `## Playbooks (what a good artifact of each type contains)`, `## Design system`, `## Loop`
  (5 steps + push-arrival + frozen-legacy notes), `## Interactive controls (data-aod-*
  authoring)`, `## Honest limits` (now naming the size cap and the `TOO_LARGE` refusal so a
  model does not report a refused artifact as opened).

## 2. Description (verbatim)

> Review plans and artifacts in the ai-or-die panel. Default to authoring a self-contained
> HTML artifact (rich, annotatable, optionally interactive) and opening THAT for the human,
> then drain feedback with artifact_await, revise, and end the loop. Use when running inside
> an ai-or-die tab and you have a plan, comparison, diagram, table, diff, or report the user
> should see before proceeding.

390 characters (the longest description in the registry).

## 3. Anthropic rubric assessment

| Criterion | Verdict | Note |
|---|---|---|
| Char budget (≤1024) | Pass | 390 chars. |
| Third person | **Fail** (imperative) | Imperative mood ("**Review** plans...", "**Default to**...", "**Use** when..."). Not first/second person, so it reads acceptably, but the rubric prefers third-person ("Reviews plans..."). |
| States WHAT | Pass | Clear: author a self-contained HTML artifact, open it, drain feedback with `artifact_await`, revise, end the loop. |
| States WHEN | Pass | Strong, explicit, and enumerated: "Use when running inside an ai-or-die tab and you have a plan, comparison, diagram, table, diff, or report the user should see before proceeding." The best trigger enumeration in the registry. |
| Specific, not vague | Pass | Names the artifact type (self-contained HTML), the tool (`artifact_await`), and six concrete content types. |
| "use when / proactively" | Pass | Explicit "Use when..." clause; auto-invocation intended (also reinforced by the CLAUDE.md directive and the ExitPlanMode auto-open hook). |
| Previews the body | Pass | Maps to `## Default: present HTML`, `## When to reach for an artifact`, and the `## Loop` (open → await → reply → end). |
| No overtrigger | Pass | No MUST/ALWAYS/CRITICAL. The "and you have a plan, comparison..." qualifier scopes it to reviewable content. |

## 4. Right thing / right time / right amount

- **Right thing**: yes. Steering the model to author a rich, annotatable HTML artifact and
  drive the human-review loop is the right behavior inside an ai-or-die tab, and the body's
  per-type playbooks + the `data-aod-*` interactive-control authoring are genuinely useful,
  floor-raising guidance.
- **Right time**: yes by the description's WHEN clause — it fires when inside a tab and there
  is reviewable content. The ExitPlanMode auto-open hook and CLAUDE.md directive make the
  tab-scoped auto-invocation robust beyond the description alone.
- **Right amount**: yes. The description's "Skip it only for trivial one-line answers"
  (echoed in the body) and the enumerated content types keep it from firing on every reply.
  The "Honest limits" section correctly notes the panel is a review surface, not an approver,
  and that an over-cap artifact comes back `TOO_LARGE` rather than rendering.
- **Overtrigger / undertrigger risk from the description**: low overtrigger — the tab
  precondition and the content-type enumeration scope it well. The real risk is the gate
  mismatch below producing a session where the skill fires but its tools do not work.

## 5. Findings

- **Important (gate/capability mismatch) — RESOLVED**: the skill file used to be written when
  `AIORDIE_SESSION_ID` alone was set, while every tool it drives is gated by
  `artifactToolsEnabled()` (`src/lib/mcp-capabilities.ts:845-849`), which additionally requires
  `AIORDIE_BASE_URL` and `AIORDIE_TOKEN`. A session with `AIORDIE_SESSION_ID` set but either of
  the other two missing would discover a fully-documented review skill whose entire loop
  (`artifact_create`/`artifact_open` → `artifact_await` → `artifact_reply` → `artifact_end`)
  hits the isError envelope at `src/lib/artifact/tools.ts:668`. The write is now gated on
  `artifactAvailable` (`src/claude.ts:1179`, used at `:2043`), the same
  `artifactToolsEnabled()` expression that reveals the tools, so the skill, the CLAUDE.md
  directive, and the ExitPlanMode auto-open hook are all materialized only when the loop can
  actually run.
- **Suggestion (voice)**: the opener is imperative ("Review plans and artifacts..."). A
  third-person predicate ("Reviews plans and artifacts in the ai-or-die panel...") would
  match a shared voice standard. Non-blocking; the description is otherwise the strongest in
  the registry.

**Verdict**: The strongest routing line in the registry (enumerated WHEN, specific, previews
the body). The body also teaches artifact PLACEMENT (`artifact_create` lets the server choose
a reachable location, `artifact_browse` finds an existing file), which removes the "wrote the
file where the panel cannot see it" failure the skill used to invite. The write gate now
matches the capability predicate, so a session that cannot run the loop never gets the
playbook. Both findings are closed; the remaining note is the second-person voice of the
description, which is non-blocking.

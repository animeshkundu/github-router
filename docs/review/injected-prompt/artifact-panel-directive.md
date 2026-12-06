# ARTIFACT_PANEL_DIRECTIVE

## Identity

- **What**: A directive steering the agent to review plans, designs, comparisons, tables, diagrams, diffs, and reports in the ai-or-die human-review panel by default, authoring a self-contained HTML artifact and driving it through the `mcp__<peers>__artifact_*` tool loop (create/open → await feedback → revise → reply → end).
- **Constant / builder**: `ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers")`, `src/lib/claude-md-injection.ts:70-78`. Lever-split design comment at `:55-69`.
- **Injected via**: mirrored CLAUDE.md only, prepended at the TOP by `prependArtifactPanelDirectiveToMirroredClaudeMd(peersKey)` (`claude-md-injection.ts:1746-1763`), called from `src/claude.ts:2044`.
- **Surfaces**: CLAUDE.md `<claudeMd>` wrapper only. Reaches the main agent and descendants. It does NOT ride `--append-system-prompt`.
- **Gate**: only injected when running inside an ai-or-die tab; the caller guards on `artifactToolsEnabled()` (`src/claude.ts:2043`), the same predicate that reveals the tools. Best-effort (warn-and-continue).
- **Position in final CLAUDE.md order**: prepended before STYLE and OPERATING_DEFAULTS run, so it ends up below them but above the user's content (top-of-file region). Size: 1087 bytes at the default `peers` key.
- **Related deterministic lever**: the design comment (`:59-60`) notes this directive is the SOFT steer for model-judgment cases (show a mid-conversation comparison/table that no hook can detect); the one DETERMINISTIC artifact-open is the `PostToolUse(ExitPlanMode)` hook that auto-renders and auto-opens a finalized plan. A Stop/UserPromptSubmit hook is deliberately NOT added (would mis-fire or duplicate this steer).
- **Related surfaces**: the `gh-artifact-review` skill (`src/lib/injected-skills/artifact-review-skill.ts`, same `peersKey`) carries the FULL playbook, and the ten `artifact_*` tool descriptions carry the per-verb contract. This directive deliberately carries only the trigger, the placement rule, and a pointer.

## Text (verbatim, default `peers` key)

`src/lib/claude-md-injection.ts:70-78` renders:

```
## Review in the artifact panel (HTML by default)

You are running inside an ai-or-die tab, so the `mcp__peers__artifact_*` tools drive a live human-review panel. Default to opening a self-contained HTML artifact for anything the user should review before you proceed: plans, design proposals, comparisons / trade-offs, decisions that need their input, diagrams, tables, code diffs, and reports. Pass the content inline to `mcp__peers__artifact_create` and the server puts it somewhere the panel can always read; use `mcp__peers__artifact_open` only for a file that already exists, and `mcp__peers__artifact_browse` when you do not know where that file lives. Plan-mode plans are auto-rendered to HTML and opened for you; skip the panel only for trivial one-line answers. Run the `gh-artifact-review` skill for the full playbook: HTML + design conventions, the `mcp__peers__artifact_create` / `mcp__peers__artifact_await` (pass back the `cursor`) / `mcp__peers__artifact_update` / `mcp__peers__artifact_reply` / `mcp__peers__artifact_end` loop, and the `data-aod-*` interactive controls.
```

Under a `peers` config-key collision every `mcp__peers__` in that text becomes
`mcp__gh-router-peers__` (then `-2`, …), because the prefix is built from the injected key:
`const toolPrefix = \`mcp__${peersKey}__artifact_\`` (`:71`).

## Anthropic-guideline assessment

- **Role framing**: n/a, a workflow directive, not a role.
- **Positive / prohibitive**: Positive. It tells the model what to do ("Default to opening a self-contained HTML artifact…", "Pass the content inline to …", "Run the `gh-artifact-review` skill…"). The only near-prohibition is "skip the panel only for trivial one-line answers", which is a scoped exception phrased positively. Clean.
- **Overtrigger risk**: Low. No MUST/ALWAYS/CRITICAL/all-caps, consistent with Anthropic's "dial back any aggressive language" guidance for newer models ([Prompting best practices, "Tool usage"](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-4-best-practices)). "Default to" is a soft steer, and the design intent (`:58-59`) is explicitly the soft-lever half of a lever split; the deterministic auto-open is a hook. The "skip the panel only for trivial one-line answers" scope line is the overtrigger guard: without it, a precise-following model might wrap even a one-word answer in an HTML panel.
- **Literalness / scope**: Good. The trigger set is enumerated (plans, design proposals, comparisons / trade-offs, decisions, diagrams, tables, code diffs, reports) and the exclusion is explicit. Enumerated trigger plus explicit exclusion is exactly the technique that keeps a literal model from either under- or over-firing, and being specific about the desired output is Anthropic's core lever ("Being specific about your desired output can help enhance results", "Be clear and direct").
- **Enforcement claims**: None problematic. "Plan-mode plans are auto-rendered to HTML and opened for you" is a true statement about the `PostToolUse(ExitPlanMode)` hook, not an unbacked promise; the directive does not claim it is itself enforced.
- **Structure**: one `##` header, one dense paragraph. Down from two paragraphs plus an inline per-type cheatsheet after the 2026-12 split: the cheatsheet, the design-system rule, the `data-aod-*` authoring rules, and the loop detail all live in the `gh-artifact-review` skill now, and the directive names it. Correct layering for a per-turn surface.

## Don't-nerf / right-balance

- **Right time only.** Gated on `artifactToolsEnabled()` (the ai-or-die env trio), so it is injected ONLY when the artifact panel and its tools actually exist. Outside a tab the block is absent and never steers the model toward tools that are not there.
- **Soft-lever role is right.** The mid-conversation "show a comparison" case genuinely cannot be detected by a hook, so a soft steer is the only lever available. Pairing it with the deterministic plan auto-open hook (highest-value case enforced, judgment cases nudged) raises the floor without nerfing.
- **CLAUDE.md-only is defensible.** It is environment-conditional context (only meaningful inside a tab), which is what CLAUDE.md is for. Descendant reach matters (a subagent producing a report should also use the panel), so the mirrored file is the right surface.
- **Placement rule is the load-bearing addition.** The 2026-12 change added the thing the model could not previously infer: authoring is `artifact_create` (server picks the location, so it is reachable by construction), `artifact_open` is for a file that already exists, and `artifact_browse` answers "where does that file live". That removes the failure the whole change set was built around — the model writing a file where the panel cannot see it.

## Findings + verdict

**Finding 1 (RESOLVED, keep the fix):** the earlier version of this directive hardcoded the
`mcp__peers__artifact_*` prefix, so on a `peers` config-key collision the model would have been routed at a
server it does not own. That is fixed: `ARTIFACT_PANEL_DIRECTIVE(peersKey = "peers")`
(`claude-md-injection.ts:70-71`) builds every mention from the injected key, and `src/claude.ts:2044` passes
the same `groupKeys.peers` it uses for the config entries and the peer-awareness snippet. The prior audit
listed this as Important; it is closed. Note the pin: `tests/isolated/claude-md-injection.test.ts` asserts
the rendered text contains `mcp__peers__artifact_create` at the default key while
`tests/injected-skills.test.ts` asserts the skill follows a custom key.

**Finding 2 (positive, keep):** the `artifactToolsEnabled()` gate is exemplary conditional injection; the block
appears only where its tools exist.

**Finding 3 (positive, keep):** the enumerated trigger set plus the explicit "trivial one-line" exclusion is
the right literalness technique for a soft default.

**Finding 4 (RESOLVED, keep the fix):** the directive used to name the loop as `create / await / reply /
end`, omitting `artifact_update`, which is the verb the model reaches for mid-review when the human asks for
a change. The parenthetical now reads `create / await (pass back the cursor) / update / reply / end`, so the
verb spine is complete on the surface the model reads every turn.

**Verdict**: Well-written as a soft steer: positive, explicitly scoped at both ends, correctly gated to the
tab, honest about the plan-hook enforcement without overclaiming enforcement for itself, correctly
parameterized on the resolved group key, and it now names the create-vs-open-vs-browse placement rule that
removes the path-guesswork failure. No open findings.

## Sources

- [Prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-4-best-practices), sections cited: "Tool usage" (dial back aggressive language), "Be clear and direct" (be specific about desired output).

import type { InjectedSkill } from "./index"

export function buildArtifactReviewSkill(peersKey = "peers"): InjectedSkill {
  const toolPrefix = `mcp__${peersKey}__artifact_`
  return {
    name: "gh-artifact-review",
    md: `---
name: gh-artifact-review
description: Reviews plans and artifacts in the ai-or-die panel. Defaults to authoring a self-contained HTML artifact (rich, annotatable, optionally interactive) and opening THAT for the human, then drains feedback with artifact_await, revises, and ends the loop. Use when running inside an ai-or-die tab and there is a plan, comparison, diagram, table, diff, or report the user should see before proceeding.
user-invocable: true
---

# gh-artifact-review: human review in the ai-or-die panel

Use this when you finish a plan or produce something a user should review and you are inside an ai-or-die tab (the \`${toolPrefix}*\` tools drive a live panel). The human can click any block or select text to attach a comment, and can click declarative action controls you emit — both come back to you as typed events.

## Default: present HTML, not raw markdown

HTML is the canonical review artifact — it renders richly and is annotatable element-by-element. When the content is anything visual or structured (a comparison, table, diagram, diff, dashboard, or a plan you want to look polished), **author self-contained HTML** (inline CSS, no external deps, readable typography) and open THAT.

- Plan-mode plans: the panel auto-opens them already rendered to HTML — you do not need to convert them by hand.
- Do not paste raw markdown into an \`.html\`; write real HTML (headings, lists, tables, \`<pre>\` for code). Opening a raw \`.md\` still renders, but a purpose-built HTML artifact reads better and annotates cleanly.

## Two ways to get content into the panel

- **\`${toolPrefix}create\`** — pass the content inline (\`content\` + \`format: "html" | "markdown"\` + a short \`name\`). The server decides where the file goes, inside a root the panel can always read, and opens it. This is the default when you are authoring something for review: no path to invent, no \`open\` that fails because the file landed outside the workspace. Content-addressed, so sending the same content again reuses the same file.
- **\`${toolPrefix}open\`** — point the panel at a file that already exists (a plan on disk, a diff you wrote, a generated report). Prefer a workspace-relative path (\`docs/plan.html\`) or an absolute one; \`~\` expands.

Unsure where a file lives? \`${toolPrefix}browse\` with no \`rootId\` lists the roots the panel can read (and whether each is writable); with a \`rootId\` it lists one directory, paged, dotfiles included.


## When to reach for an artifact

Default to one for anything easier to grasp visually than as terminal prose: plans, design proposals, comparisons / trade-offs, decisions that need the user's input, diagrams / architecture, tables, code diffs, reports. Skip it only for trivial one-line answers.

## Playbooks (what a good artifact of each type contains)

- **plan**: goal, current state, the proposed approach (high-level decisions, not every line), then risks and open questions at the end.
- **comparison**: options as columns, trade-offs as rows, current-vs-target where relevant, and an explicit recommendation. Do not make the reader infer the winner.
- **table**: scannable rows, a sticky header, aligned numeric columns; group/section dense records rather than one flat wall.
- **diagram**: boxes + arrows. Mermaid when automatic layout matters; positioned SVG/CSS when each node needs prose, code, or controls.
- **code / diff**: \`<pre>\` with before/after or unified-diff styling; keep line context tight; call out the changed lines.
- **report / dashboard**: lead with the headline number / verdict, then supporting detail; keep one idea per section.

## Design system

Artifacts stay portable (they must render identically opened standalone), so do not depend on a server-injected theme. Pick the look in priority order: (1) a look the user named; (2) the **subject project's** own design system, its Tailwind / theme config, CSS variables / tokens, component library, or existing styled pages, especially when the artifact previews that app's UI; (3) only when both come up empty, clean readable defaults (system font stack, generous spacing, a single accent).

## Loop

1. Open: \`${toolPrefix}create\` with the HTML content (or \`${toolPrefix}open\` when the file already exists). Pass \`mode:"interactive"\` to \`open\` when the HTML carries \`data-aod-*\` action controls (below). Relay the returned \`viewUrl\` and tell the user to review in the panel.
2. Drain: \`${toolPrefix}await\`. It long-holds for the human's next events and returns \`{events, status, cursor}\`. **Pass the returned \`cursor\` on your next call** so you only receive newer events; if \`events\` is empty, call again with that cursor.
3. Act on each event by \`kind\`:
   - \`comment\` — a free-text note anchored to the artifact (\`selector\`, quoted \`text\`, \`sourceLine\`); apply the requested change at that exact spot.
   - \`action\` — the human clicked a control you emitted (\`action\` verb, \`elementId\`, optional \`value\`; a multi-select submit arrives as one action carrying the selected set). Do what the verb means (approve a step, choose an option, apply a toggle set).
4. Reply: \`${toolPrefix}reply\` with a concise summary of what you changed. Optionally \`${toolPrefix}update\` with the revised content in place (\`html\`, or \`markdown\` when the open artifact is a \`.md\`; a mismatch is rejected), or \`${toolPrefix}refresh\` to reload it after an out-of-band edit. The open review's TARGET IS FIXED: to review a different file, \`${toolPrefix}open\` it (the old \`artifact_update({file})\` retarget is gone).
5. Repeat 2-4 until the user is satisfied; then \`${toolPrefix}end\`. Use \`${toolPrefix}dismiss\` to hide the panel while keeping the review alive (queued feedback preserved) if the user wants it out of the way without ending.

### Push arrival (you do not have to be polling)

When you are idle at the prompt, panel feedback can arrive on its own as a new turn (the tab injects it). Structured actions that answer a pending decision are routed to you directly. Either way, the durable record is the \`${toolPrefix}await\` drain, so when in doubt call \`${toolPrefix}await\` (with your last cursor) to reconcile — it replays anything you missed.

### \`artifact_poll\` (frozen legacy)

\`${toolPrefix}poll\` still resolves for back-compat but returns the OLD payload (human comments only, no structured actions). Prefer \`${toolPrefix}await\`.

## Interactive controls (data-aod-* authoring)

To let the human act on the artifact (not just comment), emit declarative controls; the panel wires them and delivers a typed \`action\` event. No JS in the artifact.

- **choose-one (fires immediately):** each option is a button that posts the moment it is clicked.
  \`<button data-aod-action="choose" data-aod-group="decision-1" data-aod-id="opt-jwt" data-aod-value="jwt">JWT</button>\`
- **multi-select (toggle then submit):** checkboxes sharing a \`data-aod-group\`, plus one submit button with the same group. The submit delivers ONE action carrying \`{group, selected:[{elementId, value?}]}\`.
  \`<input type="checkbox" data-aod-action="check" data-aod-group="opts" data-aod-id="a" data-aod-value="a">\` … \`<button data-aod-action="submit" data-aod-group="opts" data-aod-id="opts-submit">Apply</button>\`
- **plan steps:** \`<li class="aod-step" data-aod-id="plan-step-3" data-source-line="14">\` with per-step \`data-aod-action="approve"/"skip"\` buttons.
- **Required attrs:** \`data-aod-action\` (verb), \`data-aod-id\` (stable, echoed back as \`elementId\`; a control missing it is ignored), optional \`data-aod-value\`. Keep \`data-source-line\` for comment mapping.

## Honest limits

- If a tool errors (e.g. \`NOT_IN_AIORDIE_TAB\`, \`UNREACHABLE\`, \`INVALID_REQUEST\`), report the code/message verbatim; do not claim the panel opened.
- The viewer caps artifact size (10 MB by default). Over the cap a create or update comes back \`TOO_LARGE\` with \`size\` and \`limit\` in bytes: shrink the artifact or ask the user to raise \`AIORDIE_ARTIFACT_MAX_BYTES\` on ai-or-die. A refusal means the panel is NOT showing the new content, so never report it as opened.
- The panel is a review surface, not an approver: outward/irreversible actions still need explicit user confirmation.
`,
  }
}

export const ARTIFACT_REVIEW_SKILL = buildArtifactReviewSkill()

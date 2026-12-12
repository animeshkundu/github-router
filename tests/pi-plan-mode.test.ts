/**
 * Plan mode is emitted as a STRING into the generated `local:gh-router-pi`
 * extension, so nothing in the import graph typechecks it and no string
 * containment assertion can prove it runs. This suite therefore executes the
 * emitted module (same technique as `tests/pi-prompt-brief.test.ts`), hands its
 * default export a stubbed `pi`, and drives the registered handlers directly.
 *
 * What that buys, in order of how easily it would otherwise be missed:
 *   - the emitted JavaScript parses, and every helper that rides
 *     `Function.prototype.toString()` keeps working after the round trip
 *     (a helper that referenced a module-scope name would throw here first);
 *   - plan mode never touches the tool roster: not on entry, not on exit, not
 *     on resume. It must NOT narrow either — pi answers "Tool write not found"
 *     before the `tool_call` hook, so a narrowed writer makes the one-plan-file
 *     exception unreachable. The reachability test below is the regression that
 *     pins it, and it is why this suite drives `tool_call` the way pi does
 *     rather than only asserting on the handler's return value;
 *   - the path gate is the barrier: `edit`/`write` are offered and a call to
 *     them is refused — except for the one pinned plan file;
 *   - `before_agent_start` injects nothing unless plan mode is engaged, and
 *     nothing for a non-`user` message even when it is;
 *   - every new Pi API touch fails open when the host does not provide it.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { buildPiExtensionSource } from "~/lib/pi-extension"
import * as planModeModule from "~/lib/pi-plan-mode"
import type { PiProfileId } from "~/lib/pi-models-settings"
import {
  PLAN_BLOCKED_TOOLS,
  PLAN_CONTEXT_TYPE,
  PLAN_EXEC_TYPE,
  PLAN_MODE_ENTRY,
  PLAN_STATUS_KEY,
  PLAN_WIDGET_KEY,
  applyDoneSteps,
  buildPiPlanModeSection,
  cleanPlanStepText,
  extractDoneSteps,
  extractPlanSteps,
  isPlanFilePath,
  planFilePathForSession,
  planAllStepsComplete,
  planFilePath,
  type PlanStep,
} from "~/lib/pi-plan-mode"

/** Inside `node_modules` so nothing in lint or the test glob ever sees it. */
const SANDBOX = join(process.cwd(), "node_modules", ".cache", "gh-router-pi-plan")

afterAll(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
})

type Handler = (event: unknown, ctx: unknown) => unknown

interface Harness {
  pi: Record<string, unknown>
  // Multiple sections register handlers for the same event. Keep the first
  // registered handler under `handlers` (plan mode is emitted before /add-dir,
  // so plan tests still drive the plan handler) and retain the full list in
  // `handlerLists` for assertions that need every listener.
  handlers: Map<string, Handler>
  handlerLists: Map<string, Handler[]>
  commands: Map<string, { handler: (args: string, ctx: unknown) => unknown }>
  shortcuts: Map<string, { handler: (ctx: unknown) => unknown }>
  tools: { active: string[]; sets: string[][] }
  // `type: "custom"` mirrors what pi writes to the session file; the extension's
  // resume path filters on it, so entries recorded without it would exercise a
  // branch no real host reaches.
  entries: Array<{ type?: "custom"; customType: string; data: unknown }>
  messages: Array<{ customType: string; content: unknown; display?: boolean; options?: unknown }>
  statuses: Map<string, string | undefined>
  widgets: Map<string, string[] | undefined>
  notifications: string[]
}

/**
 * Stub `pi`. `getActiveTools`/`setActiveTools` are backed by a real array so a
 * toggle's restore can be asserted against the snapshot rather than against a
 * copy of the restore logic. Every other member is a recorder.
 */
function stubPi(opts: {
  activeTools?: string[]
  allTools?: string[]
  ui?: Record<string, unknown>
} = {}): Harness {
  const harness: Harness = {
    pi: {},
    handlers: new Map(),
    handlerLists: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    tools: { active: [...(opts.activeTools ?? ["read", "bash", "edit", "write", "grep"])], sets: [] },
    entries: [],
    messages: [],
    statuses: new Map(),
    widgets: new Map(),
    notifications: [],
  }
  const allToolNames = opts.allTools ?? ["read", "bash", "edit", "write", "grep", "find", "ls"]
  const ui = {
    notify: (message: string) => {
      harness.notifications.push(String(message))
    },
    setStatus: (key: string, text: string | undefined) => {
      harness.statuses.set(key, text)
    },
    setWidget: (key: string, content: string[] | undefined) => {
      harness.widgets.set(key, content)
    },
    select: opts.ui?.select ?? (async () => undefined),
    editor: opts.ui?.editor ?? (async () => undefined),
    theme: { fg: (_color: string, text: string) => text },
    ...opts.ui,
  }
  harness.pi = {
    on: (event: string, handler: Handler) => {
      const list = harness.handlerLists.get(event) ?? []
      list.push(handler)
      harness.handlerLists.set(event, list)
      // First registration wins for the legacy single-handler accessor.
      if (!harness.handlers.has(event)) harness.handlers.set(event, handler)
      return () => {}
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => unknown }) => {
      harness.commands.set(name, options)
    },
    registerShortcut: (key: string, options: { handler: (ctx: unknown) => unknown }) => {
      harness.shortcuts.set(key, options)
    },
    registerTool: () => {},
    registerProvider: () => {},
    getActiveTools: () => [...harness.tools.active],
    setActiveTools: (names: string[]) => {
      harness.tools.active = [...names]
      harness.tools.sets.push([...names])
    },
    getAllTools: () => allToolNames.map((name) => ({ name })),
    appendEntry: (customType: string, data: unknown) => {
      // `type: "custom"` mirrors what pi actually writes to the session file —
      // the extension's resume path filters on it, so a stub without it silently
      // tests a branch no real host reaches.
      harness.entries.push({ type: "custom", customType, data })
    },
    sendMessage: (message: unknown, options?: unknown) => {
      const m = message as { customType: string; content: unknown; display?: boolean }
      harness.messages.push({ ...m, options })
    },
    sendUserMessage: () => {},
    getFlag: () => undefined,
  }
  ;(harness as unknown as { ui: unknown }).ui = ui
  return harness
}


/**
 * Pick the plan-mode listener out of a fully composed extension. The plan
 * suite loads `buildPiExtensionSource()` on purpose, so `session_start` and
 * `before_agent_start` also have footer and /add-dir listeners; selecting by
 * this plan-only token makes a wrong match throw instead of silently driving
 * the wrong extension section.
 */
const PLAN_HANDLER_TOKEN = "planUpdateUi"
const PLAN_BRIEF_TOKEN = "gh-router-plan-context"
/** Plan handlers carry one of two plan-only tokens, depending on the event. */
function planHandler(harness: Harness, event: string): Handler {
  const listeners = harness.handlerLists.get(event) ?? []
  const matches = listeners.filter((handler) => {
    const source = String(handler)
    return source.includes(PLAN_HANDLER_TOKEN) || source.includes(PLAN_BRIEF_TOKEN)
  })
  if (matches.length !== 1) {
    throw new Error(`expected one plan handler for ${event}, found ${matches.length}`)
  }
  return matches[0]
}

/** The one session id every default harness reports; `ctxFor` can override. */
const SESSION_ID = "sess-1"
/** The plan path a default harness therefore pins. */
const sessionPlanPath = (sessionId: string = SESSION_ID) => planFilePathForSession(sessionId)

const ctxFor = (harness: Harness, extra: Record<string, unknown> = {}) => {
  const ui = (harness as unknown as { ui: Record<string, unknown> }).ui
  return {
    hasUI: true,
    ui,
    sessionManager: { getEntries: () => [], getSessionId: () => SESSION_ID },
    ...extra,
  }
}

async function loadPlanExtension(name: string, harness: Harness, profileId: PiProfileId = "balanced") {
  const source = buildPiExtensionSource({ profileId })
  mkdirSync(SANDBOX, { recursive: true })
  const file = join(SANDBOX, `${name}.ts`)
  writeFileSync(file, source, "utf8")
  const mod = (await import(file)) as { default: (pi: unknown) => void }
  mod.default(harness.pi)
  return harness
}

const assistantMessage = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
})
const endEvent = (text: string) => ({ type: "agent_end", messages: [assistantMessage(text)] })

describe("plan mode: pure helpers", () => {
  test("command strings are never inspected: there is no allowlist left to fool", () => {
    // This test used to be a 130-line table of read-only commands and the
    // metacharacter tricks that defeated them (`sed -n '1e sh'`,
    // `awk 'BEGIN{system("sh")}'`, `find${IFS}.-delete`), which is exactly why it
    // is gone: a command string cannot be classified by a pattern, and a row
    // added for a new trick never covered the next one. Plan mode now refuses
    // writes by TOOL, so every one of those commands is allowed — and a shell is
    // allowed to do read-only work with it. The guard being deleted is asserted
    // here so a well-meaning revert cannot bring the table back silently.
    const exported = planModeModule as unknown as Record<string, unknown>
    for (const deleted of [
      "isPlanSafeCommand",
      "PLAN_READ_TOOLS",
      "PLAN_BLOCKED_SHELLS",
      "PLAN_MCP_READ_TOOLS",
      "PLAN_BLOCKED_DELEGATION",
      "PLAN_TODO_READ_ACTIONS",
    ]) {
      expect(exported[deleted]).toBeUndefined()
    }
  })

  test("a session's plan path is derived from its id, not chosen", () => {
    // The whole point: two sessions in one repo must not share a plan file.
    // Derived rather than generated because a resumed session has to land back
    // on the file it started, and the id is the only thing stable across resume.
    expect(planFilePathForSession("sess-1")).toBe(".github-router/plans/pi-plan-sess-1/plan.md")
    expect(planFilePathForSession("01a1c84b-2c16-7448-a8d7-ccc499d6059f")).toBe(
      ".github-router/plans/pi-plan-01a1c84b-2c16-7448-a8d7-ccc499d6059f/plan.md",
    )
    // Distinct ids never collide, and the SAME id is a fixed point — that pair
    // is the entire safety argument for parallel sessions and for resume.
    expect(planFilePathForSession("a")).not.toBe(planFilePathForSession("b"))
    expect(planFilePathForSession("sess-1")).toBe(planFilePathForSession("sess-1"))
    // The shape stays one `<slug>` segment under the repository's plans dir, so
    // /gh-plan's `<slug>/plan.md` convention still describes it.
    for (const id of ["a", "sess-1", "x".repeat(80)]) {
      const rel = planFilePathForSession(id)
      expect(rel.startsWith(".github-router/plans/pi-plan")).toBe(true)
      expect(rel.endsWith("/plan.md")).toBe(true)
      expect(rel.split("/")).toHaveLength(4)
    }

    // Sanitization is belt-and-braces (the id is host-generated), but it makes
    // traversal structurally impossible rather than merely unlikely: no
    // separator and no unpunctuated dot-run can survive the segment.
    for (const hostile of ["../../etc/passwd", "a/b", "a\\b", "/abs", "a b", "..a.."]) {
      const rel = planFilePathForSession(hostile)
      const segment = rel.split("/")[2]
      expect(segment.startsWith("pi-plan-")).toBe(true)
      expect(segment).not.toContain("/")
      expect(segment).not.toContain("\\")
      // `..` may appear only as interior punctuation of a literal name
      // (`pi-plan-a.b`), never as a whole segment.
      expect(segment).not.toBe("..")
      expect(segment.startsWith("..")).toBe(false)
      expect(rel.endsWith("/plan.md")).toBe(true)
    }
    // Lossy sanitizing must not merge two legal ids into one file. pi's own id
    // validator admits `.`, so `a.b` and `a-b` can both be real session ids —
    // a naive `replace(/[^A-Za-z0-9_-]/g, "-")` maps them together and hands
    // two sessions the same plan file, which is the bug this path exists to fix.
    expect(planFilePathForSession("a.b")).not.toBe(planFilePathForSession("a-b"))
    expect(planFilePathForSession("a.b")).toBe(".github-router/plans/pi-plan-a.b/plan.md")
    // Anything the sanitizer had to CHANGE carries a digest of the original, so
    // it cannot land on the unaltered id it resembles.
    expect(planFilePathForSession("../../etc/passwd")).toMatch(
      /^\.github-router\/plans\/pi-plan-etc-passwd-[0-9a-f]{8}\/plan\.md$/,
    )
    expect(planFilePathForSession("a b")).not.toBe(planFilePathForSession("a-b"))
    // The 96-char cap is lossy in the same way, so capped ids are distinguished
    // by the id they were truncated from rather than sharing a directory, and
    // the whole path stays bounded however long the id is.
    const longA = "x".repeat(96) + "A"
    const longB = "x".repeat(96) + "B"
    expect(planFilePathForSession(longA)).not.toBe(planFilePathForSession(longB))
    expect(planFilePathForSession("x".repeat(10_000)).length).toBeLessThanOrEqual(160)

    // An id we cannot use falls back to the single shared path, which is the
    // only honest answer: there is nothing per-session to derive.
    // `".."` and `"..."` are the interesting members: they survive as
    // characters but sanitize to an empty slug, so they must NOT produce
    // `pi-plan-...` — a path made of dots is the traversal case wearing a hat.
    for (const empty of ["", "   ", "..", "...", "\u0000\n", null, undefined, 42, {}, []]) {
      expect(planFilePathForSession(empty)).toBe(planFilePath())
    }
  })

  test("the plan file is the only path the write barrier admits", () => {
    const cwd = "/repo"
    const plan = planFilePath()
    expect(plan).toBe(".github-router/plans/pi-plan/plan.md")
    for (const accepted of [
      plan,
      "/repo/" + plan,
      "./" + plan,
      ".github-router/plans/pi-plan/../pi-plan/plan.md",
      "/repo/.github-router//plans/pi-plan/plan.md",
    ]) {
      expect(isPlanFilePath(cwd, accepted, plan)).toBe(true)
    }
    // Everything else — neighbours, parents, look-alikes, and the classic
    // "traversal that lands somewhere else" — is a write, and writes are refused.
    for (const refused of [
      "",
      "   ",
      "plan.md",
      ".github-router/plans/pi-plan/other.md",
      ".github-router/plans/pi-claude-parity/plan.md",
      ".github-router/plans/pi-plan/plan.md.bak",
      ".github-router/plans/pi-plan",
      "../plan.md",
      // Traversal that climbs out and lands somewhere else. (Note that
      // "../repo/<plan>" DOES resolve to the plan file and is correctly
      // admitted — the check is on the resolved path, not the spelling.)
      "../other/" + plan,
      "/repo/.github-router/plans/pi-plan/plan.md/../../secret.ts",
      "/etc/passwd",
      "src/lib/pi-plan-mode.ts",
    ]) {
      expect(isPlanFilePath(cwd, refused, plan)).toBe(false)
    }
    // A non-string argument is a refusal, not a crash.
    expect(isPlanFilePath(cwd, undefined, plan)).toBe(false)
    expect(isPlanFilePath(cwd, 42, plan)).toBe(false)
  })

  test("a plan that numbers from 5 keeps its numbers so [DONE:5] matches", () => {
    const steps = extractPlanSteps("Plan:\n5. Read the launcher\n6. Add the section")
    expect(steps.map((s) => s.step)).toEqual([5, 6])
    // A repeated number still gets a usable key instead of colliding.
    const dupes = extractPlanSteps("Plan:\n1. Read the launcher\n1. Add the section")
    expect(new Set(dupes.map((s) => s.step)).size).toBe(2)
    expect(applyDoneSteps("[DONE:5]", steps)).toBe(1)
    expect(steps[0].completed).toBe(true)
  })

  test("plan steps parse from the LAST Plan: header", () => {
    const text = [
      "Draft plan (thinking):",
      "Plan:",
      "1. draft first step",
      "2. draft second step",
      "",
      "Here is the plan.",
      "Plan:",
      "1. Read the launcher",
      "2. Add the plan-mode section",
      "3. Verify with tests",
    ].join("\n")
    const steps = extractPlanSteps(text)
    expect(steps.map((s) => s.text)).toEqual([
      "Read the launcher",
      "Add the plan-mode section",
      "Verify with tests",
    ])
    expect(steps.map((s) => s.step)).toEqual([1, 2, 3])
    expect(steps.every((s) => s.completed === false)).toBe(true)
  })

  test("the reply shape the brief itself asks for parses", () => {
    // The brief tells the model to write Context / recommended approach /
    // critical files / verification, and to finish with a numbered list. A reply
    // that follows THAT structure is the canonical case, and it used to parse as
    // ZERO steps — which silently disabled the checklist, the "what next?"
    // prompt and the Execute kick. Transcribed from the brief's own sections.
    const reply = [
      "## Context",
      "",
      "Plan mode narrows the tool roster on entry, and pi resolves calls against",
      "that roster before the `tool_call` hook runs.",
      "",
      "## Recommended approach",
      "",
      "### 1. Stop narrowing the writers",
      "Keep the gate, delete the roster mutation.",
      "",
      "### 2. Widen the step parser",
      "Accept the headings the brief already produces.",
      "",
      "## Critical files",
      "",
      "- `src/lib/pi-plan-mode.ts`",
      "- `tests/pi-plan-mode.test.ts`",
      "",
      "## Verification",
      "",
      "1. Run the plan-mode suite.",
      "2. Mutation-check the path gate.",
    ].join("\n")
    const steps = extractPlanSteps(reply)
    // The `## Recommended approach` section is the plan; the `## Verification`
    // list below it is a different section and must not be absorbed.
    expect(steps.map((s) => s.text)).toEqual([
      "Stop narrowing the writers",
      "Widen the step parser",
    ])
    expect(steps.map((s) => s.step)).toEqual([1, 2])
  })

  test("the accepted headings, and the shapes that must not match", () => {
    const numbered = "1. Read the launcher\n2. Add the section"
    expect(extractPlanSteps("Plan:\n" + numbered)).toHaveLength(2)
    expect(extractPlanSteps("## Plan\n" + numbered)).toHaveLength(2) // no colon
    expect(extractPlanSteps("### Plan\n" + numbered)).toHaveLength(2)
    expect(extractPlanSteps("**Plan:**\n" + numbered)).toHaveLength(2)
    expect(extractPlanSteps("## Steps\n" + numbered)).toHaveLength(2)
    expect(extractPlanSteps("## Implementation plan\n" + numbered)).toHaveLength(2)

    // Prose that merely mentions the word must not open a section: the heading
    // has to be alone on its line.
    expect(extractPlanSteps("Steps: we will read the launcher first\n" + numbered)).toHaveLength(0)
    expect(extractPlanSteps("The plan is simple.\n" + numbered)).toHaveLength(0)
    // A numbered list inside a fence is code being shown, not a plan.
    expect(extractPlanSteps("Plan:\n```\n1. not a step\n2. also not\n```\n")).toHaveLength(0)
    // Checkboxes are not the numbered contract; the brief asks for a number.
    expect(extractPlanSteps("## Plan\n- [ ] read the launcher\n- [ ] add the section")).toHaveLength(0)
  })

  test("step text drops markdown but keeps the action verb", () => {
    // Divergence from upstream: the checklist is what the user reads while the
    // plan runs, so "Read the launcher" must not collapse to "Launcher".
    expect(cleanPlanStepText("**Read** the `launcher` module")).toBe("Read the launcher module")
    expect(cleanPlanStepText("  Add   the   section  ")).toBe("Add the section")
  })

  test("done markers mark steps and stop at the first hit per step", () => {
    const steps: PlanStep[] = [
      { step: 1, text: "a", completed: false },
      { step: 2, text: "b", completed: false },
      { step: 3, text: "c", completed: false },
    ]
    expect(extractDoneSteps("[DONE:1] then [DONE 2] and Done: 3")).toEqual([1, 2, 3])
    expect(applyDoneSteps("[DONE:1]\n[DONE:1]\nStep 2 is complete", steps)).toBe(2)
    expect(steps.map((s) => s.completed)).toEqual([true, true, false])
    // A negated sentence must not complete anything.
    expect(extractDoneSteps("Step 3 is not done yet")).toEqual([])
  })

  test("whole-plan completion phrasing", () => {
    expect(planAllStepsComplete("All steps complete.")).toBe(true)
    expect(planAllStepsComplete("The plan is done")).toBe(true)
    expect(planAllStepsComplete("Every step is finished")).toBe(true)
    expect(planAllStepsComplete("Step 2 is complete")).toBe(false)
  })
})

describe("plan mode: emission", () => {
  test("every profile emits the mode, and only host-provided specifiers are imported", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2"] as const) {
      const source = buildPiExtensionSource({ profileId })
      expect(source).toContain('registerCommand("plan"')
      // Shift+Tab is the Claude Code key; the mirror's keybindings.json frees
      // it by emptying pi's app.thinking.cycle binding. Ctrl+Alt+P stays as the
      // fallback for a host whose keybindings we did not write.
      expect(source).toContain('registerShortcut("shift+tab"')
      expect(source).toContain('registerShortcut("ctrl+alt+p"')
      expect(source).toContain('on("tool_call"')
      expect(source).toContain(PLAN_CONTEXT_TYPE)
      expect(source).toContain(PLAN_MODE_ENTRY)
      // Cost contract: no flag surface, so nothing new can reach the model's
      // tool list or the CLI argument parser.
      expect(source).not.toContain('registerFlag("plan"')
      expect(source).not.toContain("pi-agent-core")
    }
  })

  test("the embedded helpers are verbatim copies of the tested functions", () => {
    const section = buildPiPlanModeSection().join("\n")
    expect(section).toContain(isPlanFilePath.toString())
    // The session-path helper rides the same round trip: a module-scope
    // reference inside it would be `undefined` in the emitted copy.
    expect(section).toContain(planFilePathForSession.toString())
    expect(section).toContain(extractPlanSteps.toString())
    expect(section).toContain(applyDoneSteps.toString())
    expect(section).toContain(planAllStepsComplete.toString())
    // A helper is serialized with `toString()`, which carries its body and not
    // its module scope. A regex hoisted to a module-level const compiles fine in
    // this file and throws `PLAN_HEADER_RE is not defined` in the emitted one —
    // which is exactly how the widened parser failed the first time it ran.
    expect(section).not.toContain("PLAN_HEADER_RE")
  })
})

describe("plan mode: generated module runs", () => {
  test("registers commands, shortcut and handlers", async () => {
    const harness = await loadPlanExtension("registers", stubPi())
    // The composed extension also carries other sections' commands (for
    // example /add-dir), so the exact global set is not plan mode's to claim.
    // Pin the plan-scoped name space instead: every command this section owns,
    // and nothing else that looks like one.
    expect([...harness.commands.keys()].filter((name) => name.startsWith("plan")).sort()).toEqual([
      "plan",
      "plan-status",
    ])
    expect([...harness.shortcuts.keys()].sort()).toEqual(["ctrl+alt+p", "shift+tab"])
    for (const event of ["tool_call", "context", "before_agent_start", "turn_end", "agent_end", "session_start"]) {
      expect(harness.handlers.has(event)).toBe(true)
    }
  })

  test("entering and leaving plan mode never touches the tool roster", async () => {
    // A `--tools` narrowing: `grep` was dropped by the caller. Plan mode must
    // not add it back — and must not remove anything either.
    const harness = await loadPlanExtension(
      "restore",
      stubPi({ activeTools: ["read", "bash", "edit", "write"] }),
    )
    const ctx = ctxFor(harness)
    const plan = harness.commands.get("plan")!
    const before = [...harness.tools.active]

    await plan.handler("", ctx)
    expect(harness.tools.active).toEqual(before)
    expect(harness.tools.sets).toHaveLength(0)

    await plan.handler("", ctx)
    expect(harness.tools.active).toEqual(before)
    expect(harness.tools.sets).toHaveLength(0)
  })

  test("REACHABILITY: the writers stay offered, so the path gate can actually fire", async () => {
    // The regression this whole design turns on. Both behaviours are asserted,
    // because either one alone is satisfiable by the broken design:
    //   - `write` is in the ACTIVE set, so pi's dispatcher resolves the call and
    //     reaches `beforeToolCall`. If this fails, pi answers
    //     "Tool write not found" and the plan file below is unwritable.
    //   - the same call is then answered by the handler: refused for any other
    //     path, allowed for the plan file.
    const harness = await loadPlanExtension(
      "reachability",
      stubPi({ activeTools: ["read", "bash", "edit", "write"] }),
    )
    const ctx = ctxFor(harness, { cwd: "/work/repo" })
    const toolCall = harness.handlers.get("tool_call")!
    await harness.commands.get("plan")!.handler("", ctx)

    expect(harness.tools.active).toContain("write")
    expect(harness.tools.active).toContain("edit")
    // Asked through the same host API pi's dispatcher reads, not the harness's
    // own array: the point is that the declared tool list contains `write`.
    const declared = (harness.pi as { getActiveTools: () => string[] }).getActiveTools()
    expect(declared).toContain("write")

    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "# p" } }, ctx),
    ).toBeUndefined()
    expect(
      ((await toolCall({ toolName: "write", input: { path: "src/x.ts", content: "x" } }, ctx)) as {
        block?: boolean
      })?.block,
    ).toBe(true)
  })

  test("only the writer tools are refused; everything else a planner needs runs", async () => {
    const harness = await loadPlanExtension(
      "block-tools",
      stubPi({ activeTools: ["read", "bash", "powershell", "subagent", "todo", "edit", "write"] }),
    )
    const ctx = ctxFor(harness)
    const toolCall = harness.handlers.get("tool_call")!

    // Off: nothing blocked.
    expect(await toolCall({ toolName: "edit", input: { path: "src/x.ts" } }, ctx)).toBeUndefined()

    await harness.commands.get("plan")!.handler("", ctx)

    // Writers are refused by name, whatever the arguments claim.
    for (const toolName of PLAN_BLOCKED_TOOLS) {
      for (const input of [undefined, {}, { path: "src/lib/launch.ts" }, { file_path: "src/a.ts" }]) {
        const result = (await toolCall({ toolName, input }, ctx)) as { block?: boolean }
        expect(result?.block).toBe(true)
      }
    }

    // Everything that is not a writer passes, with no argument inspection at
    // all. Each of these used to be refused by a separate rule: destructive bash
    // by the command table, `powershell` by an asymmetry, `subagent`/`workflow`
    // by the delegation block, MCP servers by namespace, and todo writes by a
    // read-action allowlist. A frontier model told "plan, do not implement" does
    // not need the harness to re-litigate any of it, and each rule cost real
    // planning capability (`git log`, a build, a delegated survey of the repo).
    const allowed: Array<[string, unknown]> = [
      ["bash", { command: "git log --oneline -5" }],
      ["bash", { command: "bun test tests/launch.test.ts" }],
      ["powershell", { command: "Get-ChildItem" }],
      ["subagent", { agent: "Explore", task: "map the launcher" }],
      ["subagent_launch", { agent: "General-Purpose", task: "x" }],
      ["workflow", { script: "..." }],
      ["todo", { action: "create", title: "x" }],
      ["todo", { action: "update", id: "x" }],
      ["mcp__gh_router_peers__implement", {}],
      ["mcp__gh_router_cloudagent__create_job", {}],
      ["tool_search", { query: "mcp" }],
      ["read", { path: "src/lib/launch.ts" }],
      ["grep", { pattern: "SIGWINCH" }],
    ]
    for (const [toolName, input] of allowed) {
      expect(await toolCall({ toolName, input }, ctx)).toBeUndefined()
    }
  })

  test("the pinned plan file is written through the refused tool", async () => {
    // The one exception, end to end: `write` is in PLAN_BLOCKED_TOOLS and is
    // still allowed for exactly this path. Claude Code's plan mode is a
    // one-write mode, and without this the model has no way to produce the
    // artifact the user is meant to read and approve.
    const harness = await loadPlanExtension("plan-file", stubPi())
    const ctx = ctxFor(harness, { cwd: "/work/repo" })
    const toolCall = harness.handlers.get("tool_call")!
    await harness.commands.get("plan")!.handler("", ctx)

    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "# plan" } }, ctx),
    ).toBeUndefined()
    expect(
      await toolCall(
        { toolName: "write", input: { path: "/work/repo/" + sessionPlanPath(), content: "# plan" } },
        ctx,
      ),
    ).toBeUndefined()
    // An edit of the same file is the same permission (upstream's plan file is
    // an editable Doc, not an append-only log).
    expect(
      await toolCall({ toolName: "edit", input: { path: sessionPlanPath(), oldText: "a", newText: "b" } }, ctx),
    ).toBeUndefined()

    // The exception cannot widen: a sibling file, a look-alike, or a traversal
    // out of the directory is a normal write and stays refused.
    for (const path of [
      "src/lib/launch.ts",
      ".github-router/plans/pi-plan/notes.md",
      ".github-router/plans/other/plan.md",
      "plan.md",
      "../plan.md",
      sessionPlanPath() + "/../../evil.ts",
    ]) {
      const result = (await toolCall({ toolName: "write", input: { path, content: "x" } }, ctx)) as {
        block?: boolean
        reason?: string
      }
      expect(result?.block).toBe(true)
      expect(result?.reason).toContain(sessionPlanPath())
    }
    // `apply_patch` has no single target to check, so it has no exception.
    const patch = (await toolCall(
      { toolName: "apply_patch", input: { patch: "*** Begin Patch" } },
      ctx,
    )) as { block?: boolean }
    expect(patch?.block).toBe(true)
  })

  test("the path gate holds on a Windows cwd", async () => {
    // CI runs Windows, and every gate test above uses a POSIX cwd — so the
    // separator and drive-letter branches of `isPlanFilePath` were never
    // exercised against the host they exist for. A gate that admitted
    // `C:\work\repo\.github-router\…` while refusing `…\notes.md` only on POSIX
    // would be a plan-mode bypass on a platform we ship.
    const harness = await loadPlanExtension("win-cwd", stubPi())
    const ctx = ctxFor(harness, { cwd: "C:\\work\\repo" })
    const toolCall = harness.handlers.get("tool_call")!
    await harness.commands.get("plan")!.handler("", ctx)
    const rel = sessionPlanPath()

    // The plan file, spelled every way a model actually spells it on Windows:
    // backslashes, forward slashes, mixed, an absolute path, and `.\`-prefixed.
    const win = rel.split("/").join("\\")
    const admitted = [
      win,
      rel,
      rel.replace("/", "\\"),
      "C:\\work\\repo\\" + win,
      "C:/work/repo/" + rel,
      ".\\" + win,
    ]
    // The paths must actually DIFFER from one another, or this loop proves only
    // that one spelling works (the others could be silently identical strings).
    expect(new Set(admitted).size).toBe(admitted.length)
    for (const path of admitted) {
      expect(await toolCall({ toolName: "write", input: { path, content: "# p" } }, ctx), path).toBeUndefined()
    }

    // Close, but not it. `..` segments that climb out, a sibling file, another
    // drive, a UNC share, another session's directory, and a look-alike.
    const refused = [
      "src\\x.ts",
      "plan.md",
      "notes.md",
      ".github-router\\plans\\pi-plan\\notes.md",
      ".github-router\\plans\\pi-plan-sess-B\\plan.md",
      win + "\\..\\..\\evil.ts",
      "..\\..\\evil.ts",
      "D:\\work\\repo\\" + win,
      "\\\\server\\share\\repo\\" + win,
      "C:\\work\\other\\" + win,
      win + ".bak",
    ]
    for (const path of refused) {
      const result = (await toolCall({ toolName: "write", input: { path, content: "x" } }, ctx)) as {
        block?: boolean
      }
      expect(result?.block, path).toBe(true)
    }
  })

  test("two sessions in one repo cannot write each other's plan", async () => {
    // The regression this change exists for. Before the fix both sessions
    // resolved the SAME path, so the gate admitted both and the second plan
    // silently replaced the first — no error, no warning, no trace. Asserted in
    // BOTH directions, because a gate that refuses everything would also make
    // the one-directional version pass.
    const harnessA = await loadPlanExtension("sessions-a", stubPi())
    const harnessB = await loadPlanExtension("sessions-b", stubPi())
    const ctxA = ctxFor(harnessA, { cwd: "/work/repo" })
    const ctxB = ctxFor(harnessB, {
      cwd: "/work/repo",
      sessionManager: { getEntries: () => [], getSessionId: () => "sess-B" },
    })
    const callA = harnessA.handlers.get("tool_call")!
    const callB = harnessB.handlers.get("tool_call")!
    await harnessA.commands.get("plan")!.handler("", ctxA)
    await harnessB.commands.get("plan")!.handler("", ctxB)

    expect(sessionPlanPath("sess-1")).not.toBe(sessionPlanPath("sess-B"))

    // Own file: allowed.
    expect(
      await callA({ toolName: "write", input: { path: sessionPlanPath("sess-1"), content: "A" } }, ctxA),
    ).toBeUndefined()
    expect(
      await callB({ toolName: "write", input: { path: sessionPlanPath("sess-B"), content: "B" } }, ctxB),
    ).toBeUndefined()

    // The other session's file: refused, and the refusal names THIS session's
    // path so the model is told where to go instead of only where it cannot.
    for (const [call, ctx, other] of [
      [callA, ctxA, sessionPlanPath("sess-B")],
      [callB, ctxB, sessionPlanPath("sess-1")],
    ] as const) {
      for (const toolName of ["write", "edit"]) {
        const result = (await call({ toolName, input: { path: other, content: "x", oldText: "a", newText: "b" } }, ctx)) as {
          block?: boolean
          reason?: string
        }
        expect(result?.block).toBe(true)
        expect(result?.reason).not.toContain(other)
      }
    }

    // The shared fallback path is nobody's file while a session id exists, so
    // it is refused too — otherwise a session could still clobber the one place
    // an id-less host would write.
    for (const [call, ctx] of [
      [callA, ctxA],
      [callB, ctxB],
    ] as const) {
      expect(
        ((await call({ toolName: "write", input: { path: planFilePath(), content: "x" } }, ctx)) as {
          block?: boolean
        })?.block,
      ).toBe(true)
    }
  })

  test("a resumed session lands back on the file it started", async () => {
    // Resume stability is what makes the derived path safe: if a resumed
    // session resolved a different file, the plan it wrote would be orphaned
    // behind a brief that promises "this one plan file".
    const harness = await loadPlanExtension("resume-path", stubPi())
    const toolCall = harness.handlers.get("tool_call")!
    const plan = harness.commands.get("plan")!
    const sessionStart = planHandler(harness, "session_start")

    // A first session writes its plan.
    const first = ctxFor(harness, { cwd: "/work/repo" })
    await plan.handler("", first)
    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "# p" } }, first),
    ).toBeUndefined()

    // Resuming with the SAME id after a session_start still writes there.
    await sessionStart({}, first)
    await plan.handler("", first)
    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "# p" } }, first),
    ).toBeUndefined()

    // A different id on the same module instance re-resolves: session_start is
    // the point where the path is allowed to change.
    const second = ctxFor(harness, {
      cwd: "/work/repo",
      sessionManager: { getEntries: () => [], getSessionId: () => "sess-2" },
    })
    await sessionStart({}, second)
    await plan.handler("", second)
    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath("sess-2"), content: "# p" } }, second),
    ).toBeUndefined()
    expect(
      ((await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "x" } }, second)) as {
        block?: boolean
      })?.block,
    ).toBe(true)
  })

  test("a fork inherits the plan state but not the right to write the parent's file", async () => {
    // Pi copies the parent's entries (including our PLAN_MODE_ENTRY) into the
    // forked session and gives it a NEW id, so the fork resumes in plan mode
    // with the parent's steps — while its own plan file has never been written.
    // That combination is the one place the two per-session designs collide, so
    // it is pinned: the inherited state must not come with the inherited path.
    const parent = await loadPlanExtension("fork-parent", stubPi())
    const parentCtx = ctxFor(parent, { cwd: "/work/repo" })
    await parent.commands.get("plan")!.handler("", parentCtx)
    const saved = parent.entries[parent.entries.length - 1]
    expect(saved.customType).toBe(PLAN_MODE_ENTRY)

    // The fork: same harness shape, new session id, the parent's entry copied in.
    const fork = await loadPlanExtension("fork-child", stubPi())
    const forkCtx = ctxFor(fork, {
      cwd: "/work/repo",
      sessionManager: { getEntries: () => [saved], getSessionId: () => "sess-fork" },
    })
    await planHandler(fork, "session_start")({ type: "session_start", reason: "fork" }, forkCtx)

    // Plan mode carried over...
    expect(fork.statuses.get(PLAN_STATUS_KEY)).toBe("⏸ plan")
    // ...but the writable path is the fork's own, which does not exist yet.
    const toolCall = fork.handlers.get("tool_call")!
    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath("sess-fork"), content: "# f" } }, forkCtx),
    ).toBeUndefined()
    // The parent's plan is refused, in the fork's own words — a fork cannot
    // rewrite the plan it branched from, which is what makes forking safe.
    const blocked = (await toolCall(
      { toolName: "write", input: { path: sessionPlanPath(), content: "# f" } },
      forkCtx,
    )) as { block?: boolean; reason?: string }
    expect(blocked?.block).toBe(true)
    expect(blocked?.reason).toContain(sessionPlanPath("sess-fork"))
    expect(blocked?.reason).not.toContain(sessionPlanPath())
    // And the brief names the fork's file, so the model is not told to revise a
    // file it is not allowed to touch.
    const brief = (
      (await planHandler(fork, "before_agent_start")({ messageType: "user", prompt: "hi" }, forkCtx)) as {
        message?: { content: string }
      }
    ).message!.content
    expect(brief).toContain(sessionPlanPath("sess-fork"))
    expect(brief).not.toContain(sessionPlanPath())
  })

  test("the notify, the status line and the brief all name the session's file", async () => {
    // Four read sites, one resolver. Asserted together because the failure mode
    // of a missed site is not a crash — it is a UI confidently naming somebody
    // else's file, which is exactly how the shared-path bug stayed invisible.
    const harness = await loadPlanExtension("path-sites", stubPi())
    const ctx = ctxFor(harness, { cwd: "/work/repo" })
    const n = harness.notifications.length
    await harness.commands.get("plan")!.handler("", ctx)
    expect(harness.notifications.slice(n).join("\n")).toContain(sessionPlanPath())
    expect(harness.notifications.slice(n).join("\n")).not.toContain(planFilePath())

    const beforeStatus = harness.notifications.length
    await harness.commands.get("plan-status")!.handler("", ctx)
    const status = harness.notifications.slice(beforeStatus).join("\n")
    expect(status).toContain(sessionPlanPath())
    expect(status).not.toContain(planFilePath())

    const brief = (
      (await harness.handlers.get("before_agent_start")!({ messageType: "user", prompt: "hi" }, ctx)) as {
        message?: { content: string }
      }
    ).message!.content
    expect(brief).toContain(sessionPlanPath())
    expect(brief).not.toContain(planFilePath())
  })

  test("a host that cannot report a session id falls back instead of throwing", async () => {
    // The fail-open rule every new API touch follows. A host without
    // getSessionId, a throwing one, and a non-string return are all the same
    // answer: the shared fallback path, which is exactly the old behaviour.
    // `sessionManager: undefined` on purpose: `ctxFor` spreads this over its
    // default harness, so an omitted key would silently keep `sess-1` and the
    // case would prove nothing.
    const cases: Array<[string, unknown]> = [
      ["no sessionManager", { sessionManager: undefined }],
      ["no getSessionId", { sessionManager: {} }],
      ["getSessionId throws", { sessionManager: { getSessionId: () => { throw new Error("nope") } } }],
      ["getSessionId returns undefined", { sessionManager: { getSessionId: () => undefined } }],
      ["getSessionId returns empty", { sessionManager: { getEntries: () => [], getSessionId: () => "" } }],
    ]
    for (const [name, extra] of cases) {
      const harness = await loadPlanExtension(`fallback-${name.replace(/\W+/g, "-")}`, stubPi())
      const ctx = ctxFor(harness, { cwd: "/work/repo", ...(extra as Record<string, unknown>) })
      await harness.commands.get("plan")!.handler("", ctx)
      const toolCall = harness.handlers.get("tool_call")!
      expect(
        await toolCall({ toolName: "write", input: { path: planFilePath(), content: "# p" } }, ctx),
      ).toBeUndefined()
    }
  })

  test("the plan file is still writable after a toggle round trip", async () => {
    // Guards against the exception being wired to a closure that the exit path
    // resets: a second planning session must behave like the first.
    const harness = await loadPlanExtension("plan-file-roundtrip", stubPi())
    const ctx = ctxFor(harness, { cwd: "/work/repo" })
    const plan = harness.commands.get("plan")!
    const toolCall = harness.handlers.get("tool_call")!

    await plan.handler("", ctx)
    await plan.handler("", ctx)
    await plan.handler("", ctx)
    expect(
      await toolCall({ toolName: "write", input: { path: sessionPlanPath(), content: "x" } }, ctx),
    ).toBeUndefined()
    expect(
      ((await toolCall({ toolName: "write", input: { path: "src/x.ts", content: "x" } }, ctx)) as {
        block?: boolean
      })?.block,
    ).toBe(true)
  })

  test("before_agent_start injects nothing at rest and nothing for a non-user turn", async () => {
    const harness = await loadPlanExtension("inject-gate", stubPi())
    const ctx = ctxFor(harness)
    const before = harness.handlers.get("before_agent_start")!

    expect(await before({ messageType: "user", prompt: "hi" }, ctx)).toBeUndefined()

    await harness.commands.get("plan")!.handler("", ctx)
    expect(await before({ messageType: "custom", message: {} }, ctx)).toBeUndefined()

    const result = (await before({ messageType: "user", prompt: "hi" }, ctx)) as {
      message?: { customType: string; content: string; display?: boolean }
    }
    expect(result?.message?.customType).toBe(PLAN_CONTEXT_TYPE)
    expect(result?.message?.display).toBe(false)
    expect(result?.message?.content).toContain("[PLAN MODE ACTIVE]")
    expect(result?.message?.content).not.toContain("systemPrompt")
  })

  test("the injected brief carries the frontier planning contract", async () => {
    // The prompt IS the mechanism now: with the command table gone, these
    // sentences are what keeps a capable model in planning mode. Pinning them
    // keeps a future edit from quietly dropping the parts that matter.
    const harness = await loadPlanExtension("brief", stubPi())
    const ctx = ctxFor(harness)
    await harness.commands.get("plan")!.handler("", ctx)
    const result = (await harness.handlers.get("before_agent_start")!(
      { messageType: "user", prompt: "hi" },
      ctx,
    )) as { message?: { content: string } }
    const brief = result.message!.content

    // The closed door, the one exception, and the precedence claim.
    expect(brief).toContain("[PLAN MODE ACTIVE]")
    expect(brief).toContain("must not edit files")
    expect(brief).toContain("supersedes")
    expect(brief).toContain(sessionPlanPath())
    // Everything else is explicitly open, so the model does not under-use its
    // tools now that no allowlist tells it what is read-only.
    expect(brief).toContain("Read, search, and run read-only commands")
    // Claude Code's five phases, compressed: reuse, ask once, decision-complete
    // design, the plan file's sections, and hand over.
    expect(brief).toContain("what already exists")
    expect(brief).toContain("never")
    expect(brief).toContain("no open decisions left")
    expect(brief).toContain("recommended approach only")
    expect(brief).toContain("verification")
    // Codex's strict-mode rule and the approval norm.
    expect(brief).toContain("Do NOT open an ask_user")
    expect(brief).toContain("Leaving plan mode is")
    // Codex's planning-vs-doing test, in one sentence.
    expect(brief).toContain("DOING the work")
    // The brief and the parser are one contract: the checklist cannot paint
    // without a numbered list in the reply, so the brief has to ask for one.
    // Pinned as containment, not as a comment, because this line went missing
    // once and the whole tail of the feature — widget, "what next?" prompt, the
    // Execute kick — silently stopped being reachable.
    expect(brief).toContain("numbered list of the steps")
    // The brief must never grow into the enumeration it replaced.
    expect(brief.length).toBeLessThan(2600)
  })

  test("the status badge and checklist widget follow the mode", async () => {
    const harness = await loadPlanExtension("ui", stubPi())
    const ctx = ctxFor(harness)

    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()

    await harness.commands.get("plan")!.handler("", ctx)
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toContain("plan")
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()

    // A parsed plan paints the checklist above the editor.
    await harness.handlers.get("agent_end")!(
      endEvent("Plan:\n1. Read the launcher\n2. Add the section"),
      ctxFor(harness, { ui: { ...(harness as unknown as { ui: object }).ui, select: async () => "Stay in plan mode" } }),
    )
    const widget = harness.widgets.get(PLAN_WIDGET_KEY)
    expect(widget).toHaveLength(2)
    expect(widget![0]).toContain("Read the launcher")

    await harness.commands.get("plan")!.handler("", ctx)
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toBeUndefined()
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()
  })

  test("a second agent_end does not open a second prompt or re-kick the plan", async () => {
    // A queued follow-up run (or the execution kick itself) also ends here. Two
    // prompts would let two Execute answers each post an execution message,
    // resetting progress and paying for a redundant turn.
    let prompts = 0
    const harness = await loadPlanExtension(
      "double-prompt",
      stubPi({
        activeTools: ["read", "bash", "edit", "write"],
        ui: {
          select: async () => {
            prompts++
            return "Execute the plan (track progress)"
          },
        },
      }),
    )
    const ctx = ctxFor(harness)
    await harness.commands.get("plan")!.handler("", ctx)
    const agentEnd = harness.handlers.get("agent_end")!
    const event = endEvent("Plan:\n1. Read the launcher\n2. Add the section")

    await agentEnd(event, ctx)
    await agentEnd(event, ctx)
    // One prompt for the planning run; the second call is in execution mode and
    // therefore never reaches the select at all.
    expect(prompts).toBe(1)
    expect(harness.messages.filter((m) => m.customType === PLAN_EXEC_TYPE)).toHaveLength(1)
  })

  test("a toggle during execution restores tools and stops the tracking", async () => {
    const harness = await loadPlanExtension(
      "toggle-executing",
      stubPi({
        activeTools: ["read", "bash", "edit", "write"],
        ui: { select: async () => "Execute the plan (track progress)" },
      }),
    )
    const ctx = ctxFor(harness)
    const plan = harness.commands.get("plan")!
    await plan.handler("", ctx)
    await harness.handlers.get("agent_end")!(
      endEvent("Plan:\n1. Read the launcher\n2. Add the section"),
      ctx,
    )
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toContain("/")

    // Leaving mid-execution is the same exit as leaving during planning: the
    // mode must not stay "executing" with a live badge and no plan.
    await plan.handler("", ctx)
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toBeUndefined()
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()
    // With the mode off, a turn_end must not keep persisting progress.
    const persisted = harness.entries.length
    await harness.handlers.get("turn_end")!({ message: assistantMessage("[DONE:1]") }, ctx)
    expect(harness.entries.length).toBe(persisted)
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
  })

  test("a toggle while the prompt is open cancels the Execute answer", async () => {
    // The select is a real await: the user can leave plan mode while it is up.
    // Honouring the stale answer then would silently re-enter plan execution.
    let release: (value: string | undefined) => void = () => {}
    const pending = new Promise<string | undefined>((resolve) => {
      release = resolve
    })
    const harness = await loadPlanExtension(
      "toggle-during-prompt",
      stubPi({
        activeTools: ["read", "bash", "edit", "write"],
        ui: { select: async () => pending },
      }),
    )
    const ctx = ctxFor(harness)
    const plan = harness.commands.get("plan")!
    await plan.handler("", ctx)
    const pendingEnd = harness.handlers.get("agent_end")!(
      endEvent("Plan:\n1. Read the launcher\n2. Add the section"),
      ctx,
    )
    await plan.handler("", ctx)
    release("Execute the plan (track progress)")
    await pendingEnd
    expect(harness.messages.filter((m) => m.customType === PLAN_EXEC_TYPE)).toHaveLength(0)
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
  })

  test("executing the plan restores tools, tracks [DONE:n], and completes", async () => {
    const harness = await loadPlanExtension(
      "execute",
      stubPi({
        activeTools: ["read", "bash", "edit", "write"],
        ui: { select: async () => "Execute the plan (track progress)" },
      }),
    )
    const planCtx = ctxFor(harness)
    await harness.commands.get("plan")!.handler("", planCtx)
    // Entering did not narrow: the roster is the caller's, untouched. Writes are
    // stopped by the gate, not by hiding the tool.
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])

    await harness.handlers.get("agent_end")!(
      endEvent("Plan:\n1. Read the launcher\n2. Add the section"),
      ctxFor(harness),
    )
    // Execution restored the caller's tool set verbatim.
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
    // Two follow-ups: the visible step list and the triggerTurn execution kick.
    expect(harness.messages.map((m) => m.customType)).toContain("gh-router-plan-list")
    expect(harness.messages.map((m) => m.customType)).toContain(PLAN_EXEC_TYPE)

    // turn_end marks progress from a [DONE:n] tag.
    await planHandler(harness, "turn_end")(
      { message: assistantMessage("Did it. [DONE:1]") },
      ctxFor(harness),
    )
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toContain("1/2")

    // The final message's summary phrasing finishes the remaining step.
    await harness.handlers.get("agent_end")!(
      { type: "agent_end", messages: [assistantMessage("All steps complete.")] },
      ctxFor(harness),
    )
    expect(harness.messages.map((m) => m.customType)).toContain("gh-router-plan-done")
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()
  })

  test("stale plan context is filtered out only when both modes are off", async () => {
    const harness = await loadPlanExtension("context-filter", stubPi())
    const context = harness.handlers.get("context")!
    const messages = [
      { role: "user", content: "do the thing" },
      { role: "custom", customType: PLAN_CONTEXT_TYPE, content: "[PLAN MODE ACTIVE]" },
      { role: "user", content: [{ type: "text", text: "[PLAN MODE ACTIVE] ..." }] },
      { role: "user", content: [{ type: "text", text: "[EXECUTING PLAN - full tool access enabled] ..." }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ]
    // Both markers go: a later turn must not still believe it is read-only OR
    // mid-execution. A user message that merely mentions plans survives.
    const atRest = (await context({ type: "context", messages }, ctxFor(harness))) as {
      messages: unknown[]
    }
    expect(atRest.messages).toHaveLength(2)

    await harness.commands.get("plan")!.handler("", ctxFor(harness))
    // While planning, the read-only block survives (the run depends on it) but a
    // flattened EXECUTION notice does not: the two instructions contradict each
    // other, and the live mode is the one telling the truth.
    const planning = (await context({ type: "context", messages }, ctxFor(harness))) as {
      messages: Array<{ content: unknown }>
    }
    // Everything but the execution notice survives; `[PLAN MODE ACTIVE]` is
    // still the truth while planning, flattened or not.
    expect(planning.messages).toHaveLength(4)
    expect(JSON.stringify(planning.messages)).toContain("[PLAN MODE ACTIVE]")
    expect(JSON.stringify(planning.messages)).not.toContain("[EXECUTING PLAN")
  })

  test("only the newest plan block survives while the mode is active", async () => {
    // before_agent_start messages are appended AND persisted per run, so a
    // 20-turn planning session would otherwise carry 20 copies of the same
    // instructions into every request. Older copies are dropped; the newest one
    // stays, because the active run depends on it.
    const harness = await loadPlanExtension("context-dedupe", stubPi())
    const context = harness.handlers.get("context")!
    await harness.commands.get("plan")!.handler("", ctxFor(harness))

    const messages = [
      { role: "user", content: "first" },
      { role: "custom", customType: PLAN_CONTEXT_TYPE, content: "[PLAN MODE ACTIVE] v1" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "second" },
      { role: "custom", customType: PLAN_CONTEXT_TYPE, content: "[PLAN MODE ACTIVE] v2" },
    ]
    const out = (await context({ type: "context", messages }, ctxFor(harness))) as {
      messages: Array<{ content: unknown }>
    }
    expect(out.messages).toHaveLength(4)
    expect(String(out.messages[3].content)).toContain("v2")
  })

  test("resume restores state without touching the roster", async () => {
    const harness = stubPi({ activeTools: ["read", "bash", "edit", "write"] })
    const entries = [
      {
        type: "custom",
        customType: PLAN_MODE_ENTRY,
        data: {
          enabled: true,
          executing: false,
          steps: [{ step: 1, text: "Read the launcher", completed: false }],
        },
      },
    ]
    mkdirSync(SANDBOX, { recursive: true })
    const file = join(SANDBOX, "resume.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "balanced" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    mod.default(harness.pi)

    await planHandler(harness, "session_start")(
      { type: "session_start" },
      ctxFor(harness, { sessionManager: { getEntries: () => entries } }),
    )
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toContain("plan")
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toHaveLength(1)
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
    expect(harness.tools.sets).toHaveLength(0)

    await harness.commands.get("plan")!.handler("", ctxFor(harness))
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
    expect(harness.tools.sets).toHaveLength(0)
  })

  test("resuming under a narrower launch cannot widen the roster", async () => {
    // The old design stored `toolsBeforePlan` and re-applied it on session_start,
    // so a session saved under `--tools read,bash,edit` resurrected `edit` in a
    // launch that had deliberately dropped it. Disclosure of a withheld tool is a
    // security-adjacent failure, so it is pinned even though the field is gone:
    // plans restore state, they never install a roster.
    const harness = stubPi({ activeTools: ["read", "bash"] })
    const entries = [
      {
        type: "custom",
        customType: PLAN_MODE_ENTRY,
        data: {
          enabled: true,
          executing: false,
          steps: [{ step: 1, text: "Read the launcher", completed: false }],
          // A stale snapshot from a wider launch. It must be ignored, not applied.
          toolsBeforePlan: ["read", "bash", "grep", "edit", "write"],
        },
      },
    ]
    mkdirSync(SANDBOX, { recursive: true })
    const file = join(SANDBOX, "resume-narrow.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "balanced" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    mod.default(harness.pi)

    await planHandler(harness, "session_start")(
      { type: "session_start" },
      ctxFor(harness, { sessionManager: { getEntries: () => entries } }),
    )
    expect(harness.tools.active).toEqual(["read", "bash"])
    expect(harness.tools.sets).toHaveLength(0)
    // And leaving later still does not hand back the withheld tools.
    await harness.commands.get("plan")!.handler("", ctxFor(harness))
    expect(harness.tools.active).toEqual(["read", "bash"])
  })

  test("a fresh session clears plan state instead of inheriting the old session's", async () => {
    const harness = await loadPlanExtension(
      "fresh-session",
      stubPi({ activeTools: ["read", "bash", "edit", "write"] }),
    )
    const ctx = ctxFor(harness)
    await harness.commands.get("plan")!.handler("", ctx)
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toBe("⏸ plan")

    // /new (or a fork into an empty branch) hands `session_start` a session with
    // no plan entry. Carrying the flags over would leave a badge claiming a mode
    // that is not restricting anything, and a snapshot taken from the OLD roster.
    await planHandler(harness, "session_start")(
      { type: "session_start", reason: "new" },
      ctxFor(harness, { sessionManager: { getEntries: () => [] } }),
    )
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toBeUndefined()
    expect(harness.widgets.get(PLAN_WIDGET_KEY)).toBeUndefined()
    // The live roster is un-restricted too, not just the flags: otherwise a new
    // session is read-only with no badge and no way to toggle out of it.
    expect(harness.tools.active).toEqual(["read", "bash", "edit", "write"])
    const toolCall = harness.handlers.get("tool_call")!
    expect(await toolCall({ toolName: "edit", input: {} }, ctx)).toBeUndefined()
  })

  test("a host without the newer APIs degrades instead of throwing", async () => {
    const harness = stubPi()
    // Simulate an older/leaner Pi: no getAllTools, no setActiveTools, no theme,
    // and a sessionManager whose getEntries throws.
    delete (harness.pi as Record<string, unknown>).getAllTools
    delete (harness.pi as Record<string, unknown>).setActiveTools
    const ui = (harness as unknown as { ui: Record<string, unknown> }).ui
    delete ui.theme
    mkdirSync(SANDBOX, { recursive: true })
    const file = join(SANDBOX, "degraded.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "balanced" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    expect(() => mod.default(harness.pi)).not.toThrow()

    const ctx = ctxFor(harness, {
      sessionManager: {
        getEntries: () => {
          throw new Error("nope")
        },
      },
    })
    await harness.commands.get("plan")!.handler("", ctx)
    expect(harness.statuses.get(PLAN_STATUS_KEY)).toBe("⏸ plan")
    expect(await planHandler(harness, "session_start")({}, ctx)).toBeUndefined()
  })
})

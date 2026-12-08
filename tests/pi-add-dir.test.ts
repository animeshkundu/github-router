import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildPiExtensionSource } from "~/lib/pi-extension"
import {
  ADD_DIR_ENTRY,
  ADD_DIR_SECTION,
  ADD_DIR_STATUS_KEY,
  addDirIsWithin,
  addDirMerge,
  addDirRemove,
  buildPiAddDirSection,
  normalizeAddedDir,
  splitAddDirArgs,
} from "~/lib/pi-add-dir"
import type { PiProfileId } from "~/lib/pi-models-settings"

const SANDBOX = join(process.cwd(), "node_modules", ".cache", "gh-router-pi-add-dir")
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

type Handler = (event: unknown, ctx: unknown) => unknown
interface Harness {
  pi: Record<string, unknown>
  ui: Record<string, unknown>
  handlers: Map<string, Handler>
  handlerLists: Map<string, Handler[]>
  /** Every handler Pi would run for an event, in registration order. */
  fire?: (event: string, event2: unknown, ctx: unknown) => Promise<void>
  commands: Map<string, RegisteredCommand>
  entries: Array<{ type: "custom"; customType: string; data: unknown }>
  notifications: string[]
  statuses: Map<string, string | undefined>
  activeTools: string[]
  setCalls: number
}

type RegisteredCommand = {
  description?: string
  getArgumentCompletions?: (prefix: string, ctx?: unknown) => unknown
  handler: (args: string, ctx: unknown) => unknown
}

/** Real directories on disk, so the emitted fs.statSync gate can be exercised. */
const WORK = mkdtempSync(join(tmpdir(), "gh-router-add-dir-"))
const EXTRA = join(WORK, "extra")
const NESTED = join(EXTRA, "nested")
const WITH_SPACE = join(WORK, "with space")
const FILE = join(WORK, "not-a-dir.txt")
mkdirSync(NESTED, { recursive: true })
mkdirSync(WITH_SPACE)
writeFileSync(FILE, "x", "utf8")
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

function stubPi(opts: { select?: (...args: unknown[]) => unknown } = {}): Harness {
  const harness: Harness = {
    pi: {},
    handlers: new Map(),
    handlerLists: new Map(),
    commands: new Map(),
    entries: [],
    notifications: [],
    statuses: new Map(),
    activeTools: ["read", "write", "edit", "grep", "find", "ls", "bash"],
    setCalls: 0,
    ui: {
      notify: (text: string) => harness.notifications.push(String(text)),
      setStatus: (key: string, text?: string) => harness.statuses.set(key, text),
      select: opts.select ?? (async () => undefined),
    },
  }
  harness.pi = {
    registerCommand: (name: string, spec: RegisteredCommand) => {
      harness.commands.set(name, spec)
    },
    on: (event: string, handler: Handler) => {
      // Pi runs EVERY registration for an event, so the harness keeps the list.
      // `handlers` stays as the last-registered accessor the other assertions
      // use; `fire` is what the multi-section events need, because the generated
      // extension registers session_start for the plan, add-dir and paste
      // sections too and a last-wins map would silently skip two of them.
      const list = harness.handlerLists.get(event) ?? []
      list.push(handler)
      harness.handlerLists.set(event, list)
      harness.handlers.set(event, handler)
      return () => {}
    },
    appendEntry: (customType: string, data: unknown) => {
      harness.entries.push({ type: "custom", customType, data })
    },
    getActiveTools: () => [...harness.activeTools],
    setActiveTools: (tools: string[]) => {
      harness.setCalls++
      harness.activeTools = [...tools]
    },
  }
  // Assigned after the literal so the interface can require it without forcing
  // every field of a partially-stubbed harness to declare it up front.
  harness.fire = async (event, event2, ctx) => {
    for (const handler of harness.handlerLists.get(event) ?? []) await handler(event2, ctx)
  }
  return harness
}

const norm = (p: string) => p.replace(/\\/g, "/")
/** Pi resolves absolute paths through resolveToCwd, so test a forward-slash form. */
const abs = (p: string) => norm(p)

const ctxFor = (h: Harness, extra: Record<string, unknown> = {}) => ({
  cwd: WORK,
  hasUI: true,
  ui: h.ui,
  sessionManager: { getEntries: () => [] },
  ...extra,
})

async function loadExtension(name: string, harness: Harness, profileId: PiProfileId = "local") {
  const source = buildPiExtensionSource({ profileId })
  mkdirSync(SANDBOX, { recursive: true })
  const file = join(SANDBOX, `${name}.ts`)
  writeFileSync(file, source, "utf8")
  const mod = (await import(file)) as { default: (pi: unknown) => void }
  mod.default(harness.pi)
  return harness
}

const addDir = (h: Harness, args: string, ctx = ctxFor(h)) => h.commands.get("add-dir")!.handler(args, ctx)

describe("add-dir: pure helpers", () => {
  test("argument parsing handles quoted paths and both subcommand aliases", () => {
    expect(splitAddDirArgs(`"${WITH_SPACE}" ${EXTRA}`)).toEqual({ action: "add", paths: [WITH_SPACE, EXTRA] })
    expect(splitAddDirArgs("  one   two  ")).toEqual({ action: "add", paths: ["one", "two"] })
    expect(splitAddDirArgs("list")).toEqual({ action: "list", paths: [] })
    expect(splitAddDirArgs("ls")).toEqual({ action: "list", paths: [] })
    expect(splitAddDirArgs(`remove "${WITH_SPACE}"`)).toEqual({ action: "remove", paths: [WITH_SPACE] })
    expect(splitAddDirArgs("rm /tmp/a")).toEqual({ action: "remove", paths: ["/tmp/a"] })
    expect(splitAddDirArgs("")).toEqual({ action: "add", paths: [] })
    expect(splitAddDirArgs(undefined)).toEqual({ action: "add", paths: [] })
    // A backslash is a path separator, not an escape: Windows paths survive.
    expect(splitAddDirArgs("C:\\work\\src")).toEqual({ action: "add", paths: ["C:\\work\\src"] })
  })

  test("normalization expands ~, resolves relative, and unifies both platforms", () => {
    expect(normalizeAddedDir("~", "/work", "/home/alice")).toBe("/home/alice")
    expect(normalizeAddedDir("~/src", "/work", "/home/alice")).toBe("/home/alice/src")
    expect(normalizeAddedDir("src", "/work", "/home/alice")).toBe("/work/src")
    expect(normalizeAddedDir("./src/../lib//", "/work", "/home/alice")).toBe("/work/lib")
    expect(normalizeAddedDir("src\\nested", "/work", "/home/alice")).toBe("/work/src/nested")
    expect(normalizeAddedDir("C:\\work\\repo\\", "/work", "/home/alice")).toBe("C:/work/repo")
    expect(normalizeAddedDir("C:/work/./repo/../src", "/other", "/home/alice")).toBe("C:/work/src")
    expect(normalizeAddedDir("//server/share/a//b", "/work", "/home/alice")).toBe("//server/share/a/b")
    // A share keeps both leading slashes and is NOT the rooted path of the same
    // name: `/server/share` resolves on the current drive, while
    // `//server/share` is a network location. Collapsing them would name a
    // different directory, and on a machine without that local path the add
    // would be refused as missing instead of working.
    expect(normalizeAddedDir("//server/share", "/work", "/home/alice")).not.toBe(
      normalizeAddedDir("/server/share", "/work", "/home/alice"),
    )
    // The backslash spelling is the one Windows users and shells actually
    // produce, so it has to reach the same share form as the forward one.
    expect(normalizeAddedDir("\\\\server\\share\\a", "/work", "/home/alice")).toBe("//server/share/a")
    // Three or more leading separators are a rooted path, not a share.
    expect(normalizeAddedDir("///server/share", "/work", "/home/alice")).toBe("/server/share")
    expect(normalizeAddedDir("   ", "/work", "/home/alice")).toBe("")
    expect(normalizeAddedDir("~/x", "/work", "")).toBe("")
    expect(normalizeAddedDir("relative", "", "/home/alice")).toBe("")
    expect(normalizeAddedDir(undefined, "/work", "/home/alice")).toBe("")
  })

  test("a root never collapses to the empty string", () => {
    expect(normalizeAddedDir("/", "/work", "/home/alice")).toBe("/")
    expect(normalizeAddedDir("////", "/work", "/home/alice")).toBe("/")
    expect(normalizeAddedDir("../../..", "/work", "/home/alice")).toBe("/")
    expect(normalizeAddedDir("C:\\", "/work", "/home/alice")).toBe("C:/")
    expect(normalizeAddedDir("C:/../..", "/work", "/home/alice")).toBe("C:/")
  })

  test("the prefix test respects a separator boundary", () => {
    expect(addDirIsWithin("/a/b", "/a/b")).toBe(true)
    expect(addDirIsWithin("/a/b/", "/a/b/c")).toBe(true)
    expect(addDirIsWithin("/a/b", "/a/b/c/d")).toBe(true)
    expect(addDirIsWithin("/a/b", "/a/bc")).toBe(false)
    expect(addDirIsWithin("/a/b", "/a/b-c")).toBe(false)
    expect(addDirIsWithin("/a/b/c", "/a/b")).toBe(false)
    expect(addDirIsWithin("", "/a")).toBe(false)
    expect(addDirIsWithin("/a", null)).toBe(false)
    // Windows drive letters are case-insensitive; POSIX stays case-sensitive.
    expect(addDirIsWithin("C:\\Work", "c:/work/src")).toBe(true)
    expect(addDirIsWithin("/Work", "/work/src")).toBe(false)
  })

  test("merging deduplicates both directions and drops children covered by a parent", () => {
    expect(addDirMerge(["/a", "/b"], "/a")).toEqual({ dirs: ["/a", "/b"], added: false, reason: "duplicate" })
    expect(addDirMerge(["/a"], "/a/child")).toEqual({ dirs: ["/a"], added: false, reason: "duplicate" })
    expect(addDirMerge(["/a/child", "/b"], "/a")).toEqual({
      dirs: ["/a", "/b"],
      added: true,
      reason: "added",
    })
    expect(addDirMerge([], "/b")).toEqual({ dirs: ["/b"], added: true, reason: "added" })
    expect(addDirMerge(["C:/b"], "c:/a")).toEqual({ dirs: ["c:/a", "C:/b"], added: true, reason: "added" })
    expect(addDirMerge([], "")).toEqual({ dirs: [], added: false, reason: "duplicate" })
    // A look-alike sibling is NOT covered.
    expect(addDirMerge(["/a/b"], "/a/bc")).toEqual({ dirs: ["/a/b", "/a/bc"], added: true, reason: "added" })
  })

  test("removing a parent takes its children but removing a child does not", () => {
    expect(addDirRemove(["/a", "/a/child", "/b"], "/a")).toEqual({ dirs: ["/b"], removed: true })
    expect(addDirRemove(["/a", "/a/child"], "/a/child")).toEqual({ dirs: ["/a"], removed: true })
    expect(addDirRemove(["/a/b", "/a/bc"], "/a/b")).toEqual({ dirs: ["/a/bc"], removed: true })
    expect(addDirRemove(["/a"], "/missing")).toEqual({ dirs: ["/a"], removed: false })
    expect(addDirRemove(["/a"], "")).toEqual({ dirs: ["/a"], removed: false })
  })
})

describe("add-dir: emission", () => {
  test("the generated source embeds verbatim helper bodies and no forbidden APIs", () => {
    const section = buildPiAddDirSection().join("\n")
    for (const helper of [splitAddDirArgs, normalizeAddedDir, addDirMerge, addDirRemove, addDirIsWithin]) {
      expect(section).toContain(helper.toString())
    }
    expect(section).not.toContain("getActiveTools")
    expect(section).not.toContain("setActiveTools")
    const source = buildPiExtensionSource({ profileId: "local" })
    expect(source).toContain('import { homedir } from "node:os";')
    expect(source).toContain('import { statSync, readdirSync, existsSync } from "node:fs";')
    expect(source).toContain('registerCommand("add-dir"')
    expect(source).toContain(ADD_DIR_SECTION)
    expect(source).toContain(ADD_DIR_ENTRY)
  })

  test("all profiles emit the command", () => {
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "local", "local2"] as const) {
      const source = buildPiExtensionSource({ profileId })
      expect(source).toContain('registerCommand("add-dir"')
    }
  })
})

describe("add-dir: generated module runs", () => {
  test("a valid directory adds, persists exactly one entry, and reaches the next prompt section", async () => {
    const h = await loadExtension("valid", stubPi())
    expect(h.commands.has("add-dir")).toBe(true)
    expect(h.handlers.get("before_agent_start")).toBeDefined()
    expect(h.handlers.get("session_start")).toBeDefined()
    expect(h.commands.get("add-dir")!.description?.length).toBeGreaterThan(0)

    await addDir(h, EXTRA)
    expect(h.entries).toHaveLength(1)
    expect(h.entries[0]).toMatchObject({ type: "custom", customType: ADD_DIR_ENTRY, data: { dirs: [norm(EXTRA)] } })
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBe("+1 dirs")

    const event = { messageType: "user", systemPromptOptions: { sections: { other: "keep" } } }
    await h.handlers.get("before_agent_start")!(event, ctxFor(h))
    const sections = (event.systemPromptOptions.sections as Record<string, string>)
    expect(sections.other).toBe("keep")
    expect(sections[ADD_DIR_SECTION]).toContain(norm(EXTRA))
    expect(sections[ADD_DIR_SECTION]).toContain("IN SCOPE for reading and writing")
    expect(sections[ADD_DIR_SECTION]).toContain("Absolute paths work")
    expect(sections[ADD_DIR_SECTION]).not.toContain("@")
    expect(sections[ADD_DIR_SECTION]).not.toContain("grep/find/ls")

    // Quotes bind the whitespace into one path token for the emitted parser.
    const spaced = await loadExtension("spaced", stubPi())
    await addDir(spaced, `"${WITH_SPACE}"`)
    expect(spaced.entries).toHaveLength(1)
    expect(spaced.entries[0]).toMatchObject({
      type: "custom",
      customType: ADD_DIR_ENTRY,
      data: { dirs: [norm(WITH_SPACE)] },
    })
    const spacedEvent = { messageType: "user", systemPromptOptions: { sections: {} } }
    await spaced.handlers.get("before_agent_start")!(spacedEvent, ctxFor(spaced))
    expect((spacedEvent.systemPromptOptions.sections as Record<string, string>)[ADD_DIR_SECTION]).toContain(norm(WITH_SPACE))
  })

  test("the section is stable across runs and fires for every messageType", async () => {
    const h = await loadExtension("stable", stubPi())
    await addDir(h, NESTED)
    await addDir(h, EXTRA)
    const sectionFor = async (messageType: string) => {
      const sections: Record<string, string> = {}
      await h.handlers.get("before_agent_start")!(
        { messageType, systemPromptOptions: { sections } },
        ctxFor(h),
      )
      return sections[ADD_DIR_SECTION]
    }
    const user = await sectionFor("user")
    const custom = await sectionFor("custom")
    expect(user).toBe(custom)
    expect(user).toContain(norm(EXTRA))
    expect(user).not.toContain(NESTED)
    // NESTED and EXTRA are two real state changes: EXTRA subsumes NESTED, so
    // the second add replaces it and writes its own entry. Persisted state and
    // the rendered block must agree on the final directory.
    expect(h.entries).toHaveLength(2)
    expect(h.entries[h.entries.length - 1]).toMatchObject({
      type: "custom",
      customType: ADD_DIR_ENTRY,
      data: { dirs: [norm(EXTRA)] },
    })
  })

  test("a file, a missing path and the cwd are refused with no state change", async () => {
    const h = await loadExtension("refused", stubPi())
    await addDir(h, `${FILE} ${join(WORK, "does-not-exist")} ${WORK}`)
    expect(h.entries).toHaveLength(0)
    expect(h.statuses.has(ADD_DIR_STATUS_KEY)).toBe(false)
    expect(h.notifications.join("\n")).toContain("Skipped")
    expect(h.notifications.join("\n")).toContain(norm(FILE))
    expect(h.notifications.join("\n")).toContain("already in scope")
    const sections: Record<string, string> = {}
    await h.handlers.get("before_agent_start")!({ systemPromptOptions: { sections } }, ctxFor(h))
    expect(sections[ADD_DIR_SECTION]).toBeUndefined()
  })

  test("adding the same directory twice persists once", async () => {
    const h = await loadExtension("dedupe", stubPi())
    await addDir(h, EXTRA)
    await addDir(h, EXTRA)
    expect(h.entries).toHaveLength(1)
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBe("+1 dirs")
  })

  test("add, list, remove, and empty all keep the roster untouched", async () => {
    const h = await loadExtension("roster", stubPi())
    const before = [...h.activeTools]
    await addDir(h, abs(EXTRA))
    await addDir(h, "list")
    await addDir(h, `remove ${abs(EXTRA)}`)
    await addDir(h, "")
    expect(h.activeTools).toEqual(before)
    expect(h.setCalls).toBe(0)
    // One entry for the add, one for the remove: /list and bare /add-dir do
    // not write anything because neither changes the set.
    expect(h.entries).toHaveLength(2)
    expect(h.entries[h.entries.length - 1]).toMatchObject({
      type: "custom",
      customType: ADD_DIR_ENTRY,
      data: { dirs: [] },
    })
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBeUndefined()
    const sections: Record<string, string> = { [ADD_DIR_SECTION]: "stale" }
    await beforeFn(h, sections)
    expect(sections[ADD_DIR_SECTION]).toBeUndefined()
  })

  test("session_start restores entries, drops a missing one once, and clears on a fresh session", async () => {
    const h = await loadExtension("resume", stubPi())
    const missing = join(WORK, "gone")
    const seeded = [{ type: "custom" as const, customType: ADD_DIR_ENTRY, data: { dirs: [EXTRA, missing] } }]
    await h.fire!("session_start", {}, ctxFor(h, { sessionManager: { getEntries: () => seeded } }))
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBe("+1 dirs")
    expect(h.notifications.join("\n")).toContain(norm(missing))
    expect(h.notifications.filter((n) => n.includes("dropped"))).toHaveLength(1)
    // The prune is PERSISTED, so the dropped path is gone from the session and a
    // resume cannot re-report it forever. `seeded` itself is the fake session
    // history, so assert on the entry the extension wrote.
    expect(h.entries).toHaveLength(1)
    expect(h.entries[0]).toMatchObject({ customType: ADD_DIR_ENTRY, data: { dirs: [norm(EXTRA)] } })
    const sections: Record<string, string> = {}
    await h.handlers.get("before_agent_start")!({ systemPromptOptions: { sections } }, ctxFor(h))
    expect(sections[ADD_DIR_SECTION]).toContain(norm(EXTRA))
    expect(sections[ADD_DIR_SECTION]).not.toContain(norm(missing))

    // Resume again from what the extension actually persisted: no second warning.
    // The harness already records `type: "custom"`, which is what Pi writes.
    const persisted = h.entries.map((entry) => ({ ...entry }))
    h.notifications.length = 0
    await h.fire!("session_start", {}, ctxFor(h, { sessionManager: { getEntries: () => persisted } }))
    expect(h.notifications.filter((n) => n.includes("dropped"))).toHaveLength(0)
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBe("+1 dirs")

    await h.fire!("session_start", {}, ctxFor(h, { sessionManager: { getEntries: () => [] } }))
    expect(h.statuses.get(ADD_DIR_STATUS_KEY)).toBeUndefined()
    const empty: Record<string, string> = { [ADD_DIR_SECTION]: "stale" }
    await h.handlers.get("before_agent_start")!({ systemPromptOptions: { sections: empty } }, ctxFor(h))
    expect(empty[ADD_DIR_SECTION]).toBeUndefined()
  })

  test("a host without ui.select does not throw on a bare /add-dir", async () => {
    const h = await loadExtension("no-select", stubPi())
    await addDir(h, EXTRA)
    const ctx = ctxFor(h)
    const ui = { ...h.ui }
    delete ui.select
    await expect(addDir(h, "", { ...ctx, ui })).resolves.toBeUndefined()
    expect(h.notifications.join("\n")).toContain(norm(EXTRA))
  })

  test("the picker removes what the user selected and escape changes nothing", async () => {
    const picked = await loadExtension(
      "picked",
      stubPi({ select: async () => EXTRA }),
    )
    await addDir(picked, EXTRA)
    await addDir(picked, NESTED)
    await addDir(picked, "")
    // EXTRA writes one entry; NESTED is already covered and writes none; the
    // picker's removal of the last directory writes a second one and clears
    // the badge.
    expect(picked.entries).toHaveLength(2)
    expect(picked.statuses.get(ADD_DIR_STATUS_KEY)).toBeUndefined()

    const escaped = await loadExtension(
      "escaped",
      stubPi({ select: async () => "Keep all (no change)" }),
    )
    await escaped.commands.get("add-dir")!.handler("", ctxFor(escaped, { cwd: EXTRA }))
    expect(escaped.entries).toHaveLength(0)
  })

  test("getArgumentCompletions offers only directories, with a trailing slash", async () => {
    const h = await loadExtension("complete", stubPi())
    const complete = h.commands.get("add-dir")!.getArgumentCompletions!
    expect(await complete("zzz-no-match", ctxFor(h))).toBeNull()
    const result = (await complete(" ", ctxFor(h))) as Array<{ value: string; label: string }>
    expect(result.length).toBeGreaterThan(0)
    expect(result.every((item) => item.value.endsWith("/"))).toBe(true)
    expect(result.some((item) => item.label === "extra/")).toBe(true)
    expect(result.every((item) => !item.label.includes("not-a-dir"))).toBe(true)
    // A non-empty prefix narrows the same cwd listing to matching names.
    expect(await complete("ex", ctxFor(h))).toEqual(result.filter((item) => item.label === "extra/"))
    expect(await complete("add ex", ctxFor(h))).toEqual(result.filter((item) => item.label === "extra/"))
    expect(await complete("missing", ctxFor(h))).toBeNull()
    expect(await complete("not-a-dir", ctxFor(h))).toBeNull()
  })

  test("plan mode is neither gated by nor disturbed by /add-dir", async () => {
    const h = await loadExtension("plan-independent", stubPi())
    await h.commands.get("plan")!.handler("", ctxFor(h))
    await addDir(h, EXTRA)
    expect(h.entries.some((e) => e.customType === "gh-router-plan-mode")).toBe(true)
    expect(h.entries.some((e) => e.customType === ADD_DIR_ENTRY)).toBe(true)
    expect(h.setCalls).toBe(0)
  })
})

async function beforeFn(h: Harness, sections: Record<string, string>) {
  await h.handlers.get("before_agent_start")!({ systemPromptOptions: { sections } }, ctxFor(h))
}

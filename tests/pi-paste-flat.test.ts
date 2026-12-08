import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  PASTE_END,
  PASTE_START,
  buildPiPasteSection,
  flattenPasteText,
  flattenTerminalInputChunk,
} from "~/lib/pi-paste-flat"
import { buildPiExtensionSource } from "~/lib/pi-extension"

// Inside the repo, not in the OS temp dir: Bun's loader resolves an import
// from /var/folders on macOS through /private/var and the module is not found
// (the same reason tests/pi-add-dir.test.ts keeps its sandbox here).
const SANDBOX = join(process.cwd(), "node_modules", ".cache", "gh-router-pi-paste")
mkdirSync(SANDBOX, { recursive: true })
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

const wrap = (body: string) => `${PASTE_START}${body}${PASTE_END}`

describe("flattenPasteText", () => {
  test("a multi-line block becomes one line", () => {
    expect(flattenPasteText("alpha\nbeta\ngamma")).toBe("alpha beta gamma")
  })

  test("the indent hugging a newline is absorbed, not accumulated", () => {
    // A pasted code block is the common case: every line is indented, so
    // replacing "\n" with " " verbatim would leave a run of spaces per break.
    expect(flattenPasteText("if (a) {\n    return b\n}")).toBe("if (a) { return b }")
  })

  test("CRLF and a lone CR both count as a break", () => {
    expect(flattenPasteText("alpha\r\nbeta")).toBe("alpha beta")
    expect(flattenPasteText("alpha\rbeta")).toBe("alpha beta")
  })

  test("blank lines do not leave double spaces", () => {
    expect(flattenPasteText("alpha\n\n\nbeta")).toBe("alpha beta")
    expect(flattenPasteText("alpha\r\n\r\nbeta")).toBe("alpha beta")
  })

  test("leading and trailing whitespace goes", () => {
    // A pasted block usually starts with an indent and ends with a newline.
    expect(flattenPasteText("\n  alpha beta  \n")).toBe("alpha beta")
  })

  test("interior horizontal whitespace is left alone", () => {
    // The goal is one line, not a normalised one: a double space inside a line
    // is the user's content.
    expect(flattenPasteText("alpha  beta")).toBe("alpha  beta")
  })

  test("a single line is unchanged", () => {
    expect(flattenPasteText("alpha beta")).toBe("alpha beta")
  })

  test("a commit block reads as one sentence", () => {
    const paste = [
      "Add a flat-paste handler to the generated extension",
      "",
      "A pasted block used to arrive verbatim, or collapsed into a marker.",
      "Collapse the newlines instead so the whole block is one line.",
      "",
      "Tests: bun test tests/pi-paste-flat.test.ts",
    ].join("\n")
    expect(flattenPasteText(paste)).toBe(
      "Add a flat-paste handler to the generated extension A pasted block used to arrive verbatim, or collapsed into a marker. Collapse the newlines instead so the whole block is one line. Tests: bun test tests/pi-paste-flat.test.ts",
    )
  })
})

describe("flattenTerminalInputChunk — bracketed paste", () => {
  test("a wrapped block is flattened and re-wrapped", () => {
    expect(flattenTerminalInputChunk(wrap("alpha\nbeta"))).toBe(wrap("alpha beta"))
  })

  test("ordinary typing is untouched", () => {
    expect(flattenTerminalInputChunk("a")).toBeUndefined()
    expect(flattenTerminalInputChunk("")).toBeUndefined()
  })

  test("a paste of blank lines collapses to an empty insertion", () => {
    // Returning "" is meaningful: the terminal layer consumes the chunk, so a
    // stray newline paste does not put a line break in the editor.
    expect(flattenTerminalInputChunk(wrap("\n\n"))).toBe(wrap(""))
  })

  test("text outside the markers is preserved byte for byte", () => {
    // A paste followed by a real Enter in one write: the Enter must still
    // submit, so only the wrapped part may change.
    expect(flattenTerminalInputChunk(`\r${wrap("alpha\nbeta")}`)).toBe(
      `\r${wrap("alpha beta")}`,
    )
  })

  test("two pastes in one chunk are both flattened, and the gap survives", () => {
    const chunk = `${wrap("a\nb")} mid ${wrap("c\nd")}`
    expect(flattenTerminalInputChunk(chunk)).toBe(`${wrap("a b")} mid ${wrap("c d")}`)
  })

  test("an unterminated paste is left for the editor's own paste mode", () => {
    // Pi's stdin buffer emits a paste as one event, but if a host ever hands us
    // a partial block we do nothing: the editor is already buffering it and a
    // partial body flattened now would be flattened twice.
    expect(flattenTerminalInputChunk(`${PASTE_START}alpha\nbeta`)).toBeUndefined()
  })

  test("a single-line paste is still re-wrapped unchanged", () => {
    expect(flattenTerminalInputChunk(wrap("alpha"))).toBe(wrap("alpha"))
  })

  test("a paste never produces a submit", () => {
    // The whole point: no `\r` and no bare `\n` can survive inside the markers,
    // so nothing downstream can read the block as Enter.
    const out = flattenTerminalInputChunk(wrap("alpha\r\nbeta\rgamma\n"))!
    expect(out).not.toContain("\r")
    expect(out).not.toContain("\n")
    expect(out).toBe(wrap("alpha beta gamma"))
  })
})

describe("flattenTerminalInputChunk — stripped markers", () => {
  test("a whole block in one write is flattened", () => {
    expect(flattenTerminalInputChunk("alpha\nbeta")).toBe("alpha beta")
  })

  test("one Enter is the user's keystroke and passes through", () => {
    for (const enter of ["\n", "\r", "\r\n"]) {
      expect(flattenTerminalInputChunk(enter)).toBeUndefined()
    }
  })

  test("batched Enters are still Enters", () => {
    // A fast double-press can arrive as one chunk. Neither is a paste.
    expect(flattenTerminalInputChunk("\n\n")).toBeUndefined()
    expect(flattenTerminalInputChunk("\r\r\n")).toBeUndefined()
  })

  test("an ESC-led chunk is a keybinding, never a paste", () => {
    // `\x1b\r` is alt+Enter, which inserts a newline. Flattening it would
    // delete the very keystroke a user presses to escape the submit path.
    expect(flattenTerminalInputChunk("\x1b\r")).toBeUndefined()
    expect(flattenTerminalInputChunk("\x1b[13;2u")).toBeUndefined()
    expect(flattenTerminalInputChunk("\x1b[Z")).toBeUndefined()
  })

  test("a keyboard sequence carrying a newline is left alone", () => {
    // Kitty CSI-u can re-encode an interior control byte. Anything ESC-led is
    // the host's business, not this handler's.
    expect(flattenTerminalInputChunk("\x1b[106;5u\x1b[106;5u")).toBeUndefined()
  })

  test("no newline at all is a no-op", () => {
    expect(flattenTerminalInputChunk("plain text")).toBeUndefined()
  })

  test("a chunk of only blank lines is consumed rather than inserted", () => {
    // Not Enter: the chunk carries spaces, so it cannot be a keystroke.
    expect(flattenTerminalInputChunk("  \n  \n  ")).toBe("")
  })
})

describe("emitted extension section", () => {
  test("the helpers ship verbatim, so the tests exercise shipped code", () => {
    const section = buildPiPasteSection().join("\n")
    expect(section).toContain(flattenPasteText.toString())
    expect(section).toContain(flattenTerminalInputChunk.toString())
  })

  test("every host API touch is guarded", () => {
    const section = buildPiPasteSection().join("\n")
    // A Pi that dropped `onTerminalInput` must degrade to "the feature does
    // nothing", never to a broken session.
    expect(section).toContain('typeof ui.onTerminalInput !== "function"')
    expect(section).toContain("catch")
    // No roster, settings, or tool mutation: this is one input rewrite.
    expect(section).not.toContain("registerTool")
    expect(section).not.toContain("registerCommand")
    expect(section).not.toContain("registerShortcut")
  })

  test("the section is in the generated extension on every profile", () => {
    for (const profileId of [
      "cheapest",
      "cheapest2",
      "balanced",
      "balanced2",
      "local",
      "local2",
    ] as const) {
      const source = buildPiExtensionSource({ profileId })
      expect(source).toContain("flat paste: a pasted block lands on one line")
      expect(source).toContain("flattenTerminalInputChunk")
    }
  })

  test("the handler is always on and has no flag or setting", () => {
    const source = buildPiExtensionSource({ profileId: "local" })
    expect(source).not.toContain("GH_ROUTER_PI_FLAT_PASTE")
    expect(source).not.toContain("flatPasteEnabled")
  })

  test("the unsubscribe runs on shutdown", () => {
    // A stale listener would survive /reload and flatten twice.
    const section = buildPiPasteSection().join("\n")
    expect(section).toContain('pi.on("session_shutdown"')
    expect(section).toContain("unlistenPaste()")
  })
})

describe("the generated extension wires it to the terminal", () => {
  type InputHandler = (data: string) => { data?: string; consume?: boolean } | undefined

  test("session_start registers one input listener and shutdown drops it", async () => {
    const file = join(SANDBOX, "paste.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "local" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    const lists = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
    let handler: InputHandler | undefined
    let unsubscribed = 0
    const pi = {
      on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
        lists.set(event, [...(lists.get(event) ?? []), fn])
        return () => {}
      },
      registerCommand: () => {},
      registerTool: () => {},
      registerShortcut: () => {},
      appendEntry: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    }
    mod.default(pi)
    const ctx = {
      cwd: SANDBOX,
      hasUI: true,
      sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
      ui: {
        notify: () => {},
        setStatus: () => {},
        onTerminalInput: (h: InputHandler) => {
          handler = h
          return () => {
            unsubscribed++
          }
        },
      },
    }
    for (const fn of lists.get("session_start") ?? []) await fn({}, ctx)
    expect(handler).toBeDefined()
    // The paste path is the primary rule: flat on one line, markers intact.
    expect(handler!(`${PASTE_START}alpha\nbeta${PASTE_END}`)).toEqual({
      data: `${PASTE_START}alpha beta${PASTE_END}`,
    })
    // A real Enter is the user's keystroke: the handler declines it.
    expect(handler!("\r")).toBeUndefined()
    // alt+Enter inserts a newline and must keep working.
    expect(handler!("\x1b\r")).toBeUndefined()
    for (const fn of lists.get("session_shutdown") ?? []) await fn({}, ctx)
    expect(unsubscribed).toBe(1)
  })

  test("a host without onTerminalInput is not an error", async () => {
    const file = join(SANDBOX, "no-input.ts")
    writeFileSync(file, buildPiExtensionSource({ profileId: "local" }), "utf8")
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    const lists = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
    mod.default({
      on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
        lists.set(event, [...(lists.get(event) ?? []), fn])
        return () => {}
      },
      registerCommand: () => {},
      registerTool: () => {},
      registerShortcut: () => {},
      appendEntry: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    })
    const ctx = { cwd: SANDBOX, hasUI: true, sessionManager: { getEntries: () => [] }, ui: { notify: () => {}, setStatus: () => {} } }
    for (const fn of lists.get("session_start") ?? []) {
      // Not every section's handler is async, so await the call rather than
      // asserting on a promise shape.
      await fn({}, ctx)
    }
  })
})

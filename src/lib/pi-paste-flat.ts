/**
 * Flat paste for the generated `local:gh-router-pi` extension: a pasted block
 * lands on the CURRENT line as one line, and a paste never submits the prompt.
 *
 * This is a flattening fix, not a submit fix. Measured against the installed
 * Pi 1.8.0: a genuine bracketed paste cannot submit. `terminal.js:133` enables
 * `\x1b[?2004h`, `stdin-buffer.js` accumulates the block and emits ONE `paste`
 * event, `terminal.js:179-183` re-wraps it in `\x1b[200~…\x1b[201~`,
 * `editor.js:573-594` intercepts the markers before any keybinding match, and
 * `handlePaste()` (`editor.js:1033-1090`) only inserts. Submit is reachable
 * only through `tui.input.submit` (a bare Enter) or `\`-Enter. What a paste
 * *does* do badly is arrive verbatim: interior newlines are inserted as
 * newlines (`editor.js:1083-1089`), and a paste over 10 lines or 1000 chars
 * collapses into an atomic `[paste #1 +123 lines]` marker
 * (`editor.js:1067-1081`) that hides the text from the user.
 *
 * Two rules, always on, no flag and no setting (Pi ships no paste/newline/submit
 * setting at all — nothing in `docs/settings.md`, `schemas/settings.schema.json`
 * or `core/settings-schema.js` matches `paste`/`newline`/`submit`):
 *
 * 1. **Inside the markers.** Collapse every newline and its surrounding
 *    horizontal whitespace into a single space, then re-wrap the result in
 *    `\x1b[200~…\x1b[201~`. This is the primary path and covers every terminal
 *    that honours bracketed paste.
 * 2. **Outside the markers.** Some terminals and wrappers strip the markers, so
 *    a paste can arrive as plain bytes. Within the same call, a newline with
 *    content after it cannot be a human Enter: Enter submits immediately, so
 *    nothing the user typed later can share its write. Interior newlines are
 *    flattened and the chunk is rewritten. A chunk of newlines alone is Enter
 *    keystrokes and passes through, and a chunk that starts with ESC is a
 *    keybinding sequence (`\x1b\r` is alt+Enter, which inserts a newline) and
 *    is never rewritten.
 *
 * Two gaps are accepted rather than guessed at, because guessing would eat real
 * Enters — a strictly worse failure than the one being fixed:
 *
 * - Pi's stdin buffer splits unmarked input into single characters, so a paste
 *   that lost its markers usually arrives as a stream of keystrokes and the first
 *   interior `\n` submits, one line at a time. That is indistinguishable from a
 *   human pressing Enter, and no client-side rule can separate them. Rule 2
 *   covers only the shapes that do arrive whole (some wrappers write the block
 *   in one call).
 * - A one-line paste ending in a newline, with its markers stripped, is
 *   byte-identical to pressing Enter.
 *
 * This is why rule 1 is the primary path: bracketed paste is enabled by Pi on
 * every interactive launch, so the markers are there unless something upstream
 * removes them.
 *
 * Pure helpers ride `.toString()` into the emitted source (the same technique
 * `pi-add-dir.ts` and `pi-plan-mode.ts` use), so the code that ships is
 * byte-identical to the code the unit tests exercise.
 */

/** Opening marker Pi's terminal layer writes around a pasted block. */
export const PASTE_START = "\x1b[200~"

/** Closing marker. */
export const PASTE_END = "\x1b[201~"

/**
 * Flatten one pasted block. Newlines become a single space and the whitespace
 * hugging them is absorbed, so `"a\n  b"` reads as `"a b"` rather than
 * `"a   b"`. Horizontal whitespace that was already on a line is left alone:
 * the goal is one line, not a normalised one. Leading and trailing whitespace
 * goes, because a paste of a code block usually starts with an indent and ends
 * with a newline, and neither belongs in the middle of a sentence.
 */
export function flattenPasteText(text: string): string {
  return text
    .replace(/[ \t]*(?:\r\n|\r|\n)[\s]*/g, " ")
    .replace(/[ \t]+$/, "")
    .replace(/^[ \t]+/, "")
}

/**
 * Rewrite one raw terminal input chunk, or return `undefined` when the chunk
 * should reach the editor unchanged. Every branch is a no-op on input that
 * carries no newline, so ordinary typing pays one regex test.
 */
export function flattenTerminalInputChunk(data: string): string | undefined {
  if (typeof data !== "string" || data.length === 0) return undefined
  // Rule 1: complete bracketed paste(s) anywhere in the chunk. Non-greedy so
  // two pastes in one chunk cannot swallow the text between them, and any text
  // OUTSIDE the markers is left exactly as it was — a real Enter that trails a
  // paste must still submit.
  if (data.includes(PASTE_START)) {
    const wrapped = new RegExp(
      escapeForRegExp(PASTE_START) + "([\\s\\S]*?)" + escapeForRegExp(PASTE_END),
      "g",
    )
    let sawPair = false
    const next = data.replace(wrapped, (_match, body: string) => {
      sawPair = true
      return PASTE_START + flattenPasteText(body) + PASTE_END
    })
    // An unterminated start marker means the block is still arriving. Pi's
    // stdin buffer emits a paste as one chunk, but a split is harmless if we
    // leave it alone: the editor is already in paste mode and cannot submit.
    return sawPair ? next : undefined
  }
  // Rule 2: markers stripped. A chunk that opens with ESC is a keybinding
  // sequence and is never a paste: `\x1b\r` is alt+Enter, which inserts a
  // newline, and CSI-u forms carry the whole modifier in the escape. Rewriting
  // any of them would break a keystroke to fix a paste.
  if (data.startsWith("\x1b")) return undefined
  // A chunk of newlines ONLY is Enter keystrokes — one Enter, or two batched by
  // a fast double-press — and must pass through untouched. Anything with
  // content AND an interior newline cannot be typed: Enter submits immediately,
  // so nothing can follow it in one write.
  if (!data.includes("\n") && !data.includes("\r")) return undefined
  if (/^[\r\n]+$/.test(data)) return undefined
  const flat = flattenPasteText(data)
  // Nothing survived flattening (a paste of only blank lines): return the empty
  // string so the terminal layer consumes the chunk instead of inserting air.
  return flat
}

/** Local copy of `RegExp.escape` so the emitted source needs no lib support. */
function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * The emitted extension section. Registers one `onTerminalInput` handler and
 * nothing else: no roster change, no settings write, no timer.
 */
export function buildPiPasteSection(): Array<string> {
  return [
    `  // ---- flat paste: a pasted block lands on one line (always on) ----`,
    `  // This does NOT try to stop a paste from submitting: Pi's bracketed paste`,
    `  // path cannot submit (the markers are intercepted before any keybinding`,
    `  // match, and handlePaste only inserts). What it fixes is the INSERT: a`,
    `  // multi-line paste used to arrive verbatim, and a big one collapsed into an`,
    `  // atomic "[paste #1 +123 lines]" marker that hid the text. Rewriting the`,
    `  // chunk here is the narrowest seam - one handler, before the editor sees`,
    `  // it. pasteToEditor() bypasses input listeners entirely and replacing the`,
    `  // editor component would be far more invasive for the same result.`,
    `  // A chunk of newlines alone is a real Enter and is returned untouched; an`,
    `  // ESC-led chunk is a keybinding (alt+Enter inserts a newline) and is too.`,
    `  try {`,
    // Same identifiers the helpers were compiled with: they ride into the
    // emitted source through `toString()`, so a rename here would leave the
    // shipped copy referencing an undefined binding.
    `    const PASTE_START = ${JSON.stringify(PASTE_START)};`,
    `    const PASTE_END = ${JSON.stringify(PASTE_END)};`,
    `    const flattenPasteText = (${flattenPasteText.toString()});`,
    `    const escapeForRegExp = (${escapeForRegExp.toString()});`,
    `    const flattenTerminalInputChunk = (${flattenTerminalInputChunk.toString()});`,
    `    let unlistenPaste = null;`,
    `    pi.on("session_start", async (_event, ctx) => {`,
    `      try {`,
    `        const ui = ctx && ctx.ui;`,
    `        if (!ui || typeof ui.onTerminalInput !== "function") return;`,
    `        if (typeof unlistenPaste === "function") {`,
    `          try { unlistenPaste(); } catch {}`,
    `          unlistenPaste = null;`,
    `        }`,
    `        unlistenPaste = ui.onTerminalInput((data) => {`,
    `          try {`,
    `            const next = flattenTerminalInputChunk(data);`,
    `            if (next === undefined) return undefined;`,
    `            // An empty rewrite is meaningful: a paste of only blank lines`,
    `            // should insert nothing, and returning "" makes the terminal`,
    `            // layer consume the chunk.`,
    `            return { data: next };`,
    `          } catch {`,
    `            return undefined;`,
    `          }`,
    `        });`,
    `      } catch {}`,
    `    });`,
    `    pi.on("session_shutdown", async () => {`,
    `      try { if (typeof unlistenPaste === "function") unlistenPaste(); } catch {}`,
    `      unlistenPaste = null;`,
    `    });`,
    `  } catch {}`,
  ]
}

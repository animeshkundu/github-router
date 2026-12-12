import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { buildCapabilityRejectedMessage } from "../../src/lib/error"
import {
  anyContractGroupMatches,
  bundleContainsAll,
  bundleContainsAny,
  installedClaudeBundle,
} from "./installed-claude"

/**
 * Drift canary for the two client-owned mechanisms the overflow fix rides on.
 *
 * 1. The GATEWAY CAPABILITY CONTRACT. Claude Code lets a proxy that replaces an
 *    upstream 400/413 body substitute a stable token, `capability_rejected:
 *    <class>`, for the wording it hid. The client matches the token exactly as
 *    it would the original wording, and the session self-heals instead of
 *    stranding. `src/lib/error.ts` emits `prompt_too_long` and
 *    `max_tokens_context_overflow` through that contract.
 *
 * 2. The COMPACTION-WINDOW ENV BOUNDS. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is
 *    parsed with `parseInt` (NOT the suffix-aware `/config` parser), floored to
 *    100,000 and capped at 1,000,000. Those two constants are what
 *    `deriveAutoCompactWindowTokens` clamps to, and the floor is why a value
 *    like "1m" is a bug rather than a no-op: it parses to 1, gets raised to
 *    100,000, and silently compacts a 1M session every ~52K tokens.
 *
 * Both failure modes are silent on our side, which is what makes a canary worth
 * its weight. It SKIPS where no client is installed (CI, a fresh container)
 * because absence there proves nothing.
 */

/** Stable marker strings that must still be present in the installed build. */
const REQUIRED_MARKERS: ReadonlyArray<{ needles: Array<string>; why: string }> = [
  {
    needles: ["capability_rejected: "],
    why: "the gateway capability-rejection token prefix our overflow envelope emits",
  },
  {
    needles: ["prompt is too long"],
    why: "the client's wording matcher, the second half of our belt-and-braces envelope",
  },
  {
    needles: ["CLAUDE_CODE_AUTO_COMPACT_WINDOW"],
    why: "the env var the derived compaction window is exported through",
  },
]

/**
 * HOW A CONTRACT GROUP IS SPELLED, AND WHY. 2.1.322 is the build that forced the
 * rule this file now follows, and the previous groups are the counter-example.
 *
 * Every group before 2.1.322 pinned MINIFIED IDENTIFIERS as part of the needle —
 * `EFe=1e5,vYe=1e6`, `uO=1e5,UF=1e6`, `case"below_minimum":return uO`. Those
 * names belong to the bundler, not to the contract, so each release rolled them
 * and the group went red while the behaviour was untouched. Two things were
 * wrong with that pair:
 *
 * 1. It asserted something we do not depend on. `deriveAutoCompactWindowTokens`
 *    needs the FLOOR (100,000), the CAP (1,000,000), the `k`/`m` suffix parser,
 *    and a resolve site that returns the bound rather than dropping the value.
 *    None of that requires the parser's internal binding to be called `uO`.
 * 2. It broke in the direction that hides a real regression. A group made of
 *    copied minified text cannot distinguish "the bundler renamed a variable"
 *    from "the client moved the floor", so the only maintenance it allows is
 *    pasting the next build's identifiers — which resets the canary without ever
 *    re-checking the fact it exists to protect.
 *
 * So a group is now a conjunction of STRING LITERALS, NUMERIC LITERALS, regex
 * literals and statement SHAPE, and no bundler-owned identifier appears
 * anywhere in it — not even inside a copied snippet. Every needle below is a
 * byte sequence that survives renaming:
 *
 * - `,h=s==="m"?1e6:s==="k"?1000:void 0,` is the suffix parser: the string
 *   literals are the whole mechanism.
 * - `case"below_minimum":return` / `case"above_maximum":return` are the switch
 *   arms that resolve an out-of-range value to the BOUND; the returned
 *   identifier is whatever the bundler calls it, so the needle stops at `return`.
 * - `between 100k and 1M` is the CLI's own wording for the range, and
 *   `, such as 200k or 200000, or unset it.` is the `[autocompact]` warning's.
 *   Both are user-facing prose.
 * - `!==void 0)return{window:Math.min(` + `,source:"env"}` is the resolve site:
 *   an in-range env value is clamped against the model window and labelled
 *   `env`, which is exactly the `min(locallyRecognizedModelWindow, launch)`
 *   behaviour a decimal integer from `deriveAutoCompactWindowTokens` relies on.
 *
 * The pairing still matters within a group — a parser without a consumer proves
 * nothing — which is why each entry here is a conjunction. There is exactly one
 * group, because a weaker fallback would be satisfied by the parser and the
 * arms alone and would happily pass a release that moved the range.
 *
 * 2.1.322 moved the clamp INTO the parse helper and renamed everything, and the
 * behaviour is unchanged: floor 1e5, cap 1e6, the suffix parser, both
 * resolve-to-the-bound arms, and the `Math.min` resolve labelled `env`.
 */
const AUTO_COMPACT_CONTRACTS: ReadonlyArray<ReadonlyArray<string>> = [
  // The canonical group. Every fact `deriveAutoCompactWindowTokens` relies on,
  // in renaming-stable spelling only: the suffix parser, both
  // resolve-to-the-bound arms, the `Math.min(modelWindow, parsed)` + `env`
  // resolve site, and the two user-facing strings that state the 100k/1M range
  // (the ONLY place those two numbers appear without a bundler-owned name).
  [
    ',h=s==="m"?1e6:s==="k"?1000:void 0,',
    'case"below_minimum":return',
    'case"above_maximum":return',
    '!==void 0)return{window:Math.min(',
    ',source:"env"}',
    "between 100k and 1M",
    ", such as 200k or 200000, or unset it.",
  ],
  // NO weaker fallback group. A second group that dropped the two range
  // strings would be satisfied by the parser and the arms alone, so a release
  // that moved the floor to 50k would pass the canary through it while leaving
  // our clamp outside the client's own range. A canary that is red for a reason
  // someone must read beats one that is green for a reason nobody checked.
]

describe("client overflow-contract canary", () => {
  const bundle = installedClaudeBundle()

  test("our envelope satisfies the client's documented token shape", () => {
    const message = buildCapabilityRejectedMessage(
      "prompt_too_long",
      "Your input exceeds the context window of this model.",
    )

    // The client boundary-checks the character after the class so a class
    // cannot be read as the prefix of a longer identifier.
    const token = "capability_rejected: prompt_too_long"
    const at = message.indexOf(token)
    expect(at).toBeGreaterThanOrEqual(0)
    const next = message[at + token.length]
    expect(next !== undefined && /[A-Za-z0-9_:.-]/.test(next)).toBe(false)

    // And the independent wording path, which is matched lowercased.
    expect(message.toLowerCase()).toContain("prompt is too long")
  })

  test("every relied-on marker still appears in the installed build", async () => {
    if (!bundle) {
      console.log(
        "[canary] no Claude Code install found — skipping overflow-contract check",
      )
      return
    }
    for (const { needles, why } of REQUIRED_MARKERS) {
      const present = await bundleContainsAny(bundle, needles)
      if (!present) {
        throw new Error(
          `Overflow-contract marker no longer present in ${bundle}.\n`
            + `Missing: ${JSON.stringify(needles)} (${why})\n`
            + "Re-derive it from the installed bundle and update "
            + "src/lib/error.ts / src/lib/grok-context.ts. Until then a long "
            + "session can strand on an unrecognised context overflow.",
        )
      }
      expect(present).toBe(true)
    }

    const parserContractPresent = await anyContractGroupMatches(
      bundle,
      AUTO_COMPACT_CONTRACTS,
    )
    if (!parserContractPresent) {
      throw new Error(
        `Auto-compact parser contract no longer appears in ${bundle}.\n`
          + "Expected one known binding set to preserve the 100,000 floor, "
          + "1,000,000 cap, env parser bounds, and Math.max floor.\n"
          + "Re-derive it from the installed bundle and update "
          + "src/lib/error.ts / src/lib/grok-context.ts. Until then a long "
          + "session can strand on an unrecognised context overflow.",
      )
    }
    expect(parserContractPresent).toBe(true)
  }, 120_000)
})

describe("contract-group matching semantics", () => {
  test("a group requires EVERY marker, and groups are alternatives to each other", async () => {
    // Drives the same helpers the canary above uses against synthetic content,
    // so this runs on a machine with no client installed (CI) where that canary
    // skips. The failure it guards is silent by construction: evaluating a group
    // with `bundleContainsAny`'s ALTERNATIVES combinator would pass on today's
    // build and stop discriminating only once a marker disappears for real,
    // which is exactly when nobody is looking.
    const dir = mkdtempSync(path.join(os.tmpdir(), "gh-router-canary-"))
    const file = path.join(dir, "synthetic-bundle")
    const constants = ',h=s==="m"?1e6:s==="k"?1000:void 0,'
    const callSite = 'case"below_minimum":return' 
    try {
      writeFileSync(file, `${constants} and nothing else`)
      // Half a group is not a group. The constants alone are exactly the
      // identifiers-only match the pairing exists to reject.
      expect(await bundleContainsAll(file, [constants, callSite])).toBe(false)
      expect(await bundleContainsAll(file, [constants])).toBe(true)

      writeFileSync(file, `${constants} ... ${callSite}`)
      expect(await bundleContainsAll(file, [constants, callSite])).toBe(true)

      // Across groups the relation is OR: a developer on an older build must
      // keep passing on that build's group.
      const groups = [[constants, callSite], ["between 100k and 1M"]]
      expect(await anyContractGroupMatches(file, groups)).toBe(true)
      writeFileSync(file, `${constants} and nothing else`)
      expect(await anyContractGroupMatches(file, groups)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the canonical group survives renaming and still fails on a behaviour change", async () => {
    // The property the 2.1.322 rewrite bought, asserted against the group that
    // matters. Every text below is what a new client build looks like:
    // bundler-owned identifiers differ in all of them, so an identifier-bearing
    // needle would be red on all of them regardless of behaviour.
    const group = AUTO_COMPACT_CONTRACTS[0]!
    const dir = mkdtempSync(path.join(os.tmpdir(), "gh-router-canary-"))
    const file = path.join(dir, "synthetic-bundle")
    try {
      // Rolled identifiers, untouched behaviour.
      const intact =
        'function Ky(e,{bare:n}){let r=e.trim(),s=r.slice(-1).toLowerCase(),'
          + 'h=s==="m"?1e6:s==="k"?1000:void 0,b=h===void 0?mp(r):parseFloat(r)*h;'
          + 'if(b<Wp)return{kind:"below_minimum"}}'
          + 'function Zz(e){switch(e.kind){case"in_range":return e.tokens;'
          + 'case"below_minimum":return Wp;case"above_maximum":return Jj;'
          + 'case"unusable":return}}'
          + 'function Vu(e,n,r){let h=spn(i.CLAUDE_CODE_AUTO_COMPACT_WINDOW);'
          + 'if(h!==void 0)return{window:Math.min(s,h),configured:h,source:"env"}}'
          + 'addOption("--autocompact <auto|tokens>",'
          + '"Auto-compact window size (auto, or 100k\\u20131M tokens)",'
          + '()=>{throw new F("It must be auto, or between 100k and 1M (e.g. 500k, 200000, or 200 as shorthand)")})'
          + 'let w=`Set it to a size from ${h} to ${y}, such as 200k or 200000, or unset it.`'
      writeFileSync(file, intact)
      expect(await bundleContainsAll(file, group)).toBe(true)

      // 1. The suffix parser is gone: `1m` no longer resolves to 1,000,000.
      //    This is exactly the drift the canary exists for, because
      //    `deriveAutoCompactWindowTokens` only emits a plain decimal integer.
      writeFileSync(file, intact.replace(',h=s==="m"?1e6:s==="k"?1000:void 0,', ","))
      expect(await bundleContainsAll(file, group)).toBe(false)

      // 2. The range moved to 50k while every arm, literal and resolve site is
      //    intact. The floor and cap live in identifiers this canary refuses to
      //    pin, so the user-facing strings are what carry them — without this
      //    assertion our clamp could end up outside the client's own range.
      writeFileSync(
        file,
        intact
          .replace("between 100k and 1M", "between 50k and 1M")
          .replace("such as 200k or 200000", "such as 50k or 50000"),
      )
      expect(await bundleContainsAll(file, group)).toBe(false)

      // 3. The clamp stopped labelling the source `env`, so our exported value
      //    would no longer be the one the client thinks is in force.
      writeFileSync(file, intact.replace(',source:"env"}', ',source:"settings"}'))
      expect(await bundleContainsAll(file, group)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

  })
})

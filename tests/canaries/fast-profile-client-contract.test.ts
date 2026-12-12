import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  bundleContainsAll,
  installedClaudeBundle,
} from "./installed-claude"

/**
 * Drift canary for the client-owned seams used by the fixed fast profile.
 * It skips where no Claude Code install exists, matching the other canaries.
 *
 * WHAT IT PROTECTS. `src/claude.ts` pins `--advisor <opaque consultant id>`,
 * mirrors `advisorModel`, and relies on a PreToolUse `updatedInput` rewrite that
 * may change `model` and nothing else. If any of those stop working the failure
 * is silent: the flag becomes a no-op, an unsupported advisor id surfaces as a
 * generic 400, or the rewrite is denied and the pinned consultant silently
 * reverts to the lead.
 *
 * HOW IT IS SPELLED, AND WHY IT CHANGED AT 2.1.322. Every group here used to
 * carry MINIFIED IDENTIFIERS — `var Xtn="advisor_20260301"`,
 * `push({type:Xtn,name:Nve,model:Tf,...})`, `check:F((e,o,r)=>rt(..."`. Those
 * names belong to the bundler: they rolled on every release, so the canary went
 * red on a build whose behaviour was identical, and "fixing" it meant pasting
 * the next set of letters. That cannot distinguish a rename from a regression,
 * which is the one distinction a canary exists to make.
 *
 * So a marker is now a STRING LITERAL, a NUMERIC/REGEX literal, or a statement
 * SHAPE, and no bundler-owned identifier appears in any of them — not even
 * inside a copied snippet:
 *
 * - `"advisor_20260301"` plus `"advisor_20260301".replace(/\d+$/,"")` is the
 *   tag literal and the suffix-strip that turns it into the model-facing family
 *   name. Both halves are our dependency: the tag is what the server keys the
 *   tool on.
 * - `name:"advisor"` + `,model:` + `&&{defer_loading:!0}})` is the tool
 *   construction: it is pushed with a literal name, a resolved model, and a
 *   conditional `defer_loading`. The identifiers that hold those values are
 *   deliberately absent, so the marker survives renaming while a push that
 *   drops `defer_loading`, drops the model, or renames the tool does not.
 * - `"{ model }",` + `.model==="string")??` is the PreToolUse predicate: the
 *   rewrite is admitted when `model` is a string, with a `??` deny fallback.
 *   Spelled as the literal + the shape, not as `check:M((e,o,r)=>st(...)`.
 * - `the identity of the spawn and its parent is pinned; a rewrite keeps ` is
 *   the explanation text the hook returns with an admitted rewrite, asserted so
 *   the seam is a rewrite rather than a silent pass-through.
 * - `"advisor-tool-2026-03-01"` is the beta the tool rides; `--advisor <model>`
 *   is the CLI option.
 *
 * New candidates are APPENDED as alternatives, so a developer on an older
 * install keeps passing on that install's spelling without the file carrying a
 * frozen identifier table forward.
 */
const REQUIRED_MARKERS: ReadonlyArray<string | ReadonlyArray<string>> = [
  // The flag and the setting the launcher writes.
  ["--advisor <model>", "advisorModel"],
  // Advisor tool identity: the tag literal and the suffix-strip that makes the
  // model-facing family name.
  ['"advisor_20260301".replace(/\\d+$/,"")', '"advisor_20260301"'],
  // Tool construction: literal name, resolved model, conditional deferral.
  ['name:"advisor"', ",model:", "&&{defer_loading:!0}})", "defer_loading"],
  // The beta the advisor tool rides.
  ['"advisor-tool-2026-03-01"', "advisor_tool"],
  // The PreToolUse rewrite: `model` alone, admitted on a string, denied
  // otherwise. No `check:<ident>(` and no `typeof r.model` identifier inside.
  ['"{ model }",', '.model==="string")??'],
  // ...and what it says when it admits the rewrite, so a seam that silently
  // allows anything is distinguishable from one that rewrote `model`.
  "the identity of the spawn and its parent is pinned; a rewrite keeps ",
  " updatedInput",
  ["Advising", " using "],
  // The Explore spawn the fast profile pins, and the inherit cap it sets.
  ['agentType:"Explore"', "CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP"],
]

describe("fast-profile client contract canary", () => {
  const bundle = installedClaudeBundle()

  test("installed client still exposes Advisor identity, input rewriting, and Explore seams", async () => {
    if (!bundle) {
      console.log("[canary] no Claude Code install found — skipping fast-profile contract")
      return
    }
    for (const marker of REQUIRED_MARKERS) {
      // A group is a CONJUNCTION: a literal name without the model or the
      // conditional deferral proves the push exists but not that it still
      // carries what the launcher depends on. Alternatives live BETWEEN groups.
      const candidates: Array<string> = Array.isArray(marker) ? [...marker] : [marker]
      const present = await bundleContainsAll(bundle, candidates)
      if (!present) {
        throw new Error(
          `Fast-profile client marker no longer present in ${bundle}.\n`
            + `Missing: ${JSON.stringify(marker)}\n`
            + "Re-derive Advisor/PreToolUse/Explore behavior before changing the fixed profile.",
        )
      }
      expect(present).toBe(true)
    }
  }, 180_000)
})

describe("marker spelling survives bundler renaming but not a behavior change", () => {
  // The canary above can only run where the client is installed. This one runs
  // everywhere and pins the two properties that make it worth keeping, against
  // synthetic text with the same literals and shapes but DIFFERENT identifiers —
  // which is exactly what a new client build looks like.
  // A push group as any build might spell it: bundler-owned names everywhere,
  // the literals and the statement shape unchanged.
  const pushGroup = ["name:\"advisor\"", ",model:", "&&{defer_loading:!0}})", "defer_loading"]

  let dir = ""
  let file = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "gh-router-canary-"))
    file = join(dir, "synthetic-bundle")
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const write = (text: string) => writeFileSync(file, text)

  {
    test("a group matches a build whose identifiers all rolled", async () => {
      write('var Zq9="advisor_20260301",Wv3="advisor_20260301".replace(/\\d+$/,"");'
        + "if(Qt)Ke.push({type:Zq9,name:\"advisor\",model:Bk,...Rr&&{defer_loading:!0}});")
      expect(await bundleContainsAll(file, pushGroup)).toBe(true)
    })

    test("a group rejects the same build once the push stops deferring", async () => {
      // The behavior change the marker exists for: the tool is still pushed
      // with our name and a model, but a server-listed tool no longer defers
      // behind tool search. A group of alternatives would still pass here.
      write('var Zq9="advisor_20260301",Wv3="advisor_20260301".replace(/\\d+$/,"");'
        + "if(Qt)Ke.push({type:Zq9,name:\"advisor\",model:Bk});")
      expect(await bundleContainsAll(file, pushGroup)).toBe(false)
    })

    test("the rewrite group needs both the target and the predicate", async () => {
      const rewriteGroup = ['"{ model }",', '.model==="string")??']
      write('check:Yf((e,o,r)=>gg(e,"{ model }",(n)=>typeof n.model==="string")??Lp("deny",e,r))')
      expect(await bundleContainsAll(file, rewriteGroup)).toBe(true)
      // A hook that admits any rewrite regardless of what it changes: the
      // predicate is gone, so `model` alone is no longer what is admitted.
      write('check:Yf((e,o,r)=>Gp(e,"{ model }"))')
      expect(await bundleContainsAll(file, rewriteGroup)).toBe(false)
    })
  }
})

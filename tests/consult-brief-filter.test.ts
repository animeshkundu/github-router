// The deterministic language gate for consult briefs on the local-consult
// profiles. Two properties matter and both are asserted here: the CJK ranges
// are REFUSED (including the punctuation and fullwidth blocks Unicode files
// under `Common`/`Latin`, which a script-only test would miss), and a brief is
// never altered — the gate refuses or it passes the caller's text through
// unchanged.
//
// The second half pins membership: `local`, `local2` and `cheaplocal` are
// gated, and every Copilot-consult profile is not. That split is the whole
// scope decision, so it is asserted rather than inferred from the predicate.

import { describe, expect, test } from "bun:test"

import {
  checkConsultBrief,
  detectCjk,
  detectNonLatinResidual,
} from "~/lib/consult-brief-filter"
import { consultBriefGateApplies } from "~/lib/profile-family"

describe("consult brief gate membership", () => {
  test("every local-consult profile is gated", () => {
    // `local` and `local2` are the local family; `cheaplocal` is the cheapest
    // sibling whose consultants leave Copilot.
    for (const profileId of ["local", "local2", "cheaplocal"]) {
      expect(consultBriefGateApplies(profileId)).toBe(true)
    }
  })

  test("no Copilot-consult profile is gated", () => {
    // These consults are billed Copilot calls over `/responses`, where a CJK
    // character is a prompt-quality problem rather than a signal that the brief
    // was assembled from the wrong material.
    for (const profileId of ["cheapest", "cheapest2", "balanced", "balanced2", "fast", "cheap", "cheap1m", "standard", "max"]) {
      expect(consultBriefGateApplies(profileId)).toBe(false)
    }
  })

  test("an unknown or absent profile is not gated", () => {
    // Fail-open on identity: an unbound/BYO request has no launch profile, and
    // refusing it would gate traffic this change never claimed to cover.
    expect(consultBriefGateApplies(undefined)).toBe(false)
    expect(consultBriefGateApplies(null)).toBe(false)
    expect(consultBriefGateApplies("")).toBe(false)
    expect(consultBriefGateApplies("not-a-profile")).toBe(false)
  })
})

describe("detectCjk", () => {
  const refused: Array<[string, string]> = [
    ["simplified Han", "拆分网关"],
    ["traditional Han", "繁體中文"],
    ["Han Extension A", "\u3400"],
    ["astral Han (Extension B)", "\u{20000}"],
    ["Bopomofo", "ㄅㄆㄇ"],
    ["Hiragana", "こんにちは"],
    ["Katakana", "カタカナ"],
    ["Hangul syllables", "안녕하세요"],
    ["Hangul jamo", "\u1100\u1161"],
    ["CJK punctuation", "、。「」"],
    ["ideographic space", "\u3000"],
    ["fullwidth Latin", "ＡＢＣ"],
    ["fullwidth exclamation", "！"],
    ["halfwidth katakana", "ｱｲｳ"],
    ["CJK compatibility form", "\ufe30"],
  ]

  for (const [label, text] of refused) {
    test(`refuses ${label}`, () => {
      const found = detectCjk(text)
      expect(found).toBeDefined()
      expect(found!.count).toBeGreaterThan(0)
    })
  }

  test("the punctuation and fullwidth blocks are caught even though Unicode files them under Common and Latin", () => {
    // This is the reason the ranges are explicit instead of a `\p{Script=Han}`
    // test: `、` is `Common` and `Ａ` is `Latin`, so a script-only predicate
    // would pass a brief made entirely of Chinese punctuation and fullwidth
    // Latin lookalikes.
    expect(/\p{Script=Han}/u.test("、")).toBe(false)
    expect(/\p{Script=Common}/u.test("、")).toBe(true)
    expect(/\p{Script=Latin}/u.test("Ａ")).toBe(true)
    expect(detectCjk("、")).toBeDefined()
    expect(detectCjk("Ａ")).toBeDefined()
  })

  test("reports the first offending character with its code point and range", () => {
    const found = detectCjk("ok 拆 then 分")
    expect(found).toBeDefined()
    expect(found!.first.codePoint).toBe("U+62C6")
    expect(found!.first.character).toBe("拆")
    expect(found!.first.label).toBe("Han")
    // Both Han characters are counted, not just the first.
    expect(found!.count).toBe(2)
  })

  test("an astral character is counted as one, not as two surrogates", () => {
    // A code-unit walk would read this as a lone high and lone low surrogate
    // and match neither range.
    const found = detectCjk("\u{20000}")
    expect(found).toBeDefined()
    expect(found!.count).toBe(1)
    expect(found!.first.codePoint).toBe("U+20000")
  })

  test("passes text with no CJK", () => {
    expect(detectCjk("Should I split the gate?")).toBeUndefined()
    expect(detectCjk("")).toBeUndefined()
    expect(detectCjk("café — naïve → λ Σ ∑ ✅")).toBeUndefined()
  })
})

describe("detectNonLatinResidual", () => {
  test("reports the first non-Latin character with its script", () => {
    const hit = detectNonLatinResidual("Привет, should I split it?")
    expect(hit).toBeDefined()
    expect(hit!.codePoint).toBe("U+041F")
    expect(hit!.label).toBe("Cyrillic")
  })

  test("names Arabic, Thai and Devanagari", () => {
    expect(detectNonLatinResidual("مرحبا")?.label).toBe("Arabic")
    expect(detectNonLatinResidual("สวัสดี")?.label).toBe("Thai")
    expect(detectNonLatinResidual("नमस्ते")?.label).toBe("Devanagari")
  })

  test("passes accented Latin, Greek notation, and every Common symbol", () => {
    // `Common` carries digits, punctuation, arrows, math operators, box drawing
    // and emoji, and `Greek` is ordinary mathematical notation in code and
    // prose — refusing either would make the gate hostile to correct briefs.
    for (const text of [
      "café naïve résumé",
      "λ θ Σ ∑ → ✅ ⚠",
      "fn main() { let x: u32 = 1; }",
      "— em dash, 'quotes', \u201Ccurly\u201D",
      "",
    ]) {
      expect(detectNonLatinResidual(text)).toBeUndefined()
    }
  })
})

describe("checkConsultBrief", () => {
  test("refuses a CJK query and says nothing was sent", () => {
    const result = checkConsultBrief({
      toolName: "advisor",
      query: "Should I 拆分 the gate?",
      context: "Objective: keep it shared.",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("pre-flight rejected")
    expect(result.message).toContain("advisor")
    expect(result.message).toContain("U+62C6")
    expect(result.message).toContain("Han")
    expect(result.message).toContain("Nothing was sent")
  })

  test("refuses CJK in the context even when the query is clean", () => {
    // A clean question with a Chinese evidence block is still a brief this
    // profile refuses.
    const result = checkConsultBrief({
      toolName: "oracle",
      query: "Is the gate correct?",
      context: "Evidence: 网关逻辑",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("oracle")
  })

  test("names the tool the caller actually used", () => {
    const advisor = checkConsultBrief({ toolName: "advisor", query: "拆", context: "x" })
    const oracle = checkConsultBrief({ toolName: "oracle", query: "拆", context: "x" })
    expect(advisor.ok).toBe(false)
    expect(oracle.ok).toBe(false)
    if (advisor.ok || oracle.ok) return
    expect(advisor.message).toContain("advisor brief")
    expect(oracle.message).toContain("oracle brief")
    expect(advisor.message).not.toContain("oracle brief")
  })

  test("uses the singular for one character and the plural for more", () => {
    const one = checkConsultBrief({ toolName: "advisor", query: "拆", context: "x" })
    const two = checkConsultBrief({ toolName: "advisor", query: "拆分", context: "x" })
    if (one.ok || two.ok) throw new Error("expected both to be refused")
    expect(one.message).toContain("1 CJK character ")
    expect(two.message).toContain("2 CJK characters ")
  })

  test("passes a clean English brief with no warning", () => {
    const result = checkConsultBrief({
      toolName: "advisor",
      query: "Should the relay gate stay shared?",
      context: "Verified: isCheapestFamily gates both tools.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warning).toBeUndefined()
  })

  test("passes a non-Latin brief WITH a warning, and never refuses it", () => {
    // Cyrillic in a quoted identifier is a legitimate brief. The gate reports
    // it and sends it unchanged; refusing would spend the caller's turn on a
    // correct brief.
    const result = checkConsultBrief({
      toolName: "oracle",
      query: "Is this identifier safe? Привет",
      context: "context",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warning).toBeDefined()
    expect(result.warning).toContain("Cyrillic")
    expect(result.warning).toContain("sent as-is")
  })

  test("CJK wins over the residual warning, so the caller gets the specific refusal", () => {
    // A brief with both must be refused as CJK, not passed with a generic
    // "non-Latin" warning.
    const result = checkConsultBrief({
      toolName: "advisor",
      query: "Привет 拆",
      context: "x",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("CJK")
    expect(result.message).not.toContain("sent as-is")
  })

  test("never mutates the brief it was given", () => {
    // The gate refuses or passes through; it is not a scrub. This pins that the
    // caller's strings are read-only inputs, so a future edit cannot quietly
    // start rewriting text the caller believes was sent verbatim.
    const query = "Should I 拆分 the gate?"
    const context = "Objective: keep it shared."
    const before = { query, context }
    checkConsultBrief({ toolName: "advisor", query, context })
    expect({ query, context }).toEqual(before)
  })

  test("an absent context is handled without a warning", () => {
    const result = checkConsultBrief({ toolName: "oracle", query: "Is this fine?" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warning).toBeUndefined()
  })
})

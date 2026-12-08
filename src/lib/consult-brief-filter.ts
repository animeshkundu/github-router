/**
 * Deterministic language gate for consult briefs on the local-consult profiles.
 *
 * A brief written for `advisor` or `oracle` is prose plus code excerpts. On the
 * profiles whose consultants are reached over a transport the operator runs
 * (`local`, `local2`, `cheaplocal`) a brief that has drifted into Chinese — a
 * pasted ticket, a translated comment block, a copied chat log — is a signal
 * that the caller assembled the wrong material. This module refuses it rather
 * than letting it through, and it is deliberately a REFUSAL, not a scrub: the
 * byte cap in the MCP handler already refuses to silently truncate a brief, and
 * rewriting the caller's text would be the same failure with a friendlier face.
 * The caller rewrites the brief; nothing is altered on its behalf.
 *
 * Two predicates, two different severities:
 *
 *   - CJK (Han, Bopomofo, kana, Hangul, and the CJK punctuation/fullwidth/
 *     ideographic-space ranges) is a HARD REJECT. Those ranges are what Chinese
 *     text actually carries, so their presence is the claim being refused.
 *   - Everything else outside Latin/Greek/Common/Inherited (Cyrillic, Arabic,
 *     Thai, Devanagari, ...) is a WARNING, not a refusal. A brief may
 *     legitimately quote a non-Latin identifier, a transliterated name, or a
 *     symbol, and refusing those would make the gate hostile to correct
 *     briefs. The warning keeps the observation available without spending the
 *     caller's turn.
 *
 * Leaf module on purpose: no imports, no state, no I/O. The same strings are
 * measured in tests and logged in the handler, so nothing here may depend on
 * the MCP route.
 */

/**
 * A code point range the gate refuses outright.
 *
 * `range` is inclusive and covers the whole block the label names. The CJK
 * punctuation and fullwidth blocks are the reason this list is explicit rather
 * than a single `\p{Script=Han}` test: Unicode classifies `、` `。` `「` `」` as
 * `Common` and `Ａ` `Ｂ` as `Latin`, so a script-only test would pass a brief
 * made entirely of Chinese punctuation and fullwidth Latin lookalikes.
 */
interface CjkRange {
  label: string
  from: number
  to: number
}

const CJK_RANGES: ReadonlyArray<CjkRange> = Object.freeze([
  // Han ideographs: BMP, Extension A, compatibility, and the astral planes that
  // carry the rest. Extension B+ is where rarer traditional characters live, so
  // a traditional-Chinese brief is not missed by stopping at the BMP.
  { label: "Han", from: 0x3400, to: 0x4dbf },
  { label: "Han", from: 0x4e00, to: 0x9fff },
  { label: "Han", from: 0xf900, to: 0xfaff },
  { label: "Han", from: 0x20000, to: 0x2fa1f },
  // Bopomofo, including the extended block used for Taiwanese phonetic input.
  { label: "Bopomofo", from: 0x3100, to: 0x312f },
  { label: "Bopomofo", from: 0x31a0, to: 0x31bf },
  // Kana. Both scripts: a brief written in Japanese is the same class of "wrong
  // material" as one written in Chinese on these profiles.
  { label: "Hiragana", from: 0x3040, to: 0x309f },
  { label: "Katakana", from: 0x30a0, to: 0x30ff },
  { label: "Katakana", from: 0x31f0, to: 0x31ff },
  // Hangul: both jamo blocks and the precomposed syllables.
  { label: "Hangul", from: 0x1100, to: 0x11ff },
  { label: "Hangul", from: 0x3130, to: 0x318f },
  { label: "Hangul", from: 0xa960, to: 0xa97f },
  { label: "Hangul", from: 0xac00, to: 0xd7af },
  // CJK punctuation and symbols (`、。「」『』《》【】`, plus U+3000 ideographic
  // space). `Common` in Unicode, so a script test alone never sees them.
  { label: "CJK punctuation", from: 0x3000, to: 0x303f },
  // Fullwidth and halfwidth forms: `Ａ`..`Ｚ`, `！`, `？`, `（`, and halfwidth
  // katakana. A Chinese-language brief routinely uses these in place of ASCII,
  // and they render as near-invisible duplicates of Latin characters.
  { label: "fullwidth forms", from: 0xff00, to: 0xffef },
  // CJK compatibility forms (vertical and small variants used in CJK
  // typography).
  { label: "CJK compatibility", from: 0xfe10, to: 0xfe1f },
  { label: "CJK compatibility", from: 0xfe30, to: 0xfe4f },
])

/**
 * One negated probe for "outside the allowed scripts".
 *
 * A single regex rather than a per-script map: the check only needs to know
 * whether a character is admissible, and the label is resolved afterwards on
 * the one character that failed. `Latin` carries ASCII and every accented Latin
 * language; `Greek` is included because Greek letters are ordinary mathematical
 * notation in code and prose (`λ`, `θ`, `Σ`); `Common` covers digits,
 * punctuation, arrows, math operators, currency, box drawing and emoji, all of
 * which a legitimate brief uses; `Inherited` covers combining marks, which
 * belong to whatever script precedes them.
 */
const NON_ALLOWED_CHARACTER =
  /[^\p{Script=Latin}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}]/u

/**
 * Script names the residual warning can report, in probe order.
 *
 * Only consulted for the ONE character that already failed the negated probe,
 * so the cost is a handful of tests on a single code point. A script missing
 * from this list is reported as "non-Latin" rather than guessed at.
 */
const SCRIPT_LABELS: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Arabic", /\p{Script=Arabic}/u],
  ["Hebrew", /\p{Script=Hebrew}/u],
  ["Thai", /\p{Script=Thai}/u],
  ["Devanagari", /\p{Script=Devanagari}/u],
  ["Bengali", /\p{Script=Bengali}/u],
  ["Tamil", /\p{Script=Tamil}/u],
  ["Telugu", /\p{Script=Telugu}/u],
  ["Kannada", /\p{Script=Kannada}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Georgian", /\p{Script=Georgian}/u],
  ["Ethiopic", /\p{Script=Ethiopic}/u],
] as const)

/** One offending code point, with enough context to name it to the caller. */
export interface BriefCharacterHit {
  /** The code point itself, as `U+XXXX` (or `U+XXXXX` above the BMP). */
  codePoint: string
  /** The character, so a caller can see what it was. */
  character: string
  /** The range label for a CJK hit, or the script name for a residual one. */
  label: string
}

export interface BriefCjkFinding {
  /** How many characters in the text were refused. */
  count: number
  /** The first one, so the error can name a single concrete character. */
  first: BriefCharacterHit
}

/** The refused range containing `codePoint`, if any. */
function cjkRangeOf(codePoint: number): CjkRange | undefined {
  return CJK_RANGES.find(
    (candidate) => codePoint >= candidate.from && codePoint <= candidate.to,
  )
}

/**
 * The CJK characters in `text`, or `undefined` when there are none.
 *
 * Iterates by code point (`for...of`), not by UTF-16 code unit, so astral Han
 * (Extension B and beyond) is matched as one character rather than read as two
 * lone surrogates that no range covers.
 */
export function detectCjk(text: string): BriefCjkFinding | undefined {
  let count = 0
  let first: BriefCharacterHit | undefined
  for (const character of text) {
    const codePoint = character.codePointAt(0)
    if (codePoint === undefined) continue
    const range = cjkRangeOf(codePoint)
    if (!range) continue
    count += 1
    first ??= {
      codePoint: formatCodePoint(codePoint),
      character,
      label: range.label,
    }
  }
  return first ? { count, first } : undefined
}

/**
 * The first code point in `text` outside the allowed scripts.
 *
 * Only consulted AFTER {@link detectCjk} comes back empty, so a CJK brief is
 * always reported as CJK rather than as "some non-Latin script": the caller
 * needs the specific refusal, not the generic one.
 */
export function detectNonLatinResidual(text: string): BriefCharacterHit | undefined {
  const match = NON_ALLOWED_CHARACTER.exec(text)
  if (!match) return undefined
  const character = match[0]
  const codePoint = character.codePointAt(0)
  if (codePoint === undefined) return undefined
  return {
    codePoint: formatCodePoint(codePoint),
    character,
    label: scriptLabelOf(character),
  }
}

export type ConsultBriefCheck =
  | { ok: true; warning?: string }
  | { ok: false; message: string }

/**
 * The gate the MCP handler calls for one consult.
 *
 * `toolName` is only used in the message, so the same function serves `advisor`
 * and `oracle` and the refusal always names the tool the caller actually used.
 * Returns `ok: true` with an optional warning for the residual case; the caller
 * decides where a warning goes (today: a debug log).
 */
export function checkConsultBrief(args: {
  toolName: "advisor" | "oracle"
  query: string
  context?: string
}): ConsultBriefCheck {
  // Query first, then context: the query is the question, so a CJK character
  // there is the more useful one to name. Both are measured, because a clean
  // question with a Chinese evidence block is still a brief this profile
  // refuses.
  for (const part of [args.query, args.context ?? ""]) {
    const cjk = detectCjk(part)
    if (!cjk) continue
    const plural = cjk.count === 1 ? "character" : "characters"
    return {
      ok: false,
      message:
        `pre-flight rejected: ${args.toolName} brief contains ${cjk.count} CJK ${plural} `
        + `(first: ${cjk.first.codePoint} "${cjk.first.character}", ${cjk.first.label}). `
        + `This profile's consults require an English brief; rewrite the query and context `
        + `without CJK text and call again. Nothing was sent.`,
    }
  }
  const residual = detectNonLatinResidual(`${args.query}\n${args.context ?? ""}`)
  if (!residual) return { ok: true }
  return {
    ok: true,
    warning:
      `${args.toolName} brief contains non-Latin text `
      + `(${residual.codePoint} "${residual.character}", ${residual.label}); sent as-is`,
  }
}

/** `U+4E2D`, zero-padded to at least four digits. */
function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`
}

/** The script name for one already-rejected character, or `"non-Latin"`. */
function scriptLabelOf(character: string): string {
  for (const [label, probe] of SCRIPT_LABELS) {
    if (probe.test(character)) return label
  }
  return "non-Latin"
}

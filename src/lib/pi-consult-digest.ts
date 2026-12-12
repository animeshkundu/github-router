/**
 * Serialize a Pi session into the Anthropic-shape conversation the proxy's own
 * advisor renderer already understands.
 *
 * WHY THIS EXISTS. Claude Code's native advisor tool takes no arguments: the
 * proxy builds the brief from the request's `messages`. Pi's consultants are
 * MCP tools, so the model writes the brief itself and the conversation never
 * leaves the Pi process — the proxy has no session store to read. The Pi
 * extension closes that gap by serializing `sessionManager.buildContextEntries()`
 * into the consult's `context` argument, wrapped in
 * `CONSULT_DIGEST_OPEN`/`CLOSE` (`./consult-digest-sentinels`). The proxy then
 * renders and layers it with the SAME functions Claude's path uses, so the two
 * front-ends cannot drift.
 *
 * SHAPE MAPPING, not prose. Pi's blocks are `toolCall{id,name,arguments}` and
 * its tool output is a `role:"toolResult"` message
 * (`toolCallId`,`toolName`,`content`,`isError`); the proxy's renderer consumes
 * `tool_use{id,name,input}` and `tool_result{tool_use_id,content,is_error}`.
 * Emitting the Anthropic shape rather than flattened prose keeps the renderer's
 * tool-aware compression (bulk-input elision, head+tail truncation, error
 * windows) working unchanged, which is what makes a 24k-token window usable.
 *
 * THINKING IS DROPPED. Pi assistant blocks carry provider-specific
 * `thoughtSignature` replay data. It is opaque, it is not conversation, and it
 * must not travel to a consultant.
 *
 * SERIALIZABLE ON PURPOSE. This function is stringified into the generated Pi
 * extension (the same way `buildPiStatusPayload` is), so it may reference
 * nothing outside its own body — no imports, no module constants.
 */

/** One Anthropic-shape message the proxy renderer accepts. */
export interface PiDigestMessage {
  role: "user" | "assistant"
  content: Array<Record<string, unknown>>
}

export interface PiDigestOptions {
  /** Total characters of rendered TEXT to keep, newest-first. */
  maxChars: number
  /** Hard cap on how many entries to consider. */
  maxEntries: number
}

/**
 * Map Pi session entries to Anthropic-shape messages, bounded.
 *
 * Newest-first selection is deliberate: a consult asks about what is happening
 * NOW, so a truncated digest must keep the recent tail rather than the opening
 * turn. The proxy's renderer re-adds the original ask via `pinOriginalAsk`, so
 * dropping it here is safe.
 *
 * Returns an empty array when there is nothing usable, which the caller treats
 * as "fail open" — the consult then proceeds with the model's own brief exactly
 * as it does today.
 */
export function buildPiConsultDigest(
  entries: ReadonlyArray<unknown>,
  opts: PiDigestOptions,
): Array<PiDigestMessage> {
  function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  }

  /** Anthropic parts from one Pi content value; text or block array. */
  function toParts(content: unknown): Array<Record<string, unknown>> {
    if (typeof content === "string") {
      const text = content.trim()
      return text.length > 0 ? [{ type: "text", text }] : []
    }
    if (!Array.isArray(content)) return []
    const parts: Array<Record<string, unknown>> = []
    for (const raw of content) {
      const block = asRecord(raw)
      if (!block) continue
      const type = block.type
      if (type === "text") {
        const text = typeof block.text === "string" ? block.text.trim() : ""
        if (text.length > 0) parts.push({ type: "text", text })
        continue
      }
      if (type === "toolCall") {
        parts.push({
          type: "tool_use",
          id: typeof block.id === "string" ? block.id : "?",
          name: typeof block.name === "string" ? block.name : "?",
          input: asRecord(block.arguments) ?? {},
        })
        continue
      }
      // thinking / redactedThinking / image / anything else: dropped. Thinking
      // carries opaque provider replay data; images would need a token budget
      // this digest does not have.
    }
    return parts
  }

  /** One Pi entry -> one Anthropic-shape message, or undefined to skip it. */
  function toMessage(entry: unknown): PiDigestMessage | undefined {
    const outer = asRecord(entry)
    if (!outer) return undefined
    const message = asRecord(outer.message) ?? outer
    const role = message.role
    // `system` carries the prompt and tool loadout, not conversation. Sending
    // it would spend the digest budget restating what the consultant cannot
    // act on.
    if (role === "system") return undefined
    if (role === "user") {
      const parts = toParts(message.content)
      return parts.length > 0 ? { role: "user", content: parts } : undefined
    }
    if (role === "assistant") {
      const parts = toParts(message.content)
      return parts.length > 0 ? { role: "assistant", content: parts } : undefined
    }
    if (role === "toolResult") {
      // A tool result is its own message here and renders as a user-role
      // `tool_result` block, matching the Anthropic conversation shape the
      // renderer expects (results arrive on the user turn).
      const content = message.content
      let text = ""
      if (typeof content === "string") text = content
      else if (Array.isArray(content)) {
        const texts: Array<string> = []
        for (const raw of content) {
          const block = asRecord(raw)
          if (block && block.type === "text" && typeof block.text === "string") {
            texts.push(block.text)
          }
        }
        text = texts.join("\n")
      }
      if (text.trim().length === 0 && message.isError !== true) return undefined
      return {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: typeof message.toolCallId === "string" ? message.toolCallId : "?",
          content: text,
          is_error: message.isError === true,
        }],
      }
    }
    return undefined
  }

  const limit = Math.max(0, Math.floor(opts.maxEntries))
  const budget = Math.max(0, Math.floor(opts.maxChars))
  const source = Array.isArray(entries) ? entries : []

  // Walk backwards so a truncated digest keeps the recent tail, then restore
  // chronological order before returning.
  //
  // An entry that does not fit is SKIPPED, not a stop sign. One oversized
  // newest entry (a large `read` or `bash` result) used to end the walk on its
  // first iteration and return an empty digest, so a long session silently got
  // no curation at all — the failure mode was indistinguishable from "nothing
  // to curate". Skipping keeps the budget honest and lets the older entries
  // fill it.
  const picked: Array<PiDigestMessage> = []
  let spent = 0
  for (let i = source.length - 1; i >= 0 && picked.length < limit; i--) {
    const message = toMessage(source[i])
    if (!message) continue
    let cost = 0
    for (const part of message.content) {
      if (part.type === "text" && typeof part.text === "string") cost += part.text.length
      else if (part.type === "tool_result") cost += String(part.content ?? "").length
      else cost += JSON.stringify(part).length
    }
    if (spent + cost > budget) continue
    spent += cost
    picked.push(message)
  }
  picked.reverse()
  return picked
}

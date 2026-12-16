/**
 * Local-family compaction headroom: give the SUMMARIZATION request the thinking
 * budget the launch configured, and a temporary larger window so Pi's own clamp
 * does not trim that budget back to the truncating ceiling.
 *
 * WHY THE EXTENSION IS THE SEAM. Pi's compaction pipeline builds summarization
 * options itself (`createSummarizationOptions` in the installed
 * `dist/core/compaction/compaction.js`): `{ signal, apiKey, headers, env,
 * sessionId }` plus an optional `reasoning`. It never carries `thinkingBudgets`
 * — the agent-level budgets reach only the main loop (`Agent.createLoopConfig`
 * → `pi-agent-core/dist/agent.js:316`). So `pi-ai`'s `adjustMaxTokensForThinking`
 * falls back to the stock 16 384 for every summary. `before_provider_request`
 * does not fire for summarization calls at all (measured against Pi 1.10.0),
 * but the provider's `streamSimple` does see every request, and
 * `pi.registerProvider("gh-router", { api, streamSimple })` (registering an API
 * stream handler without `models`) preserves the models.json rows and their
 * per-row headers while wrapping that call.
 *
 * WHY A TEMPORARY 400K WINDOW. The local family's 272K window is deliberate
 * policy (`PI_LOCAL_CONTEXT_TOKENS`) and stays the budget for every ordinary
 * turn. The summarization call is the one request that needs more: with the
 * 272K window, a summary whose input is 211 200 (the 85% trigger minus
 * `keepRecentTokens`) is clamped to 31 744 `budget_tokens` no matter what the
 * launch configured. Bumping ONLY the summary request's model copy to
 * `contextWindow: 400000, maxTokens: 132096` delivers the full 131 072 budget
 * for any input up to 232 960 (`(400000 − 132096) / 1.15`), and the 272K row
 * is untouched for every other request — the reset is structural, because the
 * bump lives on a per-request clone rather than on the registered model.
 *
 * WHY `maxTokens: 132096`. The Anthropic provider sends
 * `budget_tokens = min(budget, max_tokens − 1024)` (Pi's `MIN_ANSWER_TOKENS`),
 * so a 131 072 budget needs `max_tokens ≥ 132 096`. The row's own 128 000 cap
 * (`PI_MAX_TOKENS_FALLBACK`) would trim the delivered budget to 126 976.
 *
 * The endpoint was measured to accept up to ~720K input (1M per the operator),
 * so the bumped summary request (211 200 input + 131 072 budget ≈ 342K) stays
 * well inside what it serves.
 *
 * The extension import of `@earendil-works/pi-ai/compat` resolves through Pi's
 * own loader aliases; under a bare Bun import (tests) it rejects, which the
 * emitted try/catch swallows — the seam fails open and the session runs
 * exactly as before.
 */

import {
  PI_LOCAL_COMPACTION_CONTEXT_WINDOW,
  PI_LOCAL_COMPACTION_MAX_TOKENS,
  PI_LOCAL_THINKING_BUDGETS,
  type PiProfileId,
} from "./pi-models-settings"
import { isLocalFamily } from "./profile-family"

/** Pi's summarization system-prompt marker (`SUMMARIZATION_SYSTEM_PROMPT`). */
export const PI_LOCAL_SUMMARY_MARKER =
  "You are a context summarization assistant."

/** Flatten a normalized transcript's leading system message(s) to plain text. */
export function summarizationSystemText(context: unknown): string {
  const messages = (context as { messages?: unknown } | null | undefined)
    ?.messages
  if (!Array.isArray(messages)) return ""
  let text = ""
  for (const message of messages) {
    if (!message || (message as { role?: unknown }).role !== "system")
      continue
    const content = (message as { content?: unknown }).content
    if (typeof content === "string") {
      text += content
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (
          block &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          text += (block as { text: string }).text
        }
      }
    }
    // `normalizeContext` folds the system prompt into `content`, but a
    // projected system message may carry named `sections` instead.
    const sections = (message as { sections?: unknown }).sections
    if (sections && typeof sections === "object") {
      for (const value of Object.values(sections as Record<string, unknown>)) {
        if (typeof value === "string") text += value
      }
    }
  }
  return text
}

/** Whether `context` is a compaction/branch-summarization request. */
export function isLocalSummarizationContext(
  context: unknown,
  marker: string,
): boolean {
  return summarizationSystemText(context).includes(marker)
}

export interface LocalSummarizationPlan {
  marker: string
  contextWindow: number
  maxTokens: number
  thinkingBudgets: Readonly<Record<string, number>>
}

/**
 * Apply the summary-request bump: identity for every ordinary turn, and for a
 * summarization turn a cloned model with the larger temporary window/output
 * cap plus the launch's configured thinking budgets.
 */
export function bumpLocalSummarizationRequest(
  model: unknown,
  context: unknown,
  options: unknown,
  plan: LocalSummarizationPlan,
): { model: unknown; options: unknown } {
  if (!isLocalSummarizationContext(context, plan.marker)) {
    return { model, options }
  }
  const source =
    model && typeof model === "object"
      ? (model as Record<string, unknown>)
      : {}
  const currentWindow =
    typeof source.contextWindow === "number" ? source.contextWindow : 0
  const currentMaxTokens =
    typeof source.maxTokens === "number" ? source.maxTokens : 0
  const nextModel = {
    ...source,
    contextWindow: Math.max(currentWindow, plan.contextWindow),
    maxTokens: Math.max(currentMaxTokens, plan.maxTokens),
  }
  const currentOptions =
    options && typeof options === "object"
      ? (options as Record<string, unknown>)
      : {}
  const existing = currentOptions.thinkingBudgets
  const nextBudgets = {
    ...plan.thinkingBudgets,
    ...(existing && typeof existing === "object"
      ? (existing as Record<string, number>)
      : {}),
  }
  return {
    model: nextModel,
    options: { ...currentOptions, thinkingBudgets: nextBudgets },
  }
}

/** Whether the extension carries the local compaction section at all. */
export function piLocalCompactionEnabled(profileId: PiProfileId): boolean {
  return isLocalFamily(profileId)
}

/**
 * The emitted extension section. Emitted for the local family only, and LAST
 * in the factory body: the top-level `await` on the dynamic import must not
 * delay any of the synchronous registrations above it.
 */
export function buildPiLocalCompactionSection(): Array<string> {
  const plan: LocalSummarizationPlan = {
    marker: PI_LOCAL_SUMMARY_MARKER,
    contextWindow: PI_LOCAL_COMPACTION_CONTEXT_WINDOW,
    maxTokens: PI_LOCAL_COMPACTION_MAX_TOKENS,
    thinkingBudgets: { ...PI_LOCAL_THINKING_BUDGETS },
  }
  return [
    `  // ---- local compaction headroom: summary-only budget + window ----`,
    `  // Pi builds summarization options without thinkingBudgets, so every`,
    `  // summary falls back to the stock 16384 budget and truncates. Wrap the`,
    `  // gh-router provider's streamSimple: ordinary turns pass through on the`,
    `  // 272K row unchanged; a summarization request gets the configured budgets`,
    `  // and a temporary 400K window / 132096 max_tokens clone, so Pi's clamp`,
    `  // does not trim the budget back. Fail-open: no compat module, no wrapper.`,
    `  try {`,
    `    if (typeof pi.registerProvider === "function") {`,
    `      const LOCAL_SUMMARY_MARKER = ${JSON.stringify(plan.marker)};`,
    `      const LOCAL_SUMMARY_WINDOW = ${plan.contextWindow};`,
    `      const LOCAL_SUMMARY_MAX_TOKENS = ${plan.maxTokens};`,
    `      const LOCAL_SUMMARY_BUDGETS = ${JSON.stringify(plan.thinkingBudgets)};`,
    `      const summarizationSystemText = (${summarizationSystemText.toString()});`,
    `      const isLocalSummarizationContext = (${isLocalSummarizationContext.toString()});`,
    `      const bumpLocalSummarizationRequest = (${bumpLocalSummarizationRequest.toString()});`,
    `      const piAiCompat = await import("@earendil-works/pi-ai/compat");`,
    `      const localApi = piAiCompat.anthropicMessagesApi();`,
    `      pi.registerProvider("gh-router", {`,
    `        api: "anthropic-messages",`,
    `        streamSimple(model, context, options) {`,
    `          const next = bumpLocalSummarizationRequest(model, context, options, {`,
    `            marker: LOCAL_SUMMARY_MARKER,`,
    `            contextWindow: LOCAL_SUMMARY_WINDOW,`,
    `            maxTokens: LOCAL_SUMMARY_MAX_TOKENS,`,
    `            thinkingBudgets: LOCAL_SUMMARY_BUDGETS,`,
    `          });`,
    `          return localApi.streamSimple(next.model, context, next.options);`,
    `        },`,
    `      });`,
    `    }`,
    `  } catch {}`,
  ]
}

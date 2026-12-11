/**
 * Fixed identities for the literal `github-router claude -m local` and
 * `-m local2` launch profiles.
 *
 * Both profiles route the MAIN agent loop at a locally running model server
 * instead of Copilot, so their model ids are the three Anthropic tier names the
 * server itself resolves (`opus` / `sonnet` / `haiku`) rather than catalog
 * slugs. Nothing here assumes which stack is serving them, what else its model
 * list contains, or that any capability beyond "Claude Code works with it" is
 * present. The two consultants carry their own opaque ids (`advisor` /
 * `oracle`) and are likewise described by transport only, never by an inferred
 * backend model.
 *
 * Everything that is NOT a model identity is inherited from
 * `CHEAPEST_PROFILE_CONTRACT` by reference rather than copied: the roster
 * (`Explore` / `General-Purpose` / `reviewer`, no `Plan`), the delegation graph,
 * the per-role efforts, the synthesized peer set and the 200K windows are the
 * cheapest profile's, so "the prompts are the same as cheapest" holds by
 * construction and cannot drift one file away from the prose that describes it.
 *
 * Declared deltas only:
 *   - `models` / `nativeModels` — the local tier ids, plus the two consultant
 *     ids the local endpoint publishes.
 *   - `oracleModel` / `advisorModel` — the consult ids, and
 *     `consultTransport: "local"`. Both consults go to the SAME endpoint the
 *     lead already talks to: `local` may bill no Copilot model at all. `local2`
 *     overrides all of it back to its billed Copilot slug; the transport field
 *     is what every consumer branches on, so the two profiles differ by
 *     transport rather than by whether a consultant exists.
 *   - NO `leadEffort`. The launcher seeds `CLAUDE_CODE_EFFORT_LEVEL` for the
 *     cheapest family, and we know nothing about the local server's effort
 *     ladder, so the client's own picker decides. The type-level absence is
 *     what stops a future edit from seeding one by accident.
 */

import {
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_DEFAULT,
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MAX,
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MIN,
  CHEAPEST_PROFILE_DELEGATION_GRAPH,
  CHEAPEST_PROFILE_NATIVE_AGENT_NAMES,
  CHEAPEST_PROFILE_NATIVE_EFFORTS,
  CHEAPEST_PROFILE_SUBAGENT_CONTEXT_TOKENS,
  CHEAPEST_PROFILE_SYNTHESIZED_PEERS,
  type CheapestProfileNativeAgentName,
} from "./cheapest-profile-contract"
import { CHEAPEST2_SOL_MODEL } from "./cheapest2-profile-contract"
import { LOCAL_CONSULT_MODELS } from "./local-consult-models"
import { LOCAL_CONSULT_EFFORT } from "./local-egress-constants"

/**
 * The three ids the local endpoint resolves. Claude Code's `/model` picker and
 * its tier env vars speak these names, and the server maps each onto whatever
 * it actually has loaded, so the proxy never learns (or guesses) a real model
 * slug.
 */
export const LOCAL_PROFILE_TIER_MODELS = Object.freeze({
  opus: "opus",
  sonnet: "sonnet",
  haiku: "haiku",
} as const)

export const LOCAL_PROFILE_MODELS = Object.freeze({
  lead: LOCAL_PROFILE_TIER_MODELS.opus,
  explore: LOCAL_PROFILE_TIER_MODELS.haiku,
  "General-Purpose": LOCAL_PROFILE_TIER_MODELS.sonnet,
  reviewer: LOCAL_PROFILE_TIER_MODELS.opus,
  /**
   * A local consult of the endpoint the lead already uses, under the id that
   * endpoint publishes for the Oracle role. It is deliberately no longer the
   * lead tier id: the two roles are different consult slots even though the
   * proxy knows nothing about what answers behind either one.
   *
   * This is the one place where the "an oracle is a Copilot consult" default is
   * deliberately not taken. `local` may bill no Copilot model at all, so a
   * Copilot-served Oracle would not be an expensive consultant — it would be an
   * unreachable role, and the launch would advertise a tool whose every call is
   * refused by the egress policy. `local2` keeps a Copilot slug
   * (see `LOCAL2_PROFILE_CONTRACT`), which is what makes the two profiles
   * differ by transport rather than by tier name.
   */
  oracle: LOCAL_CONSULT_MODELS.oracle,
  advisor: LOCAL_CONSULT_MODELS.advisor,
} as const)

export const LOCAL_PROFILE_NATIVE_AGENT_NAMES = CHEAPEST_PROFILE_NATIVE_AGENT_NAMES

export type LocalProfileNativeAgentName = CheapestProfileNativeAgentName

export const LOCAL_PROFILE_NATIVE_MODELS: Readonly<
  Record<LocalProfileNativeAgentName, string>
> = Object.freeze({
  Explore: LOCAL_PROFILE_MODELS.explore,
  "General-Purpose": LOCAL_PROFILE_MODELS["General-Purpose"],
  reviewer: LOCAL_PROFILE_MODELS.reviewer,
})

/**
 * Per-role efforts are the cheapest profile's verbatim. They ride on the
 * subagent `.md` frontmatter, which is a prompt-level preference the local
 * server may ignore; the LEAD effort is deliberately NOT seeded (see above).
 */
export const LOCAL_PROFILE_NATIVE_EFFORTS = CHEAPEST_PROFILE_NATIVE_EFFORTS

/** 200K: enforced client-side by `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`. */
export const LOCAL_PROFILE_LEAD_CONTEXT_TOKENS = 200_000 as const
export const LOCAL_PROFILE_SUBAGENT_CONTEXT_TOKENS =
  CHEAPEST_PROFILE_SUBAGENT_CONTEXT_TOKENS

export const LOCAL_PROFILE_ORACLE_MODEL = LOCAL_PROFILE_MODELS.oracle

/**
 * The effort this profile's Oracle requests.
 *
 * NOT the cheapest profile's value, and not a claim about the server: it is
 * `LOCAL_CONSULT_EFFORT`, the one number a local consult asks for. This
 * declaration is the SOURCE of that number on every surface — the descriptor,
 * the Pi agent frontmatter and the `output_config.effort` the wire carries are
 * all read from it (the Oracle path passes `oracleEffort` straight into
 * `sendLocalMessages`).
 *
 * Three surfaces once disagreed about one role: the contract and the Pi agent
 * file said `high` while `sendLocalMessages` wrote its own constant `max`, so a
 * descriptor, a frontmatter and a request body described three different
 * consults and no code path could notice. That is history now — all three read
 * this declaration, which is `high`.
 */
export const LOCAL_PROFILE_ORACLE_EFFORT = LOCAL_CONSULT_EFFORT

/**
 * The Advisor on `local`: the same opaque id the endpoint publishes, at the
 * same declared effort as the Oracle. The client label is also `advisor` — a
 * name Claude Code does not resolve through its own alias registry, so it
 * reaches the native Advisor tool's `model` field verbatim and satisfies the
 * strict client-drift check.
 *
 * No context/transcript budgets are declared here. Nothing reads them for a
 * local consult: the curated transcript budget comes from
 * `resolveCheapestAdvisorTranscriptTokens()` and the window from the shared
 * `subagentContextTokens`. Declaring them would be dead configuration.
 */
export const LOCAL_PROFILE_ADVISOR_MODEL = LOCAL_CONSULT_MODELS.advisor
export const LOCAL_PROFILE_ADVISOR_CLIENT_MODEL = "advisor" as const
export const LOCAL_PROFILE_ADVISOR_EFFORT = LOCAL_CONSULT_EFFORT

export const LOCAL_PROFILE_SYNTHESIZED_PEERS = CHEAPEST_PROFILE_SYNTHESIZED_PEERS
export type LocalProfileSynthesizedPeer =
  (typeof LOCAL_PROFILE_SYNTHESIZED_PEERS)[number]

export const LOCAL_PROFILE_DELEGATION_GRAPH = CHEAPEST_PROFILE_DELEGATION_GRAPH

/**
 * Every fixed identity for `-m local` in one frozen aggregate.
 *
 * `local2` derives from this by spread, but re-asserts every field whose value
 * changes: both consult ids and efforts, the transport, and now `models.advisor`
 * as well. A sibling must declare its deltas rather than inherit one silently.
 */
export const LOCAL_PROFILE_CONTRACT = Object.freeze({
  models: LOCAL_PROFILE_MODELS,
  tierModels: LOCAL_PROFILE_TIER_MODELS,
  nativeAgentNames: LOCAL_PROFILE_NATIVE_AGENT_NAMES,
  nativeModels: LOCAL_PROFILE_NATIVE_MODELS,
  nativeEfforts: LOCAL_PROFILE_NATIVE_EFFORTS,
  leadContextTokens: LOCAL_PROFILE_LEAD_CONTEXT_TOKENS,
  subagentContextTokens: LOCAL_PROFILE_SUBAGENT_CONTEXT_TOKENS,
  oracleModel: LOCAL_PROFILE_ORACLE_MODEL,
  oracleEffort: LOCAL_PROFILE_ORACLE_EFFORT,
  advisorModel: LOCAL_PROFILE_ADVISOR_MODEL,
  advisorClientModel: LOCAL_PROFILE_ADVISOR_CLIENT_MODEL,
  advisorEffort: LOCAL_PROFILE_ADVISOR_EFFORT,
  synthesizedPeers: LOCAL_PROFILE_SYNTHESIZED_PEERS,
  delegationGraph: LOCAL_PROFILE_DELEGATION_GRAPH,
  /**
   * The consultant here is served by the local endpoint, not Copilot.
   *
   * This field, not the profile id, is what the Oracle descriptor, the catalog
   * gate, the dispatch branch and the Pi agent-file emitter branch on, so a
   * future member can move its consult without touching those sites. `local2`
   * overrides it back to `"copilot"` together with the Sol slug, because its
   * Advisor is billed and must stay inside the `{sol, luna}` ceiling.
   */
  consultTransport: "local" as const,
})

export type LocalProfileContract = typeof LOCAL_PROFILE_CONTRACT

/**
 * The `-m local2` Advisor: `gpt-6.2-sol` on Copilot, `high`, at the cheapest
 * family's default window and curated ("small digest") transcript budget.
 *
 * The lead turn stays local and free; only the Advisor consult is billed.
 */
export const LOCAL2_PROFILE_ADVISOR_MODEL = CHEAPEST2_SOL_MODEL
export const LOCAL2_PROFILE_ADVISOR_CLIENT_MODEL = CHEAPEST2_SOL_MODEL
export const LOCAL2_PROFILE_ADVISOR_CONTEXT_TOKENS =
  LOCAL_PROFILE_SUBAGENT_CONTEXT_TOKENS
export const LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_DEFAULT =
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_DEFAULT
export const LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MIN =
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MIN
export const LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MAX =
  CHEAPEST_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MAX

/** Matches `cheapest2`: the curated protégé consult runs its advisor at `high`. */
export const LOCAL2_PROFILE_ADVISOR_EFFORT = "high" as const

/**
 * The `-m local2` aggregate: the local contract with both consultants moved
 * back onto Copilot.
 *
 * The base contract now carries the advisor fields, so presence alone says
 * nothing about transport. Every field that differs is re-asserted explicitly —
 * including `models.advisor`, which the base spread would otherwise carry as
 * the local endpoint's id. A sibling declares its deltas; it never inherits
 * a consult identity by accident.
 */
export const LOCAL2_PROFILE_CONTRACT = Object.freeze({
  ...LOCAL_PROFILE_CONTRACT,
  /**
   * `local2`'s consultants stay BILLED, so this profile has to undo every
   * local-consult declaration the base spread carries: both ids, the transport,
   * the efforts and now the Advisor's model slot too. Without these overrides
   * the spread would silently move the Advisor onto the local endpoint and the
   * `{sol, luna}` egress ceiling would never be exercised.
   */
  models: {
    ...LOCAL_PROFILE_MODELS,
    advisor: LOCAL2_PROFILE_ADVISOR_MODEL,
    oracle: CHEAPEST2_SOL_MODEL,
  } as const,
  oracleModel: CHEAPEST2_SOL_MODEL,
  // The Oracle is Copilot-served again, so it must ALSO stop inheriting the
  // base contract's local-consult effort: this consult is catalog-gated against
  // the effort it declares.
  oracleEffort: "high" as const,
  consultTransport: "copilot" as const,
  advisorModel: LOCAL2_PROFILE_ADVISOR_MODEL,
  advisorClientModel: LOCAL2_PROFILE_ADVISOR_CLIENT_MODEL,
  advisorContextTokens: LOCAL2_PROFILE_ADVISOR_CONTEXT_TOKENS,
  advisorTranscriptTokensDefault:
    LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_DEFAULT,
  advisorTranscriptTokensMin: LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MIN,
  advisorTranscriptTokensMax: LOCAL2_PROFILE_ADVISOR_TRANSCRIPT_TOKENS_MAX,
  advisorEffort: LOCAL2_PROFILE_ADVISOR_EFFORT,
})

export type Local2ProfileContract = typeof LOCAL2_PROFILE_CONTRACT

/** The local lead slug, used by the child-env/tier-row wiring. */
export const LOCAL_PROFILE_LEAD_MODEL = LOCAL_PROFILE_MODELS.lead

import { timingSafeEqual } from "node:crypto"
import { randomUUID } from "node:crypto"

import type { LaunchProfileId } from "./launch-profile"
import { state, type LaunchRegistryEntry } from "./state"

export type { LaunchRegistryEntry }

export type McpAudience = "shared" | "lead-peers"

export interface McpAuthContext {
  launch: LaunchRegistryEntry
  audience: McpAudience
}

/**
 * Prefix marking a synthetic credential's `accessToken` as carrying a
 * `/v1/messages` launch-binding secret.
 *
 * A launch normally proves its identity with `LAUNCH_SECRET_HEADER`, which
 * rides on `ANTHROPIC_CUSTOM_HEADERS`. Claude Code's agent-teams spawn passes
 * an environment allowlist that deliberately drops that variable, so a
 * teammate cannot present the header. It DOES inherit `CLAUDE_CONFIG_DIR` and
 * sends that directory's `.credentials.json` access token as
 * `Authorization: Bearer`, so the local-family launch writes its secret here
 * as the one channel that reaches teammates.
 *
 * The prefix is what keeps this separable from the untouched
 * `github-router-synthetic` token every other launch writes: only a prefixed
 * token asserts a launch identity, and only a prefixed token that fails to
 * match is rejected. See `runMessagesIdentityPreflight`.
 */
export const LAUNCH_BOUND_TOKEN_PREFIX = "github-router-launch:"

/** Build the launch-bound `accessToken` for a launch secret. */
export function launchBoundAccessToken(secret: string): string {
  return `${LAUNCH_BOUND_TOKEN_PREFIX}${secret}`
}

/**
 * Register a new authenticated launch (a `github-router claude` process, or
 * `serve`'s per-repo session) in the keyed registry. Returns the stored
 * entry, including the generated `launchId` when the caller didn't supply
 * one.
 *
 * Callers are expected to mint `nonce` and `secret` as independent random
 * tokens (see `src/claude.ts` / `src/lib/serve/enhancements.ts`) — this
 * function stores whatever it's given without generating credentials
 * itself, so a caller cannot accidentally rely on it for randomness.
 */
export function registerLaunch(params: {
  profileId: LaunchProfileId
  nonce: string
  leadPeersNonce?: string
  secret: string
  allowedGroups?: ReadonlySet<string>
  allowedPersonas?: ReadonlySet<string>
  surface?: "pi" | "claude"
  launchId?: string
}): LaunchRegistryEntry {
  if (params.leadPeersNonce && constantTimeStringEqual(params.nonce, params.leadPeersNonce)) {
    throw new Error("registerLaunch: leadPeersNonce must be distinct from nonce")
  }
  const entry: LaunchRegistryEntry = {
    launchId: params.launchId ?? randomUUID(),
    nonce: params.nonce,
    leadPeersNonce: params.leadPeersNonce,
    secret: params.secret,
    profileId: params.profileId,
    allowedGroups: params.allowedGroups,
    allowedPersonas: params.allowedPersonas,
    surface: params.surface,
    createdAt: Date.now(),
  }
  state.launchRegistry.set(entry.launchId, entry)
  return entry
}

/**
 * Record the client's Claude Code session id on its launch entry.
 *
 * The local consult egress needs an `x-claude-code-session-id` for prompt-cache
 * routing, and the MCP client does not send one. `/v1/messages` does, and the
 * identity preflight is the point where that request is tied to a launch, so
 * the id is captured there and read back by the MCP route. Latest value wins
 * because `/clear` begins a new session; keeping the first id would pin every
 * later consult to a dead one.
 *
 * A missing or blank header is ignored rather than clearing the field: a
 * request without the header is not evidence that the session ended.
 */
export function rememberLaunchSessionId(
  launch: LaunchRegistryEntry | undefined,
  sessionId: string | undefined,
): void {
  if (launch === undefined) return
  const trimmed = sessionId?.trim()
  if (trimmed === undefined || trimmed.length === 0) return
  launch.sessionId = trimmed
}

/** Remove one launch's entry. Idempotent — removing an already-removed or
 *  never-registered id is a no-op. Called from the launch's own cleanup
 *  path so a torn-down session's credentials stop authenticating. */
export function unregisterLaunch(launchId: string): void {
  state.launchRegistry.delete(launchId)
}

/** Test/shutdown helper: drop every registered launch. */
export function clearLaunchRegistry(): void {
  state.launchRegistry.clear()
}

/**
 * Constant-time string compare. Per-launch credentials are random tokens,
 * not secrets an attacker gets many guesses at over the network within one
 * process lifetime, so timing attacks aren't a realistic concern here — but
 * it costs nothing and matches the prior nonce-compare's posture.
 */
function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
  } catch {
    return false
  }
}

/**
 * Find the launch whose `/mcp` bearer (`nonce` or `leadPeersNonce`) matches,
 * returning the launch entry and the identified audience ("shared" vs "lead-peers").
 */
export function findLaunchMcpAuthByNonce(nonce: string): McpAuthContext | undefined {
  for (const entry of state.launchRegistry.values()) {
    if (entry.leadPeersNonce && constantTimeStringEqual(entry.leadPeersNonce, nonce)) {
      return { launch: entry, audience: "lead-peers" }
    }
    if (constantTimeStringEqual(entry.nonce, nonce)) {
      return { launch: entry, audience: "shared" }
    }
  }
  return undefined
}

/**
 * Find the launch whose `/mcp` bearer (`nonce` or `leadPeersNonce`) matches. Linear scan over
 * `state.launchRegistry` — expected to hold a handful of entries at most
 * (one per concurrently running `claude`/`serve` session), so this is not a
 * hot-path concern. Returns undefined (never throws) when nothing matches,
 * including when the registry is empty (the "not enabled" case).
 */
export function findLaunchByNonce(nonce: string): LaunchRegistryEntry | undefined {
  return findLaunchMcpAuthByNonce(nonce)?.launch
}

/** Find the launch whose `/v1/messages` identity-preflight bearer
 *  (`secret`) matches. Mirrors `findLaunchByNonce`. */
export function findLaunchBySecret(secret: string): LaunchRegistryEntry | undefined {
  for (const entry of state.launchRegistry.values()) {
    if (constantTimeStringEqual(entry.secret, secret)) return entry
  }
  return undefined
}

/** Look up a launch by its own opaque id (not a credential — used by
 *  cleanup paths that already hold the `LaunchRegistryEntry` they
 *  registered). */
export function getLaunchById(launchId: string): LaunchRegistryEntry | undefined {
  return state.launchRegistry.get(launchId)
}

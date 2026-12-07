import nodePath from "node:path"

/**
 * Path hygiene for the artifact tools.
 *
 * This module is INPUT HYGIENE, not authorization. The server owns the allowed
 * roots and the verb semantics; a token-bearing client (or a plain HTTP call)
 * reaches the artifact API without going through this file at all, so nothing
 * here may be treated as a security boundary. What it does buy:
 *
 *  - The model can pass a workspace-relative path (`docs/plan.html`) and get the
 *    absolute path the server will actually see, instead of the server resolving
 *    it against ITS cwd and silently reading a different file.
 *  - `~` expands the way a human means it.
 *  - A model that guesses a path outside every root gets an actionable error
 *    (with the root list) BEFORE the request, rather than a 403 it cannot act on.
 */

/** `~`-prefix expansion. Only `~` and `~/...` (and the Windows separator form). */
export function expandHome(input: string, homedir?: string): string {
  const home = homedir ?? process.env.HOME ?? process.env.USERPROFILE ?? ""
  if (!home) return input
  if (input === "~") return home
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return nodePath.join(home, input.slice(2))
  }
  return input
}

/**
 * Resolve a caller-supplied artifact path to an absolute path.
 *
 * A relative path is resolved against the session workspace when we know it, so
 * `docs/plan.html` means the file in the repo the agent is working in rather than
 * whatever directory the proxy was launched from. Absolute paths and `~` paths
 * are honoured as written.
 */
export function resolveArtifactPath(
  raw: string,
  options: { workspace?: string; homedir?: string; cwd?: string } = {},
): string {
  const expanded = expandHome(raw, options.homedir)
  if (nodePath.isAbsolute(expanded)) return nodePath.normalize(expanded)
  const base = options.workspace && nodePath.isAbsolute(options.workspace)
    ? options.workspace
    : options.cwd ?? process.cwd()
  return nodePath.normalize(nodePath.resolve(base, expanded))
}

/**
 * Path to send the SERVER for an open/update target.
 *
 * Only `~` is expanded here. Everything else is sent as the caller wrote it:
 * a RELATIVE path must stay relative so the server resolves it against its own
 * baseFolder — the workspace it actually serves. Resolving it locally would use
 * THIS process's cwd, which is the proxy launch directory, not the session's.
 */
export function artifactPathForServer(raw: string, homedir?: string): string {
  return expandHome(raw, homedir)
}

/** A root the server will accept an artifact from, as `/roots` reports it. */
export interface ArtifactRootInfo {
  id: string
  mode: "rw" | "ro" | string
}

/**
 * Turn a server 403 body into the guidance a model can act on.
 *
 * The server's 403 carries `error.allowedRoots` (ids + modes, never absolute
 * host paths). We surface that verbatim so the retry is informed: "the workspace
 * and ~/.claude are allowed" beats "Access denied".
 */
export function describeRootsForError(detail: unknown): string | undefined {
  if (typeof detail !== "object" || detail === null) return undefined
  const error = (detail as Record<string, unknown>).error
  if (typeof error !== "object" || error === null) return undefined
  const roots = (error as Record<string, unknown>).allowedRoots
  if (!Array.isArray(roots) || roots.length === 0) return undefined
  const shown = roots
    .map((root) => {
      if (typeof root !== "object" || root === null) return undefined
      const record = root as Record<string, unknown>
      if (typeof record.id !== "string") return undefined
      return `${record.id}${typeof record.mode === "string" ? ` (${record.mode})` : ""}`
    })
    .filter((value): value is string => value !== undefined)
  if (shown.length === 0) return undefined
  return `allowed artifact roots: ${shown.join(", ")}`
}

/** Directory (relative to the chosen root) that server-created artifacts land in. */
export const CREATED_ARTIFACT_DIR = ".aiordie/artifacts"

/**
 * The fallback location for an artifact the SERVER cannot place (an older
 * ai-or-die without POST /create). Mirrors the server's own layout so both
 * writers agree, and keeps artifacts out of the repo's tracked tree.
 */
export function createdArtifactPath(workspace: string, name: string, extension: string): string {
  const slug = slugifyArtifactName(name)
  return nodePath.join(workspace, ...CREATED_ARTIFACT_DIR.split("/"), `${slug}${extension}`)
}

export function slugifyArtifactName(raw: string): string {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return cleaned || "artifact"
}

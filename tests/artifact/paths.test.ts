import path from "node:path"

import { describe, expect, test } from "bun:test"

import {
  artifactPathForServer,
  createdArtifactPath,
  describeRootsForError,
  expandHome,
  resolveArtifactPath,
  slugifyArtifactName,
} from "../../src/lib/artifact/paths"

const HOME = process.platform === "win32" ? "C:\\Users\\someone" : "/home/someone"
const WORKSPACE = process.platform === "win32" ? "C:\\repo" : "/repo"

describe("expandHome", () => {
  test("expands ~ and ~/x, leaves everything else alone", () => {
    expect(expandHome("~", HOME)).toBe(HOME)
    expect(expandHome("~/notes", HOME)).toBe(path.join(HOME, "notes"))
    expect(expandHome("~other/notes", HOME)).toBe("~other/notes")
    expect(expandHome("/abs/path", HOME)).toBe("/abs/path")
    expect(expandHome("rel/path", HOME)).toBe("rel/path")
  })

  test("leaves the input untouched when there is no home to expand to", () => {
    expect(expandHome("~/x", "")).toBe("~/x")
  })
})

describe("resolveArtifactPath", () => {
  test("resolves a relative path against the session workspace", () => {
    expect(resolveArtifactPath("docs/plan.html", { workspace: WORKSPACE })).toBe(
      path.join(WORKSPACE, "docs", "plan.html"),
    )
  })

  test("falls back to cwd when the workspace is unknown or relative", () => {
    expect(resolveArtifactPath("docs/plan.html", { cwd: WORKSPACE })).toBe(
      path.join(WORKSPACE, "docs", "plan.html"),
    )
    expect(resolveArtifactPath("docs/plan.html", { workspace: "relative/ws", cwd: WORKSPACE })).toBe(
      path.join(WORKSPACE, "docs", "plan.html"),
    )
  })

  test("honours absolute and ~-prefixed inputs", () => {
    expect(resolveArtifactPath(path.join(WORKSPACE, "a", "b.html"), { workspace: WORKSPACE })).toBe(
      path.join(WORKSPACE, "a", "b.html"),
    )
    expect(resolveArtifactPath("~/plans/p.md", { workspace: WORKSPACE, homedir: HOME })).toBe(
      path.join(HOME, "plans", "p.md"),
    )
  })
})

describe("artifactPathForServer", () => {
  test("expands ~ but leaves a relative path relative", () => {
    // The server resolves a relative path against ITS baseFolder, which is the
    // workspace it serves. Resolving locally would use the proxy's cwd instead.
    expect(artifactPathForServer("docs/plan.html", HOME)).toBe("docs/plan.html")
    expect(artifactPathForServer("~/plans/p.md", HOME)).toBe(path.join(HOME, "plans", "p.md"))
  })
})

describe("describeRootsForError", () => {
  test("renders the root ids and modes from a server 403 body", () => {
    const hint = describeRootsForError({
      error: {
        code: "OUTSIDE_ROOTS",
        allowedRoots: [{ id: "workspace", mode: "rw" }, { id: "claude", mode: "ro" }],
      },
    })
    expect(hint).toBe("allowed artifact roots: workspace (rw), claude (ro)")
  })

  test("returns undefined when the body carries no roots", () => {
    expect(describeRootsForError(undefined)).toBeUndefined()
    expect(describeRootsForError("nope")).toBeUndefined()
    expect(describeRootsForError({ error: { message: "denied" } })).toBeUndefined()
    expect(describeRootsForError({ error: { allowedRoots: [] } })).toBeUndefined()
    expect(describeRootsForError({ error: { allowedRoots: [null, { mode: "rw" }] } })).toBeUndefined()
  })
})

describe("slugifyArtifactName", () => {
  test("produces a filename-safe stem and never an empty one", () => {
    expect(slugifyArtifactName("My Plan!")).toBe("my-plan")
    expect(slugifyArtifactName("  ---  ")).toBe("artifact")
    expect(slugifyArtifactName("")).toBe("artifact")
    expect(slugifyArtifactName(undefined as unknown as string)).toBe("artifact")
    expect(slugifyArtifactName("a".repeat(200)).length).toBeLessThanOrEqual(48)
  })
})

describe("createdArtifactPath", () => {
  test("mirrors the server layout: <workspace>/.aiordie/artifacts", () => {
    expect(createdArtifactPath(WORKSPACE, "My Plan", ".md")).toBe(
      path.join(WORKSPACE, ".aiordie", "artifacts", "my-plan.md"),
    )
  })
})

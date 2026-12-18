import { describe, expect, test } from "bun:test"

import {
  isPiNewer,
  meetsPiMinVersion,
  PI_MIN_VERSION,
  piVersionAtLeast,
  refreshPiInBackground,
} from "~/lib/pi-version-check"

describe("pi version comparison", () => {
  test("isPiNewer compares semver triples strictly", () => {
    expect(isPiNewer("0.87.1", "0.87.2")).toBe(true)
    expect(isPiNewer("0.87.2", "0.87.1")).toBe(false)
    expect(isPiNewer("0.87.1", "0.87.1")).toBe(false)
    expect(isPiNewer(null, "0.87.1")).toBe(false)
    expect(isPiNewer("0.87.1", null)).toBe(false)
  })

  test("meetsPiMinVersion enforces PI_MIN_VERSION exactly at its boundary", () => {
    // Asserted against the constant rather than a literal: the floor moves with
    // the vendored pin, and a hardcoded version here would silently keep
    // passing after a deliberate raise. The exact floor VALUE is pinned in
    // tests/isolated/pi-version-registry.test.ts.
    expect(meetsPiMinVersion(PI_MIN_VERSION)).toBe(true)
    const [major, minor, patch] = PI_MIN_VERSION.split(".").map((n) => parseInt(n, 10))
    expect(meetsPiMinVersion(`${major}.${minor}.${patch - 1}`)).toBe(false)
    expect(meetsPiMinVersion(`${major}.${Math.max(0, minor - 1)}.999`)).toBe(false)
    expect(meetsPiMinVersion(`${major}.${minor + 1}.0`)).toBe(true)
    expect(meetsPiMinVersion(null)).toBe(false)
  })

  test("piVersionAtLeast truth table (the child-deferral gate)", () => {
    // Regression pin: the gate once shipped inverted (`isPiNewer` args
    // swapped), which is wrong everywhere except exactly at the threshold.
    expect(piVersionAtLeast("1.3.0", "1.10.0")).toBe(false)
    expect(piVersionAtLeast("1.9.9", "1.10.0")).toBe(false)
    expect(piVersionAtLeast("1.10.0", "1.10.0")).toBe(true)
    expect(piVersionAtLeast("1.10.1", "1.10.0")).toBe(true)
    expect(piVersionAtLeast("1.11.0", "1.10.0")).toBe(true)
    expect(piVersionAtLeast("2.0.0", "1.10.0")).toBe(true)
    expect(piVersionAtLeast(null, "1.10.0")).toBe(false)
  })
})

describe("pi background refresh", () => {
  test("autoUpdate:false is a synchronous no-op (no npm, no fs, never throws)", () => {
    expect(refreshPiInBackground({ autoUpdate: false })).toBeUndefined()
  })
})

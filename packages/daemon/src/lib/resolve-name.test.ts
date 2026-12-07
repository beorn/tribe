/**
 * @failure resolve-name.ts documents an eight-layer adoption fallback its body
 *          never implemented; a reader then believes a registering session can
 *          adopt a prior name or role inside resolveName (it cannot — adoption
 *          is decided in compose/with-dispatcher.ts before the call).
 * @level l0
 * @consumer the register path in compose/with-dispatcher.ts (@ag/hab/29762)
 * @testonly none
 */
import { describe, expect, it } from "vitest"

import { type ResolveName, isUnidentifiedSessionName, resolveName } from "./resolve-name.ts"

const none = new Set<string>()

function resolve(p: Record<string, unknown>, claudeSessionName: string | null, taken = none): ResolveName {
  return resolveName({ p, claudeSessionName, takenNames: taken })
}

describe("resolveName", () => {
  it("returns an explicit name verbatim, including a hat-shaped one", () => {
    expect(resolve({ name: "@dev/7" }, null)).toEqual({ kind: "name", name: "@dev/7" })
    expect(resolve({ name: "chief" }, null)).toEqual({ kind: "name", name: "chief" })
    expect(resolve({ name: "codex-bjorn" }, null)).toEqual({ kind: "name", name: "codex-bjorn" })
  })

  it("refuses a fabricated flavor default instead of numbering it (#41597)", () => {
    expect(resolve({ name: "codex-12345-67890" }, null)).toEqual({
      kind: "name-missing",
      presented: "codex-12345-67890",
    })
    expect(resolve({ name: "claude-1-2" }, null)).toEqual({ kind: "name-missing", presented: "claude-1-2" })
  })

  it("refuses a bare flavor name too: it is a launcher default, not a seat (#41597 ruling)", () => {
    expect(resolve({ name: "codex" }, null)).toEqual({ kind: "name-missing", presented: "codex" })
    expect(resolve({ name: "claude" }, null)).toEqual({ kind: "name-missing", presented: "claude" })
    expect(resolve({ name: "codex1" }, null)).toEqual({ kind: "name", name: "codex1" })
  })

  it("takes claudeSessionName when p.name is absent", () => {
    expect(resolve({}, "@agent/79")).toEqual({ kind: "name", name: "@agent/79" })
  })

  it("falls back to a non-hat-shaped unknown-<rand> placeholder, never agent<N>", () => {
    const choice = resolve({}, null)
    expect(choice.kind).toBe("name")
    const name = choice.kind === "name" ? choice.name : ""
    expect(isUnidentifiedSessionName(name)).toBe(true)
    expect(name).toMatch(/^unknown-[a-z0-9]{5}$/u)
  })
})

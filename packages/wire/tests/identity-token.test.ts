/**
 * @failure A diagnostic consumer cannot read gen from the same token as sid, or exposing gen changes existing sid-only callers.
 * @level l1
 * @consumer plugins/claude/supervisor-exit-record.ts#resolveAdapterExitRecord
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { readUnverifiedTokenClaims } from "../src/lib/identity-token.ts"

const PRIVATE = "fixture-private-generation-value"
const subject = { sid: "fixture-session", act: { sub: "fixture-seat", kind: "service" } }
const legacyClaims = { sid: "fixture-session", actor: "fixture-seat", kind: "service" }

function tokenFor(gen: unknown): string {
  const payload = Buffer.from(JSON.stringify({ ...subject, gen })).toString("base64url")
  return `e30.${payload}.c2ln`
}

describe("unverified token generation opt-in (29701)", () => {
  test.each([0, 7, Number.MAX_SAFE_INTEGER])("reads generation %s only when requested", (gen) => {
    const token = tokenFor(gen)
    expect(readUnverifiedTokenClaims(token)).toEqual(legacyClaims)
    expect(readUnverifiedTokenClaims(token, { generation: true })).toEqual({ ...legacyClaims, gen })
  })

  test.each([undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, PRIVATE, { value: PRIVATE }])(
    "a malformed generation %j stays irrelevant to old callers and is loud for the opt-in",
    (gen) => {
      const token = tokenFor(gen)
      expect(readUnverifiedTokenClaims(token)).toEqual(legacyClaims)
      let failure: unknown
      try {
        readUnverifiedTokenClaims(token, { generation: true })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toMatch(/gen.*non-negative safe integer/u)
      expect((failure as Error).message).not.toContain(PRIVATE)
      expect((failure as Error).message).not.toContain(token)
    },
  )

  test("an opt-in malformed payload failure does not quote token or claim bytes", () => {
    const token = `e30.${Buffer.from(PRIVATE).toString("base64url")}.c2ln`
    expect(() => readUnverifiedTokenClaims(token)).toThrow("HAB_ID_TOKEN is malformed")
    let failure: unknown
    try {
      readUnverifiedTokenClaims(token, { generation: true })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(
      "HAB_ID_TOKEN is malformed: it has no readable JSON claims payload; relaunch the seat through hab",
    )
    expect((failure as Error).message).not.toContain(PRIVATE)
    expect((failure as Error).message).not.toContain(token)
  })

  test("a null decoded payload keeps the old failure and gives the opt-in a named malformed-claims failure", () => {
    const token = `e30.${Buffer.from("null").toString("base64url")}.c2ln`
    expect(() => readUnverifiedTokenClaims(token)).toThrow(TypeError)
    expect(() => readUnverifiedTokenClaims(token, { generation: true })).toThrow("HAB_ID_TOKEN is malformed")
  })

  test("#45113: preserves sub and nested RFC 8693 act.act chain and fails loudly on malformed nested act", () => {
    const nested = {
      sid: "fixture-session",
      sub: "hh",
      gen: 4,
      act: { sub: "hightea-host", kind: "service", act: { sub: "@dev/23" } },
    }
    const token = `e30.${Buffer.from(JSON.stringify(nested)).toString("base64url")}.c2ln`
    expect(readUnverifiedTokenClaims(token)).toEqual({
      sid: "fixture-session",
      actor: "hightea-host",
      sub: "hh",
      act: { sub: "hightea-host", kind: "service", act: { sub: "@dev/23" } },
      kind: "service",
    })
    expect(readUnverifiedTokenClaims(token, { generation: true })).toEqual({
      sid: "fixture-session",
      actor: "hightea-host",
      sub: "hh",
      act: { sub: "hightea-host", kind: "service", act: { sub: "@dev/23" } },
      kind: "service",
      gen: 4,
    })
    const malformed = `e30.${Buffer.from(JSON.stringify({ sid: "s", act: { sub: "outer", act: { sub: "" } } })).toString("base64url")}.c2ln`
    expect(() => readUnverifiedTokenClaims(malformed)).toThrow("nested act must be an object with non-empty sub")
  })
})

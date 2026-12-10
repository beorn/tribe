/**
 * @failure #43728: accountly gated `available()` on the retired accountly CLI's
 *   `~/.config/ag/accounts.json`, which nothing writes any more, so the quota
 *   monitor was off on every Wire start and nothing said so.
 * @level l0 — pure predicate.
 * @consumer accountlyPlugin (Wire daemon plugin loader).
 * @testonly none
 */

import { describe, expect, it } from "vitest"
import { accountlyPlugin } from "./accountly-plugin.ts"

describe("accountly availability (#43728)", () => {
  it("is loadable without the retired accountly CLI config file", () => {
    expect(accountlyPlugin.name).toBe("accountly")
    expect(accountlyPlugin.available()).toBe(true)
  })
})

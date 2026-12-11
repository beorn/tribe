/**
 * @failure #43728 follow-up (@cto post-merge review 2026-12-11): the plugin read a retired `quotas` shape, so
 *   every cycle skipped at debug while `tribe status` showed the plugin "active" and nothing observed.
 * @level l0 — pure mapping from `ag status --json` (ag.provider/v3) onto what the plugin watches.
 * @consumer accountlyPlugin poll (Wire daemon plugin loader).
 * @testonly none
 */

import { describe, expect, it } from "vitest"
import {
  accountlyStatusFromAgStatus,
  AccountlySchemaError,
  findUnavailable,
  getActiveMaxUtilization,
  getThresholds,
  shouldSwitch,
} from "./accountly-plugin.ts"

function document(accounts: unknown[]): unknown {
  return { schema: "ag.provider/v3", readAt: 1, accounts, identities: [] }
}

function claudeAccount(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity: { backend: "claude-oauth", account: "a@example.com", harness: "claude" },
    auth: { status: "present", login: { required: false, reason: "credential-present" } },
    dispatch: { status: "current" },
    quota: { status: "read", rows: [] },
    pools: [
      {
        id: "claude-oauth:a@example.com:shared",
        windows: [
          { window: "five_hour", usedPct: 12, resetsAt: "2026-12-11T20:00:00.000Z" },
          { window: "seven_day", usedPct: 40, resetsAt: null },
        ],
        usedPct: 40,
        bindingWindow: "seven_day",
      },
    ],
    ...overrides,
  }
}

describe("accountly reads the ag.provider/v3 document (#43728 follow-up)", () => {
  it("maps accounts, windows and the active account the provider publishes", () => {
    const status = accountlyStatusFromAgStatus(
      document([
        claudeAccount(),
        claudeAccount({
          identity: { backend: "claude-oauth", account: "b@example.com" },
          dispatch: { status: "other" },
        }),
        { identity: { backend: "codex-oauth", account: "c@example.com" }, dispatch: { status: "current" } },
      ]),
    )
    expect(status.active).toBe("a@example.com")
    expect(status.quotas).toHaveLength(2)
    expect(status.quotas[0]).toMatchObject({
      accountName: "a@example.com",
      provider: "claude-oauth",
      available: true,
      windows: [
        { name: "5-hour", utilization: 12, resetsAt: "2026-12-11T20:00:00.000Z" },
        { name: "7-day", utilization: 40 },
      ],
    })
    expect(getActiveMaxUtilization(status)).toBe(40)
  })

  it("names a login the account needs instead of calling it available", () => {
    const status = accountlyStatusFromAgStatus(
      document([claudeAccount({ auth: { status: "present", login: { required: true, reason: "token expired" } } })]),
    )
    expect(status.quotas[0]).toMatchObject({ available: false, error: "login required: token expired" })
  })

  it("keeps an expired access token that a refresh token renews available, not an outage (#44415)", () => {
    const status = accountlyStatusFromAgStatus(
      document([claudeAccount({ auth: { status: "expired", login: { required: false, reason: "renewable" } } })]),
    )
    expect(status.quotas[0]).toMatchObject({ available: true })
    expect(status.quotas[0]?.error).toBeUndefined()
    expect(findUnavailable(status)).toEqual([])
  })

  it("falls back to measured percent rows when the document carries no pools", () => {
    const status = accountlyStatusFromAgStatus(
      document([
        claudeAccount({
          pools: [],
          quota: {
            status: "read",
            rows: [
              { window: "five_hour", unit: "percent", used: 97, state: "measured" },
              { window: "seven_day", unit: "percent", used: 10, state: "not-offered" },
            ],
          },
        }),
      ]),
    )
    expect(status.quotas[0]?.windows).toEqual([{ name: "5-hour", utilization: 97 }])
    expect(shouldSwitch(status, getThresholds())).toMatchObject({ switch: true })
  })

  it("refuses the retired quotas shape by name, never as an empty cycle", () => {
    expect(() => accountlyStatusFromAgStatus({ active: "a@example.com", quotas: [] })).toThrow(AccountlySchemaError)
    expect(() => accountlyStatusFromAgStatus({ active: "a@example.com", quotas: [] })).toThrow(/ag\.provider\/v3/u)
    expect(() => accountlyStatusFromAgStatus({ schema: "ag.provider/v2", accounts: [] })).toThrow(/ag\.provider\/v2/u)
  })
})

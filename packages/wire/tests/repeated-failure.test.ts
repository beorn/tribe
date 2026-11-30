/**
 * @failure #39582 (@cto a64c2ce9, 05b57ac5): a failure that never cures is retried silently for ever or paged on every
 *          attempt; its incident never clears after the cure, also after the reporter's process restarts; or a raise
 *          that could not be delivered is dropped.
 * @level   l1 — the shared in-process counter against a recorded incident rail that keeps what is open
 * @consumer @i/10-yrd/39582-a-staged-stage-that-keeps
 * @testonly none: drives only the exported createRepeatedFailureReporter
 */
import { describe, expect, test } from "vitest"
import type { EmitterIncidentRow, EmitterIncidentSnapshot } from "../src/lib/incident.ts"
import { incidentKey } from "../src/lib/incident.ts"
import type { TribeIncidentSend, TribeIncidentSendResult } from "../src/lib/incident-send.ts"
import { createRepeatedFailureReporter, REPEATED_FAILURE_BASE_BACKOFF_MS } from "../src/lib/repeated-failure.ts"

const identity = { emitter: "yrd", subject: "/q/worktrees/run/.trash/0b8c", condition: "staged-recovery-stuck" }
const failure = { ...identity, owner: "@dev/fixer", detail: "EACCES: permission denied (injected)" }

type Answer = "ok" | "refused" | "throws"

/** One incident rail shared by every reporter built on it: sends open and clear rows, reads return what is open. */
function rail(sendAnswers: Answer[] = [], readAnswers: Array<"ok" | "throws"> = []) {
  const sends: TribeIncidentSend[] = []
  const lines: string[] = []
  const open = new Map<string, EmitterIncidentRow>()
  const reporter = () =>
    createRepeatedFailureReporter({
      log: (line) => lines.push(line),
      async read(emitter): Promise<EmitterIncidentSnapshot> {
        if ((readAnswers.shift() ?? "ok") === "throws") throw new Error("daemon unreachable (injected)")
        const pending = [...open.values()].filter((row) => row.identity.emitter === emitter)
        return { scope: "emitter", emitter, count: pending.length, pending }
      },
      async send(edge): Promise<TribeIncidentSendResult> {
        sends.push(edge)
        const answer = sendAnswers.shift() ?? "ok"
        if (answer === "throws") throw new Error("socket closed (injected)")
        const key = incidentKey(edge.identity)
        if (answer === "ok") {
          if (edge.cleared) open.delete(key)
          else {
            open.set(key, {
              request_id: `r-${String(sends.length)}`,
              identity: edge.identity,
              recipient: edge.to,
              sender: "yrd",
              opened_at: "2026-11-29T17:00:00.000-08:00",
              message_id: `m-${String(sends.length)}`,
              summary: edge.summary,
              incident_data: null,
            })
          }
        }
        return {
          key,
          outcome:
            answer === "ok" ? { kind: "ok", value: {} } : { kind: "refused", refusal: "mailbox deaf (injected)" },
        }
      },
    })
  return { reporter, sends, lines, open }
}

describe("reportRepeatedFailure (@cto a64c2ce9)", () => {
  test("logs below the threshold, raises one incident at it, raises nothing new after it, and clears on recovery", async () => {
    const { reporter: make, sends, lines } = rail()
    const reporter = make()
    expect(await reporter.reportRepeatedFailure(failure)).toEqual({ count: 1, raised: false, backoffMs: 0 })
    expect(await reporter.reportRepeatedFailure(failure)).toEqual({ count: 2, raised: false, backoffMs: 0 })
    expect(sends, "below the threshold nothing is sent").toEqual([])
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain("failure 2 of 3 before it is raised: EACCES")

    expect(await reporter.reportRepeatedFailure(failure)).toEqual({
      count: 3,
      raised: true,
      backoffMs: REPEATED_FAILURE_BASE_BACKOFF_MS,
    })
    expect(sends).toEqual([expect.objectContaining({ to: "@dev/fixer", identity, cleared: false })])
    expect(sends[0]?.body).toContain("The last failure: EACCES")

    const fourth = await reporter.reportRepeatedFailure(failure)
    expect(fourth).toEqual({ count: 4, raised: true, backoffMs: 2 * REPEATED_FAILURE_BASE_BACKOFF_MS })
    expect(sends, "a fourth failure raises nothing new").toHaveLength(1)
    expect(await reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([identity.subject])

    expect(await reporter.reportRecovered(identity)).toBe(true)
    expect(sends[1]).toEqual(expect.objectContaining({ to: "@dev/fixer", identity, cleared: true }))
    expect(await reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([])
    // Reset: the next episode counts from one again.
    expect(await reporter.reportRepeatedFailure(failure)).toEqual({ count: 1, raised: false, backoffMs: 0 })
  })

  test("a raise or clear that was not delivered is said and owed again, never dropped", async () => {
    const { reporter: make, sends, lines } = rail(["refused", "ok", "throws", "ok"])
    const reporter = make()
    await reporter.reportRepeatedFailure(failure)
    await reporter.reportRepeatedFailure(failure)
    expect((await reporter.reportRepeatedFailure(failure)).raised).toBe(false)
    expect(lines.at(-1)).toContain("it is owed again on the next failure")
    expect((await reporter.reportRepeatedFailure(failure)).raised).toBe(true)
    expect(sends.map((edge) => edge.cleared)).toEqual([false, false])

    expect(await reporter.reportRecovered(identity)).toBe(false)
    expect(lines.at(-1)).toContain("socket closed (injected); it is owed again on the next recovery")
    expect(await reporter.reportRecovered(identity)).toBe(true)
    expect(sends.map((edge) => edge.cleared)).toEqual([false, false, true, true])
  })

  test("a condition cured before it was raised is forgotten and nothing is sent", async () => {
    const { reporter: make, sends } = rail()
    const reporter = make()
    await reporter.reportRepeatedFailure(failure)
    expect(await reporter.reportRecovered(identity)).toBe(true)
    expect(await reporter.reportRecovered(identity), "an unknown condition owes nothing").toBe(true)
    expect(sends).toEqual([])
    expect(await reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([])
  })

  /** @failure (@cto 05b57ac5) A restart after the raise forgets it, so the cure never clears and the alarm lies. */
  test("after a restart the incident the rail still holds is cleared on recovery, and listed for the gone-subject sweep", async () => {
    const { reporter: make, sends, open } = rail()
    const before = make()
    for (let pass = 0; pass < 3; pass += 1) await before.reportRepeatedFailure(failure)
    expect(open.size).toBe(1)

    const restarted = make()
    expect(await restarted.heldSubjects("yrd", "staged-recovery-stuck"), "seeded from the rail").toEqual([
      identity.subject,
    ])
    // The seeded incident counts at the threshold: the next failure raises nothing new.
    expect(await restarted.reportRepeatedFailure(failure)).toMatchObject({ count: 4, raised: true })
    expect(sends).toHaveLength(1)
    expect(await restarted.reportRecovered(identity)).toBe(true)
    expect(sends.at(-1)).toEqual(expect.objectContaining({ to: "@dev/fixer", identity, cleared: true }))
    expect(open.size).toBe(0)

    // A restart whose first call is the recovery itself still clears.
    for (let pass = 0; pass < 3; pass += 1) await restarted.reportRepeatedFailure(failure)
    expect(await make().reportRecovered(identity)).toBe(true)
    expect(open.size).toBe(0)
  })

  test("an unreadable snapshot is said, never read as nothing open, and read again on the next call", async () => {
    const { reporter: make, lines, open } = rail([], ["ok", "throws"])
    const before = make()
    for (let pass = 0; pass < 3; pass += 1) await before.reportRepeatedFailure(failure)
    expect(open.size).toBe(1)

    const restarted = make()
    expect(await restarted.reportRecovered(identity), "unknown is not nothing owed").toBe(false)
    expect(lines.at(-1)).toContain("could not read the open incidents for yrd")
    expect(lines.at(-1)).toContain("reading again on the next call")
    expect(await restarted.reportRecovered(identity)).toBe(true)
    expect(open.size).toBe(0)
  })
})

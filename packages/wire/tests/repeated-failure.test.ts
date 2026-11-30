/**
 * @failure #39582 (@cto a64c2ce9): a failure that never cures is retried silently for ever or paged on every attempt;
 *          its incident never clears after the cure; or a raise that could not be delivered is dropped.
 * @level   l1 — the shared in-process counter with a recorded incident transport
 * @consumer @i/10-yrd/39582-a-staged-stage-that-keeps
 * @testonly none: drives only the exported createRepeatedFailureReporter
 */
import { describe, expect, test } from "vitest"
import type { TribeIncidentSend, TribeIncidentSendResult } from "../src/lib/incident-send.ts"
import { createRepeatedFailureReporter, REPEATED_FAILURE_BASE_BACKOFF_MS } from "../src/lib/repeated-failure.ts"

const identity = { emitter: "yrd", subject: "/q/worktrees/run/.trash/0b8c", condition: "staged-recovery-stuck" }
const failure = { ...identity, owner: "@dev/fixer", detail: "EACCES: permission denied (injected)" }

function world(answers: Array<"ok" | "refused" | "throws"> = []) {
  const sends: TribeIncidentSend[] = []
  const lines: string[] = []
  const reporter = createRepeatedFailureReporter({
    log: (line) => lines.push(line),
    async send(edge): Promise<TribeIncidentSendResult> {
      sends.push(edge)
      const answer = answers.shift() ?? "ok"
      if (answer === "throws") throw new Error("socket closed (injected)")
      return {
        key: "yrd:/q/worktrees/run/.trash/0b8c:staged-recovery-stuck",
        outcome: answer === "ok" ? { kind: "ok", value: {} } : { kind: "refused", refusal: "mailbox deaf (injected)" },
      }
    },
  })
  return { reporter, sends, lines }
}

describe("reportRepeatedFailure (@cto a64c2ce9)", () => {
  test("logs below the threshold, raises one incident at it, raises nothing new after it, and clears on recovery", async () => {
    const { reporter, sends, lines } = world()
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
    expect(reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([identity.subject])

    expect(await reporter.reportRecovered(identity)).toBe(true)
    expect(sends[1]).toEqual(expect.objectContaining({ to: "@dev/fixer", identity, cleared: true }))
    expect(reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([])
    // Reset: the next episode counts from one again.
    expect(await reporter.reportRepeatedFailure(failure)).toEqual({ count: 1, raised: false, backoffMs: 0 })
  })

  test("a raise or clear that was not delivered is said and owed again, never dropped", async () => {
    const { reporter, sends, lines } = world(["refused", "ok", "throws", "ok"])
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
    const { reporter, sends } = world()
    await reporter.reportRepeatedFailure(failure)
    expect(await reporter.reportRecovered(identity)).toBe(true)
    expect(await reporter.reportRecovered(identity), "an unknown condition owes nothing").toBe(true)
    expect(sends).toEqual([])
    expect(reporter.heldSubjects("yrd", "staged-recovery-stuck")).toEqual([])
  })
})

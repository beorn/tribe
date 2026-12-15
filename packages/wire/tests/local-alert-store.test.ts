/**
 * @failure  Two separate local alert store implementations drifted on schema, CAS, and noop-clear behavior (#31086, @cto 480f5cd8).
 * @level    l1 — isolated temp-dir unit tests over the single local-alert-store module
 * @consumer @i/16-work-lifecycle/31086-alert-and-pause-task-model
 * @testonly none
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { mcpJsonContent } from "../src/barrels/records.ts"
import {
  applyLocalAlertWrite,
  createLocalAlertWire,
  createLocalIncidentTransport,
  readLocalAlertStore,
  truncateAlertDetail,
} from "../src/lib/local-alert-store.ts"

describe("local-alert-store (#31086)", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "local-alert-store-"))
  })

  afterEach(() => {
    safeRemoveSync(dir, { within: tmpdir() })
  })

  test("preserves content and incident_data, computes Wire transitions + wakesOwner, enforces ifCurrent, and isolates emitters", () => {
    const storePath = join(dir, "local-alerts.json")
    expect(readLocalAlertStore(storePath, "longproc-reading")).toEqual({
      scope: "emitter",
      emitter: "longproc-reading",
      count: 0,
      pending: [],
    })

    const identity = { emitter: "longproc-reading", subject: "host/hab1", condition: "oom-kill" }
    const opened = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: true,
      summary: "OOM kill on hab1",
      content: "Kernel oom_kill 1->2",
      incidentData: { version: 1, class: "oom-kill", revision: "rev-a" },
      ifCurrent: [],
      nowMs: 1_800_000_000_000,
    })
    expect(opened).toMatchObject({ kind: "applied", transition: "opened", wakesOwner: true })
    if (opened.kind !== "applied") throw new Error("expected applied")

    // Another emitter in the same file is preserved independently
    const other = applyLocalAlertWrite(storePath, {
      identity: { emitter: "quota-wall", subject: "claude-oauth hh 5h", condition: "wall" },
      to: "@chief",
      active: true,
      summary: "quota wall",
      nowMs: 1_800_000_000_100,
    })
    expect(other).toMatchObject({ kind: "applied", transition: "opened", wakesOwner: true })

    const snap = readLocalAlertStore(storePath, "longproc-reading")
    expect(snap.count).toBe(1)
    expect(snap.pending[0]).toMatchObject({
      request_id: "longproc-reading:host/hab1:oom-kill",
      recipient: "@chief",
      summary: "OOM kill on hab1",
      content: "Kernel oom_kill 1->2",
      incident_data: { version: 1, class: "oom-kill", revision: "rev-a" },
    })

    // Stale ifCurrent returns conflict without mutating
    const conflict = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: true,
      summary: "stale update",
      ifCurrent: [],
    })
    expect(conflict).toEqual({
      kind: "conflict",
      key: "longproc-reading:host/hab1:oom-kill",
      conflict: {
        request_id: "longproc-reading:host/hab1:oom-kill",
        expected: [],
        current: [{ recipient: "@chief", message_id: opened.messageId }],
      },
    })

    // Same summary returns repeated + wakesOwner: false
    const repeated = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: true,
      summary: "OOM kill on hab1",
      content: "Kernel oom_kill 1->2 (repeat)",
      ifCurrent: [{ recipient: "@chief", message_id: opened.messageId }],
    })
    expect(repeated).toMatchObject({ kind: "applied", transition: "repeated", wakesOwner: false })
    if (repeated.kind !== "applied") throw new Error("expected applied")

    // Changed summary returns changed + wakesOwner: true
    const changed = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: true,
      summary: "OOM kill on hab1 (3 kills)",
      content: "Kernel oom_kill 1->3",
      ifCurrent: [{ recipient: "@chief", message_id: repeated.messageId }],
    })
    expect(changed).toMatchObject({ kind: "applied", transition: "changed", wakesOwner: true })
    if (changed.kind !== "applied") throw new Error("expected applied")

    // Clear removes the row and returns cleared + wakesOwner: false
    const cleared = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: false,
      summary: "OOM kill cleared",
      ifCurrent: [{ recipient: "@chief", message_id: changed.messageId }],
    })
    expect(cleared).toMatchObject({ kind: "applied", transition: "cleared", wakesOwner: false })
    expect(readLocalAlertStore(storePath, "longproc-reading").count).toBe(0)
    expect(readLocalAlertStore(storePath, "quota-wall").count).toBe(1)

    // Clear of an absent key returns noop + wakesOwner: false
    const noop = applyLocalAlertWrite(storePath, {
      identity,
      to: "@chief",
      active: false,
      summary: "OOM kill cleared",
    })
    expect(noop).toMatchObject({ kind: "applied", transition: "noop", wakesOwner: false })
  })

  test("throws loudly on corrupt JSON or bad schema, and createLocalAlertWire surfaces error outcomes", async () => {
    const storePath = join(dir, "local-alerts.json")
    writeFileSync(storePath, "{corrupt")
    expect(() => readLocalAlertStore(storePath, "quota-wall")).toThrow(/does not parse/)

    const wire = createLocalAlertWire(storePath)
    const pending = await wire.pendingFor("@chief")
    expect(pending.kind).toBe("error")

    writeFileSync(storePath, JSON.stringify({ version: 2, open: [] }))
    expect(() => readLocalAlertStore(storePath, "quota-wall")).toThrow(/invalid local alert store schema/)

    // Valid wire roundtrip
    const cleanPath = join(dir, "clean-alerts.json")
    const cleanWire = createLocalAlertWire(cleanPath, () => 1_800_000_000_000)
    const sent = await cleanWire.send({
      to: "@chief",
      summary: "wall",
      message: "detail",
      incident: { emitter: "quota-wall", subject: "claude-oauth hh 5h", condition: "wall", active: true },
    })
    expect(sent.kind).toBe("ok")
    expect(mcpJsonContent(sent.kind === "ok" ? sent.value : null)).toMatchObject({
      sent: true,
      incident: { transition: "opened", wakesOwner: true },
    })
    expect(truncateAlertDetail("x".repeat(600))).toHaveLength(500)
  })

  test("createLocalIncidentTransport returns Wire-shaped replies, enforces ifCurrent, and emits edge-only JSONL (#31086, @cto cc83c11c)", async () => {
    const storePath = join(dir, "transport-alerts.json")
    const lines: Array<Record<string, unknown>> = []
    const transport = createLocalIncidentTransport(storePath, (line) => {
      lines.push(JSON.parse(line) as Record<string, unknown>)
    })
    const identity = { emitter: "longproc-reading", subject: "host/hab1", condition: "oom-kill" }
    const opened = await transport.sendIncident({
      to: "@chief",
      identity,
      cleared: false,
      summary: "OOM kill on hab1",
      body: "Kernel oom_kill 1->2",
      incidentData: { version: 1, class: "oom-kill", revision: "rev-a" },
      ifCurrent: [],
    })
    expect(opened.conflict).toBeUndefined()
    const openedPayload = mcpJsonContent(opened.outcome.kind === "ok" ? opened.outcome.value : null) as {
      id: string
      incident: { transition: string; wakesOwner: boolean }
    }
    expect(openedPayload.incident).toEqual({
      request_id: "longproc-reading:host/hab1:oom-kill",
      transition: "opened",
      wakesOwner: true,
    })
    expect(lines).toEqual([
      expect.objectContaining({
        emitter: "longproc-reading",
        subject: "host/hab1",
        condition: "oom-kill",
        state: "firing",
        detail: "Kernel oom_kill 1->2",
      }),
    ])
    // Repeat suppresses JSONL; stale ifCurrent surfaces conflict without emitting
    const repeated = await transport.sendIncident({
      to: "@chief",
      identity,
      cleared: false,
      summary: "OOM kill on hab1",
      body: "Kernel oom_kill 1->2",
      ifCurrent: [{ recipient: "@chief", message_id: openedPayload.id }],
    })
    expect(repeated.conflict).toBeUndefined()
    expect(lines).toHaveLength(1)
    const conflict = await transport.sendIncident({
      to: "@chief",
      identity,
      cleared: false,
      summary: "stale",
      body: "stale",
      ifCurrent: [],
    })
    expect(conflict.conflict).toBeDefined()
    expect(lines).toHaveLength(1)
    // Clear emits resolved once; repeat clear is noop and emits nothing
    await transport.sendIncident({
      to: "@chief",
      identity,
      cleared: true,
      summary: "OOM kill cleared",
      body: "No new kills",
    })
    expect(lines).toHaveLength(2)
    expect(lines[1]).toEqual(expect.objectContaining({ state: "resolved" }))
    const noop = await transport.sendIncident({
      to: "@chief",
      identity,
      cleared: true,
      summary: "OOM kill cleared",
      body: "Still clear",
    })
    expect(mcpJsonContent(noop.outcome.kind === "ok" ? noop.outcome.value : null)).toMatchObject({
      incident: { transition: "noop", wakesOwner: false },
    })
    expect(lines).toHaveLength(2)
  })
})

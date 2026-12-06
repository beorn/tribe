/**
 * #41281 - a hosted seat's webhook wake: one signed POST per drain, failures
 * recorded and retried on the shared bounded backoff, one webhook-id per wake
 * inside the receiver's 5-minute dedupe window.
 *
 * @failure  A failed webhook wake is dropped (no ledger record, no retry), a retry
 *           changes its webhook-id inside the dedupe window (the receiver wakes the
 *           seat twice), or an id older than the window is reused (the receiver
 *           drops a real wake as a duplicate).
 * @level    l2
 * @consumer stdio adapter hosted webhook wake / ahpd signed webhook endpoint
 * @testonly HostedWebhookWake.idle/owed: let a test await the in-flight POST and read the rows still owed
 */
import { createHmac } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createHostedWebhookWake,
  HOSTED_WEBHOOK_ID_WINDOW_MS,
  readHostedWebhookConfig,
  type HostedWebhookConfig,
} from "../src/lib/hosted-webhook-wake.ts"
import {
  openDeliveryLedgerWindow,
  recordDeliveryWakeFailure,
  type DeliveryLedgerState,
} from "../src/lib/delivery-ledger.ts"
import { boundedRetryDelayMs } from "../src/lib/retry-backoff.ts"

const SECRET = `whsec_${Buffer.from("test-signing-key-41281").toString("base64")}`
const ROW = (n: number) => `${String(n).repeat(8)}-2222-4333-8444-555555555555`

type Received = { id: string; timestamp: string; body: string; signatureValid: boolean }

/** A fake Standard Webhooks endpoint that verifies the signature ITSELF, with a scripted status per request. */
async function fakeEndpoint(
  statuses: number[],
  port = 0,
): Promise<{ server: Server; url: string; received: Received[] }> {
  const received: Received[] = []
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64")
  const server = createServer((req: IncomingMessage, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      const id = String(req.headers["webhook-id"])
      const timestamp = String(req.headers["webhook-timestamp"])
      const expected = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`
      received.push({ id, timestamp, body, signatureValid: req.headers["webhook-signature"] === expected })
      const status = statuses.shift() ?? 202
      res.writeHead(status, { "content-type": "text/plain" })
      res.end(status >= 300 ? `upstream says ${status}` : "")
    })
  })
  await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen))
  const bound = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${bound}/plugins/webhook/probe`, received }
}

function configFor(url: string): HostedWebhookConfig {
  const dir = mkdtempSync(join(tmpdir(), "tribe-webhook-"))
  writeFileSync(join(dir, "secret"), `${SECRET}\n`)
  return readHostedWebhookConfig({
    TRIBE_HOSTED_WEBHOOK_URL: url,
    TRIBE_HOSTED_WEBHOOK_SECRET_FILE: join(dir, "secret"),
  })!
}

function ledger(): { state: () => DeliveryLedgerState; record: (rowId: string, cause: string, atMs: number) => void } {
  let state = openDeliveryLedgerWindow({
    existing: null,
    coverage: { restarts: 0, gap: false, gapReason: "none" },
    pane: "@dev/hosted",
    now: Date.now(),
  })
  return {
    state: () => state,
    record: (rowId, cause, atMs) => {
      state = recordDeliveryWakeFailure(state, { rowId, cause, atMs })
    },
  }
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((r) => server.close(() => r()))
})

describe("hosted webhook wake (#41281)", () => {
  it("REQ 1-2: five qualifying rows in one wake send exactly one signed POST whose body is only {thread,text}", async () => {
    const endpoint = await fakeEndpoint([202])
    servers.push(endpoint.server)
    const book = ledger()
    const wake = createHostedWebhookWake({
      config: configFor(endpoint.url),
      thread: () => "@dev/hosted",
      recordFailure: book.record,
      cureFailures: () => {},
    })
    wake.wake([1, 2, 3, 4, 5].map(ROW))
    await wake.idle()
    expect(endpoint.received).toHaveLength(1)
    expect(endpoint.received[0]!.body).toBe(
      JSON.stringify({ thread: "@dev/hosted", text: "read your tribe inbox now" }),
    )
    expect(endpoint.received[0]!.signatureValid).toBe(true)
    expect(endpoint.received[0]!.id).toMatch(/^msg_[0-9a-f-]{36}$/u)
    expect(wake.owed()).toEqual([])
    expect(book.state().wakeFailures ?? []).toEqual([])
  })

  it.each([503, 504])(
    "REQ 4-6: a %i is recorded with its cause, retried after the shared backoff under the SAME webhook-id, then cured",
    async (status) => {
      const endpoint = await fakeEndpoint([status, 202])
      servers.push(endpoint.server)
      const book = ledger()
      const cured: string[][] = []
      const warned: string[] = []
      const wake = createHostedWebhookWake({
        config: configFor(endpoint.url),
        thread: () => "@dev/hosted",
        recordFailure: book.record,
        cureFailures: (rows) => cured.push([...rows]),
        warn: (line) => warned.push(line),
      })
      const startedAt = Date.now()
      wake.wake([ROW(1), ROW(2)])
      await waitFor(() => endpoint.received.length >= 2, "retry after failure")
      await wake.idle()
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(boundedRetryDelayMs(1) - 50)
      expect(endpoint.received[1]!.id).toBe(endpoint.received[0]!.id)
      expect(endpoint.received.every((row) => row.signatureValid)).toBe(true)
      const failures = book.state().wakeFailures ?? []
      expect(failures.map((f) => f.rowId).sort()).toEqual([ROW(1), ROW(2)])
      expect(failures[0]!.cause).toBe(`webhook POST ${status}: upstream says ${status}`)
      expect(warned).toHaveLength(1)
      expect(warned[0]).not.toContain("whsec_")
      expect(cured).toEqual([[ROW(1), ROW(2)]])
      expect(wake.owed()).toEqual([])
    },
  )

  it("REQ 4-5: an endpoint that is down (connection refused) is recorded, then woken once it comes up", async () => {
    const probe = await fakeEndpoint([])
    const url = probe.url
    const port = (probe.server.address() as AddressInfo).port
    await new Promise<void>((r) => probe.server.close(() => r()))
    const book = ledger()
    const wake = createHostedWebhookWake({
      config: configFor(url),
      thread: () => "@dev/hosted",
      recordFailure: book.record,
      cureFailures: () => {},
    })
    wake.wake([ROW(3)])
    await waitFor(() => (book.state().wakeFailures ?? []).length > 0, "refused POST recorded")
    expect(book.state().wakeFailures?.[0]).toMatchObject({ rowId: ROW(3), cause: "webhook POST failed: ECONNREFUSED" })
    expect(wake.owed()).toEqual([ROW(3)])
    const endpoint = await fakeEndpoint([202], port)
    servers.push(endpoint.server)
    await waitFor(() => endpoint.received.length === 1 && wake.owed().length === 0, "retry reaching the endpoint")
    expect(endpoint.received[0]!.signatureValid).toBe(true)
  })

  it("REQ 5: a later wake carries the owed rows in its one POST instead of a second one", async () => {
    const endpoint = await fakeEndpoint([503, 202])
    servers.push(endpoint.server)
    const timers: Array<() => void> = []
    const wake = createHostedWebhookWake({
      config: configFor(endpoint.url),
      thread: () => "@dev/hosted",
      recordFailure: () => {},
      cureFailures: () => {},
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => {},
    })
    wake.wake([ROW(1)])
    await wake.idle()
    expect(wake.owed()).toEqual([ROW(1)])
    wake.wake([ROW(2)])
    await wake.idle()
    expect(endpoint.received).toHaveLength(2)
    expect(endpoint.received[1]!.id).toBe(endpoint.received[0]!.id)
    expect(wake.owed()).toEqual([])
  })

  it("REQ 6: a retry five minutes after the id was first sent gets a NEW id and a new failure record", async () => {
    const endpoint = await fakeEndpoint([503, 503, 503])
    servers.push(endpoint.server)
    let clock = Date.parse("2026-12-06T10:00:00.000Z")
    const timers: Array<() => void> = []
    const book = ledger()
    const wake = createHostedWebhookWake({
      config: configFor(endpoint.url),
      thread: () => "@dev/hosted",
      recordFailure: book.record,
      cureFailures: () => {},
      now: () => clock,
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => {},
    })
    wake.wake([ROW(4)])
    await wake.idle()
    clock += HOSTED_WEBHOOK_ID_WINDOW_MS - 1
    timers.shift()!()
    await wake.idle()
    clock += 1
    timers.shift()!()
    await wake.idle()
    const [first, second, third] = endpoint.received
    expect(second!.id).toBe(first!.id)
    expect(third!.id).not.toBe(first!.id)
    expect(Number(third!.timestamp)).toBe(Math.floor(clock / 1000))
    expect(third!.signatureValid).toBe(true)
    const failures = book.state().wakeFailures ?? []
    expect(failures).toHaveLength(2)
    expect(failures.map((f) => f.atMs)).toEqual([clock, clock - HOSTED_WEBHOOK_ID_WINDOW_MS])
  })

  it.each([
    [{ TRIBE_HOSTED_WEBHOOK_URL: "http://127.0.0.1:1/x" }, /TRIBE_HOSTED_WEBHOOK_SECRET_FILE is not/u],
    [{ TRIBE_HOSTED_WEBHOOK_SECRET_FILE: "/nonexistent" }, /TRIBE_HOSTED_WEBHOOK_URL is not/u],
    [
      { TRIBE_HOSTED_WEBHOOK_URL: "ftp://host/x", TRIBE_HOSTED_WEBHOOK_SECRET_FILE: "/nonexistent" },
      /TRIBE_HOSTED_WEBHOOK_URL="ftp:\/\/host\/x" is not an http\(s\) URL/u,
    ],
    [
      { TRIBE_HOSTED_WEBHOOK_URL: "http://127.0.0.1:1/x", TRIBE_HOSTED_WEBHOOK_SECRET_FILE: "/nonexistent/secret" },
      /TRIBE_HOSTED_WEBHOOK_SECRET_FILE="\/nonexistent\/secret" could not be read \(ENOENT\)/u,
    ],
  ])("REQ config: misconfiguration %j refuses loudly, naming the variable", (env, message) => {
    expect(() => readHostedWebhookConfig(env)).toThrow(message)
  })

  it("REQ config: an empty secret file refuses loudly and neither variable set means no webhook", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-webhook-"))
    writeFileSync(join(dir, "secret"), "whsec_\n")
    expect(() =>
      readHostedWebhookConfig({
        TRIBE_HOSTED_WEBHOOK_URL: "http://127.0.0.1:1/x",
        TRIBE_HOSTED_WEBHOOK_SECRET_FILE: join(dir, "secret"),
      }),
    ).toThrow(/holds no secret/u)
    expect(readHostedWebhookConfig({})).toBeUndefined()
  })
})

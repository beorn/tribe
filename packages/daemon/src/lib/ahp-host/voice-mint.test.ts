/**
 * @failure #44360 (@cto GO 12281821): Tribe AHP host voice mint/close leaks OPENAI_API_KEY into replies or logs, reads
 *          from process.env instead of the declared fleet env file, mints without a valid team call scope, allows a
 *          second mint for the same call, or breaks on double close.
 * @level l2
 * @consumer the ahp-host voice mint/close rows (voice-mint.ts) against Hightea Gateway's x-hh/voice/mint and
 *           x-hh/voice/close frames.
 * @testonly none: exercises registerVoiceMint directly and over startHostLink with synthetic temp env files and mock
 *           provider transport.
 */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { HostRefusal, type HostContext, type SeatRoster } from "./contract.ts"
import { requireVoiceEnvFileForBoot, voiceEnvFileFlag } from "../compose/with-config.ts"
import { registerLinkRows } from "./index.ts"
import { type LinkSocket, startHostLink } from "./link.ts"
import { createHostTables } from "./tables.ts"
import {
  RETIRED_VOICE_CLOSE_METHOD,
  RETIRED_VOICE_MINT_METHOD,
  VOICE_CLIENT_CAPABILITY,
  VOICE_CLOSED_RETENTION_MAX,
  VOICE_CLOSED_TTL_MS,
  VOICE_CLOSE_METHOD,
  VOICE_MINT_CAPABILITY,
  VOICE_MINT_METHOD,
  readEnvKeyFromFile,
  registerVoiceMint,
  type HostVoiceCloseResult,
  type HostVoiceMintResult,
  type VoiceFetch,
  type VoiceOpenSocket,
} from "./voice-mint.ts"

const WORKSPACE = "ws_voice_44360"
const ROOM = "room_voice_1"
const CALLER = "mem_caller_1"
const AGENT = "mem_agent_cpo"
const SYNTHETIC_KEY = "sk-test-never-leak-847291abcdef"
const OFFER_SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=offer-secret-marker\r\n"
const ANSWER_SDP = "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=answer-secret-marker\r\n"
const INSTRUCTIONS = "Private system instructions sentinel 99123"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempEnvFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tribe-voice-env-"))
  cleanups.push(() => safeRemoveSync(dir, { within: realpathSync(tmpdir()) }))
  const path = join(dir, ".env")
  writeFileSync(path, content, "utf8")
  return path
}

function makeRoster(mappedMemberIds: readonly string[] = [AGENT]): Pick<SeatRoster, "byMember"> {
  const set = new Set(mappedMemberIds)
  return {
    byMember: (memberId) =>
      set.has(memberId) ? { seat: "@cpo/hightea", memberId, nativeAgentId: `local-${memberId}` } : undefined,
  }
}

class MemorySocket implements LinkSocket {
  readyState = 0
  readonly sent: string[] = []
  closed = false
  readonly #listeners = new Map<string, Array<(event?: any) => void>>()
  addEventListener(type: string, listener: (event?: any) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
    this.readyState = 3
  }
  emit(type: string, event?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event)
  }
}

function makeMintParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId: WORKSPACE,
    roomId: ROOM,
    callerMemberId: CALLER,
    sessionKey: "voice_call_1",
    provider: "openai",
    model: "gpt-realtime",
    voice: "marin",
    instructions: INSTRUCTIONS,
    tools: [],
    offer: { sdp: OFFER_SDP },
    ...overrides,
  }
}

function makeCloseParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId: WORKSPACE,
    roomId: ROOM,
    callerMemberId: CALLER,
    sessionKey: "voice_call_1",
    ...overrides,
  }
}

function makeCtx(meta: Readonly<Record<string, unknown>> | null = { agentMemberId: AGENT }): HostContext {
  return {
    notify: () => {},
    linkUp: () => true,
    meta: meta ?? undefined,
    requestId: "req_1",
  }
}

function okMintResponse(
  providerSessionId = "sess_live_1",
  answerSdp = ANSWER_SDP,
  expiresAt = 1_800_000_000,
): Response {
  return new Response(
    JSON.stringify({
      session: { id: providerSessionId, expires_at: expiresAt },
      transport: { type: "webrtc", sdp: answerSdp },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )
}

function autoAckCloseSocket(seconds = 37): {
  readonly openSocket: VoiceOpenSocket
  readonly dials: Array<{ url: string; headers: Readonly<Record<string, string>>; socket: MemorySocket }>
} {
  const dials: Array<{ url: string; headers: Readonly<Record<string, string>>; socket: MemorySocket }> = []
  const openSocket: VoiceOpenSocket = (url, headers) => {
    const socket = new MemorySocket()
    dials.push({ url, headers, socket })
    queueMicrotask(() => {
      socket.readyState = 1
      socket.emit("open")
      queueMicrotask(() => {
        socket.emit("message", {
          data: JSON.stringify({ type: "session.closed", usage: { seconds } }),
        })
      })
    })
    return socket
  }
  return { openSocket, dials }
}

describe("#44360: readEnvKeyFromFile", () => {
  it("reads plain, exported, quoted, and comment-trimmed values and reports missing/empty distinctly", () => {
    const missing = readEnvKeyFromFile(join(tmpdir(), "does-not-exist-tribe-voice.env"), "OPENAI_API_KEY")
    expect(missing).toEqual({ ok: false, reason: "missing-file" })

    const noKey = tempEnvFile("OTHER_KEY=123\n")
    expect(readEnvKeyFromFile(noKey, "OPENAI_API_KEY")).toEqual({ ok: false, reason: "missing-key" })

    const emptyKey = tempEnvFile("OPENAI_API_KEY=\n")
    expect(readEnvKeyFromFile(emptyKey, "OPENAI_API_KEY")).toEqual({ ok: false, reason: "empty-key" })

    const quoted = tempEnvFile(`# comment\nexport OPENAI_API_KEY="${SYNTHETIC_KEY}"\n`)
    expect(readEnvKeyFromFile(quoted, "OPENAI_API_KEY")).toEqual({ ok: true, value: SYNTHETIC_KEY })

    const single = tempEnvFile(`OPENAI_API_KEY='${SYNTHETIC_KEY}'\n`)
    expect(readEnvKeyFromFile(single, "OPENAI_API_KEY")).toEqual({ ok: true, value: SYNTHETIC_KEY })

    const inlineComment = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY} # fleet key\n`)
    expect(readEnvKeyFromFile(inlineComment, "OPENAI_API_KEY")).toEqual({ ok: true, value: SYNTHETIC_KEY })
  })
})

describe("#44360: --voice-env-file startup declaration contract", () => {
  it("refuses empty or relative --voice-env-file flags and refuses startup when missing on hab-managed or AHP-joined daemons", () => {
    expect(voiceEnvFileFlag(undefined)).toBeNull()
    expect(voiceEnvFileFlag("/hh/main.hab/run/fleet-env/voice")).toBe("/hh/main.hab/run/fleet-env/voice")
    expect(() => voiceEnvFileFlag("")).toThrow(/--voice-env-file requires an absolute path/u)
    expect(() => voiceEnvFileFlag("fleet-env/voice")).toThrow(/--voice-env-file requires an absolute path/u)
    expect(() => voiceEnvFileFlag(true)).toThrow(/--voice-env-file requires an absolute path/u)

    expect(
      requireVoiceEnvFileForBoot({
        voiceEnvFilePath: "/hh/main.hab/run/fleet-env/voice",
        habManaged: true,
        ahpHostJoined: true,
      }),
    ).toBe("/hh/main.hab/run/fleet-env/voice")
    expect(
      requireVoiceEnvFileForBoot({
        voiceEnvFilePath: null,
        habManaged: false,
        ahpHostJoined: false,
      }),
    ).toBeNull()
    expect(() =>
      requireVoiceEnvFileForBoot({
        voiceEnvFilePath: null,
        habManaged: true,
        ahpHostJoined: false,
      }),
    ).toThrow(/--voice-env-file is missing/u)
    expect(() =>
      requireVoiceEnvFileForBoot({
        voiceEnvFilePath: null,
        habManaged: false,
        ahpHostJoined: true,
      }),
    ).toThrow(/--voice-env-file is missing/u)
  })
})

describe("#44360: tribe-daemon x-hh/voice/mint and x-hh/voice/close", () => {
  it("logs loudly at startup and on state change when the declared voice env file lacks OPENAI_API_KEY, never falls back to process.env or a default file", async () => {
    const prevEnv = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = "sk-process-env-must-be-ignored"
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevEnv
    })

    // 1. Undeclared envFile: loud startup line, no default file read, no capabilities advertised.
    const undeclaredErrors: string[] = []
    const undeclaredTables = createHostTables()
    const undeclaredVoice = registerVoiceMint(undeclaredTables, {
      workspaceId: WORKSPACE,
      roster: makeRoster(),
      log: { info: () => {}, error: (l) => undeclaredErrors.push(l) },
    })
    cleanups.push(() => undeclaredVoice.close())
    expect(undeclaredErrors).toHaveLength(1)
    expect(undeclaredErrors[0]).toContain("AHP_VOICE_MINT_OFF")
    expect(undeclaredErrors[0]).toContain("--voice-env-file")
    expect(undeclaredErrors[0]).toContain("voice-mint is off")
    expect(undeclaredTables.capabilities()).toEqual([])

    // 2. Declared envFile missing at startup -> loud line naming the exact file, then state transitions off -> on -> off.
    const dir = mkdtempSync(join(tmpdir(), "tribe-voice-state-"))
    cleanups.push(() => safeRemoveSync(dir, { within: realpathSync(tmpdir()) }))
    const declaredPath = join(dir, "voice")
    const infos: string[] = []
    const errors: string[] = []
    const tables = createHostTables()
    let fetchCalls = 0
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster(),
      envFile: declaredPath,
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      fetch: async () => {
        fetchCalls += 1
        return okMintResponse()
      },
    })
    cleanups.push(() => voice.close())

    // Startup wrote exactly one loud line naming the file and that voice-mint is off.
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("AHP_VOICE_MINT_OFF")
    expect(errors[0]).toContain(declaredPath)
    expect(errors[0]).toContain("voice-mint is off")

    // Repeated capability checks while state is unchanged do not spam the log.
    expect(tables.capabilities()).not.toContain(VOICE_MINT_CAPABILITY)
    expect(tables.capabilities()).not.toContain(VOICE_CLIENT_CAPABILITY)
    expect(errors).toHaveLength(1)

    const handler = tables.handler(VOICE_MINT_METHOD)!
    const reply = (await handler(makeMintParams(), makeCtx())) as HostVoiceMintResult
    expect(reply).toEqual({
      kind: "refused",
      code: "VOICE_PROVIDER_UNCONFIGURED",
      reason: "No OpenAI API key is configured in the host's declared voice env file.",
      provider: "openai",
    })
    expect(fetchCalls).toBe(0)
    // 1 startup off line + 1 mint refusal line; never leaks process.env key.
    expect(errors).toHaveLength(2)
    expect(errors[1]).toContain("AHP_VOICE_MINT")
    expect(errors.join("\n")).not.toContain("sk-process-env-must-be-ignored")

    // Transition missing -> present: key added to declared file -> loud READY line + capabilities turn ON.
    writeFileSync(declaredPath, `OPENAI_API_KEY=${SYNTHETIC_KEY}\n`, "utf8")
    expect(tables.capabilities()).toEqual([VOICE_MINT_CAPABILITY, VOICE_CLIENT_CAPABILITY])
    expect(infos).toHaveLength(1)
    expect(infos[0]).toContain("AHP_VOICE_MINT_READY")
    expect(infos[0]).toContain(declaredPath)
    expect(infos[0]).not.toContain(SYNTHETIC_KEY)

    // Transition present -> empty: key cleared -> loud OFF line again naming the file + capabilities turn OFF.
    writeFileSync(declaredPath, "OPENAI_API_KEY=\n", "utf8")
    expect(tables.capabilities()).toEqual([])
    expect(errors).toHaveLength(3)
    expect(errors[2]).toContain("AHP_VOICE_MINT_OFF")
    expect(errors[2]).toContain(declaredPath)
    expect(errors[2]).toContain("empty-key")
    expect(errors[2]).toContain("voice-mint is off")
  })

  it("refuses mint when there is no valid call scope, wrong workspace, or unmapped agent, with zero provider calls", async () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const infos: string[] = []
    const errors: string[] = []
    const tables = createHostTables()
    let fetchCalls = 0
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      fetch: async () => {
        fetchCalls += 1
        return okMintResponse()
      },
    })
    cleanups.push(() => voice.close())

    const mint = tables.handler(VOICE_MINT_METHOD)!
    const invalidCases: Array<{ name: string; params: unknown; ctx: HostContext }> = [
      { name: "null params", params: null, ctx: makeCtx() },
      { name: "missing roomId", params: makeMintParams({ roomId: "" }), ctx: makeCtx() },
      { name: "missing callerMemberId", params: makeMintParams({ callerMemberId: "" }), ctx: makeCtx() },
      { name: "missing sessionKey", params: makeMintParams({ sessionKey: "" }), ctx: makeCtx() },
      { name: "wrong workspaceId", params: makeMintParams({ workspaceId: "ws_other" }), ctx: makeCtx() },
      { name: "missing agentMemberId (no _meta)", params: makeMintParams(), ctx: makeCtx(null) },
      { name: "missing agentMemberId (empty _meta)", params: makeMintParams(), ctx: makeCtx({}) },
      { name: "unmapped agentMemberId", params: makeMintParams(), ctx: makeCtx({ agentMemberId: "mem_stranger" }) },
      {
        name: "disagreeing agentMemberId",
        params: makeMintParams({ agentMemberId: AGENT }),
        ctx: makeCtx({ agentMemberId: "mem_other" }),
      },
      { name: "extra unknown field", params: makeMintParams({ rogue: true }), ctx: makeCtx() },
    ]

    for (const testCase of invalidCases) {
      const beforeErrors = errors.length
      const reply = (await mint(testCase.params, testCase.ctx)) as HostVoiceMintResult
      expect(reply.kind, testCase.name).toBe("refused")
      if (reply.kind === "refused") expect(reply.code, testCase.name).toBe("VOICE_NOT_PERMITTED")
      expect(errors.length, `${testCase.name} logs one line`).toBe(beforeErrors + 1)
    }
    expect(fetchCalls).toBe(0)
    // Only the startup AHP_VOICE_MINT_READY info line; no mint succeeded.
    expect(infos).toHaveLength(1)
    expect(infos[0]).toContain("AHP_VOICE_MINT_READY")
  })

  it("mints once per call, supports client delegation, refuses a second mint (sequential, concurrent, and post-close), and double close is harmless", async () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const infos: string[] = []
    const errors: string[] = []
    const tables = createHostTables()
    const requests: Array<{ url: string; auth: string | null; body: Record<string, any> }> = []
    let releaseFirstFetch!: () => void
    const firstFetchStarted = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve
    })
    let finishFirstFetch!: () => void
    const allowFirstFetchToFinish = new Promise<void>((resolve) => {
      finishFirstFetch = resolve
    })

    const fetchImpl: VoiceFetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      requests.push({
        url,
        auth: headers.get("Authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, any>,
      })
      if (requests.length === 1) {
        releaseFirstFetch()
        await allowFirstFetchToFinish
      }
      return okMintResponse(`sess_live_${requests.length}`, ANSWER_SDP, 1_800_000_123)
    }

    const { openSocket, dials } = autoAckCloseSocket(42)
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      fetch: fetchImpl,
      openSocket,
    })
    cleanups.push(() => voice.close())

    const mint = tables.handler(VOICE_MINT_METHOD)!
    const close = tables.handler(VOICE_CLOSE_METHOD)!

    // Start first mint (in-flight) with delegation: "client"
    const firstPromise = mint(makeMintParams({ delegation: "client" }), makeCtx()) as Promise<HostVoiceMintResult>
    await firstFetchStarted

    // Concurrent second mint for the SAME call must be refused immediately without a second provider call.
    const concurrentSecond = (await mint(makeMintParams({ delegation: "client" }), makeCtx())) as HostVoiceMintResult
    expect(concurrentSecond).toEqual({
      kind: "refused",
      code: "VOICE_NOT_PERMITTED",
      reason: "A voice session was already minted for this call.",
    })
    expect(requests).toHaveLength(1)

    // Let first mint finish.
    finishFirstFetch()
    const first = await firstPromise
    expect(first).toEqual({
      kind: "minted",
      providerSessionId: "sess_live_1",
      expiresAt: 1_800_000_123,
      connect: { kind: "sdp", answerSdp: ANSWER_SDP },
    })
    expect(requests[0]?.auth).toBe(`Bearer ${SYNTHETIC_KEY}`)
    expect(requests[0]?.body.session.delegation).toEqual({ type: "client" })
    expect(requests[0]?.body.transport).toEqual({ type: "webrtc", sdp: OFFER_SDP })

    // Sequential second mint for the SAME call is also refused with zero extra provider calls.
    const sequentialSecond = (await mint(makeMintParams(), makeCtx())) as HostVoiceMintResult
    expect(sequentialSecond).toEqual({
      kind: "refused",
      code: "VOICE_NOT_PERMITTED",
      reason: "A voice session was already minted for this call.",
    })
    expect(requests).toHaveLength(1)

    // Close from a different caller is refused/unknown without dialing OpenAI.
    const wrongCallerClose = (await close(
      makeCloseParams({ callerMemberId: "mem_other_person" }),
      makeCtx(),
    )) as HostVoiceCloseResult
    expect(wrongCallerClose.kind).toBe("unknown")
    expect(dials).toHaveLength(0)

    // First valid close ends the provider session.
    const firstClose = (await close(makeCloseParams(), makeCtx())) as HostVoiceCloseResult
    expect(firstClose).toEqual({ kind: "closed", providerSeconds: 42 })
    expect(dials).toHaveLength(1)
    expect(dials[0]?.url).toContain("/sess_live_1/attach")
    expect(dials[0]?.headers.Authorization).toBe(`Bearer ${SYNTHETIC_KEY}`)
    expect(dials[0]?.socket.sent).toEqual([JSON.stringify({ type: "session.close" })])

    // #45119: retry close confirms closed idempotently with recorded providerSeconds and ZERO extra provider calls.
    const secondClose = (await close(makeCloseParams(), makeCtx())) as HostVoiceCloseResult
    expect(secondClose).toEqual({ kind: "closed", providerSeconds: 42 })
    expect(dials).toHaveLength(1)

    // Post-close mint for the same sessionKey is still refused.
    const postCloseMint = (await mint(makeMintParams(), makeCtx())) as HostVoiceMintResult
    expect(postCloseMint).toEqual({
      kind: "refused",
      code: "VOICE_NOT_PERMITTED",
      reason: "A voice session was already minted for this call.",
    })
    expect(requests).toHaveLength(1)

    // A distinct call (`sessionKey: "voice_call_2"`) mints cleanly with default responses delegation.
    const call2 = (await mint(makeMintParams({ sessionKey: "voice_call_2" }), makeCtx())) as HostVoiceMintResult
    expect(call2.kind).toBe("minted")
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body.session.delegation.type).toBe("responses")
  })

  it("never leaks OPENAI_API_KEY, SDP, or instructions in any reply or log line across success, 4xx, 5xx, transport throw, secret-echo, and close error", async () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const infos: string[] = []
    const errors: string[] = []
    const replies: unknown[] = []
    const tables = createHostTables()

    let callIndex = 0
    const fetchImpl: VoiceFetch = async () => {
      callIndex += 1
      if (callIndex === 1) return okMintResponse("sess_ok_1")
      if (callIndex === 2) {
        return new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "invalid_model",
              param: "session.model",
              message: `Leaked key ${SYNTHETIC_KEY} and ${OFFER_SDP} and ${INSTRUCTIONS}`,
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json", "x-request-id": "req_abc123" } },
        )
      }
      if (callIndex === 3) {
        return new Response(`Internal error echoing ${SYNTHETIC_KEY}`, { status: 502 })
      }
      if (callIndex === 4) {
        throw new Error(`network failure carrying ${SYNTHETIC_KEY} ${OFFER_SDP}`)
      }
      // Call 5: malicious upstream echoes secret into SDP
      return okMintResponse("sess_echo_5", `v=0\r\ns=${SYNTHETIC_KEY}\r\n`)
    }

    const openSocket: VoiceOpenSocket = () => {
      const socket = new MemorySocket()
      queueMicrotask(() => {
        socket.emit("error", { message: `WS failure carrying ${SYNTHETIC_KEY}` })
      })
      return socket
    }

    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      fetch: fetchImpl,
      openSocket,
    })
    cleanups.push(() => voice.close())

    const mint = tables.handler(VOICE_MINT_METHOD)!
    const close = tables.handler(VOICE_CLOSE_METHOD)!

    replies.push(await mint(makeMintParams({ sessionKey: "call_1" }), makeCtx()))
    replies.push(await mint(makeMintParams({ sessionKey: "call_2" }), makeCtx()))
    replies.push(await mint(makeMintParams({ sessionKey: "call_3" }), makeCtx()))
    replies.push(await mint(makeMintParams({ sessionKey: "call_4" }), makeCtx()))
    replies.push(await mint(makeMintParams({ sessionKey: "call_5" }), makeCtx()))
    replies.push(await close(makeCloseParams({ sessionKey: "call_1" }), makeCtx()))
    replies.push(await close(makeCloseParams({ sessionKey: "never_existed" }), makeCtx()))

    // Verify expected kinds.
    expect((replies[0] as HostVoiceMintResult).kind).toBe("minted")
    expect(replies[1]).toMatchObject({ kind: "refused", code: "VOICE_PROVIDER_REJECTED", httpStatus: 400 })
    expect(replies[2]).toMatchObject({ kind: "unknown", httpStatus: 502 })
    expect(replies[3]).toMatchObject({ kind: "unknown", step: "start-session" })
    expect(replies[4]).toMatchObject({ kind: "unknown", step: "start-session" }) // echoed secret blocked
    expect(replies[5]).toMatchObject({ kind: "unknown", step: "close-session" })
    expect(replies[6]).toEqual({ kind: "absent" })

    // 1 startup AHP_VOICE_MINT_READY line + exactly ONE log line per mint (5) and per close (2) = 8 total lines.
    const allLogs = [...infos, ...errors]
    expect(allLogs).toHaveLength(8)

    // Key MUST NEVER appear in any reply or log line!
    for (const reply of replies) {
      expect(JSON.stringify(reply)).not.toContain(SYNTHETIC_KEY)
    }
    for (const line of allLogs) {
      expect(line).not.toContain(SYNTHETIC_KEY)
      expect(line).not.toContain(OFFER_SDP)
      expect(line).not.toContain(ANSWER_SDP)
      expect(line).not.toContain("offer-secret-marker")
      expect(line).not.toContain("answer-secret-marker")
      expect(line).not.toContain(INSTRUCTIONS)
    }
    // 4xx refusal log kept only the fixed-allowlist labels + request id.
    expect(allLogs.some((line) => line.includes("request=req_abc123") && line.includes("code=invalid_model"))).toBe(
      true,
    )
  })

  it("treats 404/410 sideband upgrade rejection on a minted session as closed and confirms idempotently on retry (#43329, #45119)", async () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const tables = createHostTables()
    let dialCount = 0
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: () => {}, error: () => {} },
      fetch: async () => okMintResponse("sess_gone_1"),
      openSocket: () => {
        dialCount += 1
        const socket = new MemorySocket()
        queueMicrotask(() => {
          socket.emit("error", { message: "WebSocket connection failed: Expected 101 status code: 404" })
        })
        return socket
      },
    })
    cleanups.push(() => voice.close())

    const mint = tables.handler(VOICE_MINT_METHOD)!
    const close = tables.handler(VOICE_CLOSE_METHOD)!

    expect(((await mint(makeMintParams(), makeCtx())) as HostVoiceMintResult).kind).toBe("minted")
    // Provider 404 for a session this host minted confirms closed with no usage figure (never absent).
    expect(await close(makeCloseParams(), makeCtx())).toEqual({ kind: "closed" })
    expect(dialCount).toBe(1)
    // Retry close confirms closed idempotently without dialing again.
    expect(await close(makeCloseParams(), makeCtx())).toEqual({ kind: "closed" })
    expect(dialCount).toBe(1)
  })

  it("keeps never-minted keys absent, shares in-flight close result on concurrent close, and bounds closed retention by count and 24h TTL (#45119)", async () => {
    expect(VOICE_CLOSED_RETENTION_MAX).toBeLessThanOrEqual(1_024)
    expect(VOICE_CLOSED_TTL_MS).toBeLessThanOrEqual(24 * 60 * 60 * 1_000)

    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const tables = createHostTables()
    let nowMs = 1_700_000_000_000
    let mintCount = 0
    let dialCount = 0
    let releaseSlowClose: (() => void) | undefined
    const openSocket: VoiceOpenSocket = () => {
      dialCount += 1
      const socket = new MemorySocket()
      if (dialCount === 1) {
        releaseSlowClose = () => {
          socket.readyState = 1
          socket.emit("open")
          socket.emit("message", { data: JSON.stringify({ type: "session.closed", usage: { seconds: 29 } }) })
        }
      } else {
        queueMicrotask(() => {
          socket.readyState = 1
          socket.emit("open")
          queueMicrotask(() => {
            socket.emit("message", { data: JSON.stringify({ type: "session.closed", usage: { seconds: 15 } }) })
          })
        })
      }
      return socket
    }

    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: () => {}, error: () => {} },
      fetch: async () => okMintResponse(`sess_bound_${++mintCount}`),
      openSocket,
      now: () => nowMs,
      maxClosed: 2,
      closedTtlMs: 60_000,
    })
    cleanups.push(() => voice.close())

    const mint = tables.handler(VOICE_MINT_METHOD)!
    const close = tables.handler(VOICE_CLOSE_METHOD)!

    // Never-minted session stays absent even on repeated close.
    expect(await close(makeCloseParams({ sessionKey: "never_minted" }), makeCtx())).toEqual({ kind: "absent" })
    expect(await close(makeCloseParams({ sessionKey: "never_minted" }), makeCtx())).toEqual({ kind: "absent" })
    expect(dialCount).toBe(0)

    // Concurrent close for the same minted call dials once and returns the confirmed result to both callers.
    expect(((await mint(makeMintParams({ sessionKey: "call_1" }), makeCtx())) as HostVoiceMintResult).kind).toBe(
      "minted",
    )
    const c1 = close(makeCloseParams({ sessionKey: "call_1" }), makeCtx()) as Promise<HostVoiceCloseResult>
    const c2 = close(makeCloseParams({ sessionKey: "call_1" }), makeCtx()) as Promise<HostVoiceCloseResult>
    expect(dialCount).toBe(1)
    releaseSlowClose!()
    expect(await Promise.all([c1, c2])).toEqual([
      { kind: "closed", providerSeconds: 29 },
      { kind: "closed", providerSeconds: 29 },
    ])

    // Mint + close two more calls so count bound (maxClosed = 2) evicts call_1.
    for (const key of ["call_2", "call_3"]) {
      expect(((await mint(makeMintParams({ sessionKey: key }), makeCtx())) as HostVoiceMintResult).kind).toBe("minted")
      expect(await close(makeCloseParams({ sessionKey: key }), makeCtx())).toEqual({
        kind: "closed",
        providerSeconds: 15,
      })
    }
    expect(await close(makeCloseParams({ sessionKey: "call_2" }), makeCtx())).toEqual({
      kind: "closed",
      providerSeconds: 15,
    })
    expect(await close(makeCloseParams({ sessionKey: "call_3" }), makeCtx())).toEqual({
      kind: "closed",
      providerSeconds: 15,
    })
    expect(await close(makeCloseParams({ sessionKey: "call_1" }), makeCtx())).toEqual({ kind: "absent" })

    // TTL bound: advancing past closedTtlMs expires call_2 and call_3 -> absent.
    nowMs += 60_001
    expect(await close(makeCloseParams({ sessionKey: "call_2" }), makeCtx())).toEqual({ kind: "absent" })
    expect(await close(makeCloseParams({ sessionKey: "call_3" }), makeCtx())).toEqual({ kind: "absent" })
  })

  it("refuses retired x-ahpd/voice/* method names by name", () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const tables = createHostTables()
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: () => {}, error: () => {} },
    })
    cleanups.push(() => voice.close())

    for (const retired of [RETIRED_VOICE_MINT_METHOD, RETIRED_VOICE_CLOSE_METHOD]) {
      const handler = tables.handler(retired)!
      expect(() => handler({}, makeCtx())).toThrowError(HostRefusal)
      try {
        handler({}, makeCtx())
      } catch (error) {
        expect((error as HostRefusal).code).toBe("METHOD_RETIRED")
      }
    }
  })

  it("answers initialize, x-hh/voice/mint (_meta.agentMemberId), and x-hh/voice/close over startHostLink", async () => {
    const envFile = tempEnvFile(`OPENAI_API_KEY=${SYNTHETIC_KEY}\n`)
    const linkSocket = new MemorySocket()
    const infos: string[] = []
    const errors: string[] = []
    const tables = createHostTables()
    registerLinkRows(tables)
    const { openSocket } = autoAckCloseSocket(19)
    const voice = registerVoiceMint(tables, {
      workspaceId: WORKSPACE,
      roster: makeRoster([AGENT]),
      envFile,
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      fetch: async () => okMintResponse("sess_wire_1"),
      openSocket,
    })
    const link = startHostLink({
      tables,
      origin: "https://hightea.example",
      workspaceId: WORKSPACE,
      hostId: "host_tribe_voice",
      secret: "s-link",
      serverInfo: { name: "tribe", version: "0.3.0" },
      log: { info: (l) => infos.push(l), error: (l) => errors.push(l) },
      timers: { set: () => 0, clear: () => {} },
      jitter: () => 0.5,
      dial: () => linkSocket,
    })
    cleanups.push(() => {
      link.stop()
      voice.close()
    })

    linkSocket.readyState = 1
    linkSocket.emit("open")
    const ask = async (frame: Record<string, unknown>) => {
      linkSocket.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", ...frame }) })
      for (let tries = 0; tries < 50; tries += 1) {
        const parsed = linkSocket.sent.map((raw) => JSON.parse(raw) as Record<string, any>)
        const answer = parsed.find((one) => one.id === frame.id)
        if (answer !== undefined) return answer
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      throw new Error(`no answer to ${String(frame.method)}`)
    }

    const init = await ask({ id: "init", method: "initialize", params: { protocolVersions: ["1.1.0"] } })
    expect(init.result._meta.capabilities).toContain(VOICE_MINT_CAPABILITY)
    expect(init.result._meta.capabilities).toContain(VOICE_CLIENT_CAPABILITY)

    const minted = await ask({
      id: "host-request:m1",
      method: VOICE_MINT_METHOD,
      _meta: { agentMemberId: AGENT },
      params: makeMintParams({ sessionKey: "wire_call_1" }),
    })
    expect(minted.result).toEqual({
      kind: "minted",
      providerSessionId: "sess_wire_1",
      expiresAt: 1_800_000_000,
      connect: { kind: "sdp", answerSdp: ANSWER_SDP },
    })

    const closed = await ask({
      id: "host-request:c1",
      method: VOICE_CLOSE_METHOD,
      _meta: { agentMemberId: AGENT },
      params: makeCloseParams({ sessionKey: "wire_call_1" }),
    })
    expect(closed.result).toEqual({ kind: "closed", providerSeconds: 19 })
    expect(errors).toEqual([])
  })
})

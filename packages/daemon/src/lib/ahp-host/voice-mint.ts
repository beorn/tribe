/**
 * #44360 (@cto plan GO 12281821 / 7f89871e): voice session mint and close on the Tribe AHP host.
 *
 * Answers Hightea's `x-hh/voice/mint` and `x-hh/voice/close` for calls targeting a mapped seat of this team, using the
 * OpenAI GPT-Live WebRTC session endpoint (`POST /v1/live/sessions`) and sideband close (`wss://.../attach`).
 *
 * Security & custody invariants (conditions a-e, @cto 8634dc29):
 * - (a) Reads `OPENAI_API_KEY` by name from the consumer's own declared fleet env file (passed via `--voice-env-file`,
 *   e.g. `/hh/main.hab/run/fleet-env/voice`; never a root `.env` default, never `process.env`, never into any seat
 *   environment, message, reply or log). Advertises `voice-mint@1` and `voice-client@1` only while that file holds a
 *   non-empty `OPENAI_API_KEY`, and logs one loud line naming the file whenever the key is missing at startup or on any
 *   state change (`AHP_VOICE_MINT_OFF` / `AHP_VOICE_MINT_READY`).
 * - (b) Mint returns only the short-lived WebRTC session answer (`providerSessionId`, optional `expiresAt`, `answerSdp`)
 *   for that one call — never the API key.
 * - (c) Validates strict call scope (team `workspaceId`, mapped `agentMemberId`, `roomId`, `callerMemberId`,
 *   `sessionKey`) and enforces at most one session per call (`sessionKey`): a second mint for the same call is refused
 *   `VOICE_NOT_PERMITTED` without calling the provider; close ends the active session and a double close is harmless.
 * - (d) Emits exactly one sanitized log line per mint and per close (`AHP_VOICE_MINT` / `AHP_VOICE_CLOSE`), never the
 *   API key, SDP, instructions, tools, headers or free-form provider error text.
 */
import { readFileSync } from "node:fs"
import { HostRefusal, type HostContext, type HostTables, type SeatRoster } from "./contract.ts"
import type { LinkLog, LinkSocket } from "./link.ts"

export const VOICE_MINT_METHOD = "x-hh/voice/mint"
export const VOICE_CLOSE_METHOD = "x-hh/voice/close"
/** The retired ahpd method names; this host answers only `x-hh/voice/*`. */
export const RETIRED_VOICE_MINT_METHOD = "x-ahpd/voice/mint"
export const RETIRED_VOICE_CLOSE_METHOD = "x-ahpd/voice/close"
/** hi-ahp-ext VOICE_MINT_CAPABILITY: declared only while the fleet env file has a non-empty OPENAI_API_KEY. */
export const VOICE_MINT_CAPABILITY = "voice-mint@1"
/** hi-ahp-ext VOICE_CLIENT_CAPABILITY: this host supports GPT-Live `"client"` delegation as well as `"responses"`. */
export const VOICE_CLIENT_CAPABILITY = "voice-client@1"

export const OPENAI_API_KEY_NAME = "OPENAI_API_KEY"

export interface VoiceProviderEndpoints {
  readonly api: string
  readonly attach: string
}

export const GPT_LIVE_ENDPOINTS: VoiceProviderEndpoints = {
  api: "https://api.openai.com/v1/live/sessions",
  attach: "wss://api.openai.com/v1/live/sessions",
}

const DEFAULT_TIMEOUT_MS = 8_000
const ERROR_BODY_BYTES = 8_192
/** #45119 (@cto/hightea 66a42776): bounded retention for closed minted sessions so Gateway close retries confirm. */
export const VOICE_CLOSED_RETENTION_MAX = 1_024
export const VOICE_CLOSED_TTL_MS = 24 * 60 * 60 * 1_000

/** Allowlisted OpenAI error metadata (matches ahpd-ext-hi openai-voice.ts #40812 — never log free-form text). */
const KNOWN_PARAMS = new Set([
  "session",
  "session.model",
  "session.instructions",
  "session.audio",
  "session.audio.output",
  "session.audio.output.voice",
  "session.delegation",
  "session.delegation.type",
  "transport",
  "transport.type",
  "transport.sdp",
])
const KNOWN_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "rate_limit_error",
  "not_found_error",
  "server_error",
])
const KNOWN_CODES = new Set([
  "invalid_value",
  "unsupported_value",
  "invalid_type",
  "missing_required_parameter",
  "unknown_parameter",
  "string_above_max_length",
  "model_not_found",
  "invalid_model",
  "unsupported_model",
  "invalid_voice",
  "invalid_sdp",
  "invalid_api_key",
  "insufficient_quota",
  "billing_not_active",
  "account_deactivated",
  "unsupported_country_region_territory",
  "rate_limit_exceeded",
  "context_length_exceeded",
])
const REQUEST_ID = /^req_[A-Za-z0-9]{1,64}$/u

const MINT_ALLOWED_KEYS = new Set([
  "workspaceId",
  "roomId",
  "callerMemberId",
  "sessionKey",
  "agentMemberId",
  "provider",
  "model",
  "voice",
  "instructions",
  "tools",
  "offer",
  "delegation",
  "resumeHandle",
])
const CLOSE_ALLOWED_KEYS = new Set(["workspaceId", "roomId", "callerMemberId", "sessionKey", "agentMemberId"])

export type VoiceFetch = (input: string, init?: RequestInit) => Promise<Response>
export type VoiceOpenSocket = (url: string, headers: Readonly<Record<string, string>>) => LinkSocket

export interface VoiceMintPluginOptions {
  /** Path to the consumer's declared fleet env file containing only `OPENAI_API_KEY` (no default). */
  readonly envFile?: string
  readonly endpoints?: VoiceProviderEndpoints
  readonly fetch?: VoiceFetch
  readonly openSocket?: VoiceOpenSocket
  readonly timeoutMs?: number
  readonly now?: () => number
  readonly maxClosed?: number
  readonly closedTtlMs?: number
}

export interface VoiceMintRegistrationOptions extends VoiceMintPluginOptions {
  readonly workspaceId: string
  readonly roster: Pick<SeatRoster, "byMember">
  readonly log: LinkLog
}

export type HostVoiceMintResult =
  | {
      readonly kind: "minted"
      readonly providerSessionId: string
      readonly expiresAt?: number
      readonly connect: { readonly kind: "sdp"; readonly answerSdp: string }
    }
  | {
      readonly kind: "refused"
      readonly code: "VOICE_PROVIDER_UNCONFIGURED" | "VOICE_PROVIDER_REJECTED" | "VOICE_NOT_PERMITTED"
      readonly reason: string
      readonly provider?: "openai"
      readonly httpStatus?: number
    }
  | {
      readonly kind: "unknown"
      readonly reason: string
      readonly step?: "read-key" | "start-session"
      readonly provider?: "openai"
      readonly httpStatus?: number
    }

export type HostVoiceCloseResult =
  | { readonly kind: "closed"; readonly providerSeconds?: number }
  | { readonly kind: "absent" }
  | {
      readonly kind: "unknown"
      readonly reason: string
      readonly step?: "read-key" | "close-session"
      readonly provider?: "openai"
      readonly httpStatus?: number
    }

export type EnvKeyRead =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: "missing-file" | "unreadable" | "missing-key" | "empty-key" }

interface CallScope {
  readonly workspaceId: string
  readonly roomId: string
  readonly callerMemberId: string
  readonly agentMemberId: string
  readonly sessionKey: string
}

interface ParsedMintRequest {
  readonly scope: CallScope
  readonly provider: "openai" | "google"
  readonly model: string
  readonly voice: string
  readonly instructions: string
  readonly offerSdp?: string
  readonly delegation?: "client"
}

type SessionRecord =
  | { readonly kind: "pending"; readonly scope: CallScope; readonly promise: Promise<void> }
  | { readonly kind: "active"; readonly scope: CallScope; readonly providerSessionId: string }
  | { readonly kind: "refused"; readonly scope: CallScope }
  | { readonly kind: "unknown"; readonly scope: CallScope }
  | {
      readonly kind: "closed"
      readonly scope: CallScope
      readonly minted?: true
      readonly closedAt?: number
      readonly providerSeconds?: number
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const sanitizeToken = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0) return "-"
  return value.replace(/[\p{Cc}\s]+/gu, "_").slice(0, 128) || "-"
}

function defaultOpenSocket(url: string, headers: Readonly<Record<string, string>>): LinkSocket {
  const Socket = globalThis.WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> },
  ) => LinkSocket
  return new Socket(url, { headers: { ...headers } })
}

/**
 * Read a single key by name from a dotenv file (e.g. `/hh/.env`) without touching `process.env`.
 * Never logs or throws the file's contents.
 */
export function readEnvKeyFromFile(filePath: string, keyName: string): EnvKeyRead {
  let raw: string
  try {
    raw = readFileSync(filePath, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return { ok: false, reason: code === "ENOENT" ? "missing-file" : "unreadable" }
  }
  let found: string | undefined
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    const body = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line
    const eq = body.indexOf("=")
    if (eq <= 0) continue
    const name = body.slice(0, eq).trim()
    if (name !== keyName) continue
    let value = body.slice(eq + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\])/gu, "$1")
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1)
    } else {
      const comment = value.indexOf(" #")
      if (comment >= 0) value = value.slice(0, comment).trim()
    }
    found = value.trim()
  }
  if (found === undefined) return { ok: false, reason: "missing-key" }
  if (found === "") return { ok: false, reason: "empty-key" }
  return { ok: true, value: found }
}

/** Sanitized OpenAI refusal labels (fixed allowlists + x-request-id only; never echoes message, SDP, or secret). */
export async function providerRefusal(response: Response): Promise<string> {
  const id = response.headers.get("x-request-id")
  const request = id !== null && REQUEST_ID.test(id) ? [`request=${id}`] : []
  let text: string
  try {
    const reader = response.body?.getReader()
    if (reader === undefined) return [...request, "no body"].join(" ")
    const chunks: Uint8Array[] = []
    let size = 0
    while (size < ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      const kept = Uint8Array.from(value.subarray(0, ERROR_BODY_BYTES - size))
      chunks.push(kept)
      size += kept.byteLength
    }
    await reader.cancel().catch(() => undefined)
    text = new TextDecoder().decode(Buffer.concat(chunks))
  } catch {
    return [...request, "body unreadable"].join(" ")
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return [...request, "body not JSON"].join(" ")
  }
  if (!isRecord(json) || !isRecord(json.error)) return [...request, "body not an error object"].join(" ")
  const { type, code, param } = json.error
  const label = (name: string, value: unknown, known: ReadonlySet<string>) =>
    value === undefined || value === null
      ? []
      : [`${name}=${typeof value === "string" && known.has(value) ? value : "other"}`]
  return (
    [
      ...request,
      ...label("type", type, KNOWN_TYPES),
      ...label("code", code, KNOWN_CODES),
      ...label("param", param, KNOWN_PARAMS),
    ].join(" ") || "error object without fields"
  )
}

function resolveAgentMemberId(
  params: Record<string, unknown>,
  ctx: HostContext,
): { readonly ok: true; readonly memberId: string } | { readonly ok: false; readonly reason: string } {
  const inParams = params.agentMemberId
  const inMeta = ctx.meta?.agentMemberId
  if (inParams !== undefined && !isNonEmptyString(inParams)) {
    return { ok: false, reason: "agentMemberId in params must be a non-empty string" }
  }
  if (inMeta !== undefined && !isNonEmptyString(inMeta)) {
    return { ok: false, reason: "agentMemberId in _meta must be a non-empty string" }
  }
  if (inParams !== undefined && inMeta !== undefined && inParams !== inMeta) {
    return { ok: false, reason: "agentMemberId in params and _meta disagree" }
  }
  const resolved = inParams ?? inMeta
  if (resolved === undefined) return { ok: false, reason: "call names no agentMemberId" }
  return { ok: true, memberId: resolved }
}

function parseMintRequest(
  params: unknown,
  ctx: HostContext,
  expectedWorkspaceId: string,
  roster: Pick<SeatRoster, "byMember">,
):
  | { readonly ok: true; readonly request: ParsedMintRequest }
  | {
      readonly ok: false
      readonly reasonCode: string
      readonly reason: string
      readonly workspaceId: string
      readonly sessionKey: string
    } {
  if (!isRecord(params)) {
    return {
      ok: false,
      reasonCode: "invalid-params",
      reason: "Voice mint requires a valid call request.",
      workspaceId: "-",
      sessionKey: "-",
    }
  }
  const workspaceId = sanitizeToken(params.workspaceId)
  const sessionKey = sanitizeToken(params.sessionKey)
  for (const key of Object.keys(params)) {
    if (!MINT_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        reasonCode: "unknown-field",
        reason: "Voice mint contains an unrecognized field.",
        workspaceId,
        sessionKey,
      }
    }
  }
  if (
    !isNonEmptyString(params.workspaceId) ||
    !isNonEmptyString(params.roomId) ||
    !isNonEmptyString(params.callerMemberId) ||
    !isNonEmptyString(params.sessionKey)
  ) {
    return {
      ok: false,
      reasonCode: "missing-call-scope",
      reason: "Voice mint requires workspaceId, roomId, callerMemberId, and sessionKey.",
      workspaceId,
      sessionKey,
    }
  }
  if (params.workspaceId !== expectedWorkspaceId) {
    return {
      ok: false,
      reasonCode: "workspace-mismatch",
      reason: "Voice mint workspaceId does not match this team link.",
      workspaceId,
      sessionKey,
    }
  }
  const agent = resolveAgentMemberId(params, ctx)
  if (!agent.ok) {
    return {
      ok: false,
      reasonCode: "missing-agent",
      reason: "Voice mint does not name a valid target agent.",
      workspaceId,
      sessionKey,
    }
  }
  if (roster.byMember(agent.memberId) === undefined) {
    return {
      ok: false,
      reasonCode: "agent-unmapped",
      reason: "The target agent is not mapped on this host for this team.",
      workspaceId,
      sessionKey,
    }
  }
  if (params.provider !== "openai" && params.provider !== "google") {
    return {
      ok: false,
      reasonCode: "invalid-provider",
      reason: "Voice mint names an unsupported provider.",
      workspaceId,
      sessionKey,
    }
  }
  if (
    !isNonEmptyString(params.model) ||
    !isNonEmptyString(params.voice) ||
    typeof params.instructions !== "string" ||
    !Array.isArray(params.tools) ||
    !params.tools.every((tool) => isRecord(tool))
  ) {
    return {
      ok: false,
      reasonCode: "invalid-params",
      reason: "Voice mint requires model, voice, instructions, and tools.",
      workspaceId,
      sessionKey,
    }
  }
  let offerSdp: string | undefined
  let delegation: "client" | undefined
  if (params.provider === "openai") {
    if (params.resumeHandle !== undefined) {
      return {
        ok: false,
        reasonCode: "invalid-params",
        reason: "OpenAI voice mint does not accept resumeHandle.",
        workspaceId,
        sessionKey,
      }
    }
    if (!isRecord(params.offer) || Object.keys(params.offer).length !== 1 || !isNonEmptyString(params.offer.sdp)) {
      return {
        ok: false,
        reasonCode: "invalid-offer",
        reason: "OpenAI voice mint requires a WebRTC SDP offer.",
        workspaceId,
        sessionKey,
      }
    }
    offerSdp = params.offer.sdp
    if (params.delegation !== undefined) {
      if (params.delegation !== "client") {
        return {
          ok: false,
          reasonCode: "invalid-delegation",
          reason: "OpenAI voice mint delegation must be client when specified.",
          workspaceId,
          sessionKey,
        }
      }
      delegation = "client"
    }
  }
  return {
    ok: true,
    request: {
      scope: {
        workspaceId: params.workspaceId,
        roomId: params.roomId,
        callerMemberId: params.callerMemberId,
        agentMemberId: agent.memberId,
        sessionKey: params.sessionKey,
      },
      provider: params.provider,
      model: params.model,
      voice: params.voice,
      instructions: params.instructions,
      ...(offerSdp === undefined ? {} : { offerSdp }),
      ...(delegation === undefined ? {} : { delegation }),
    },
  }
}

function parseCloseRequest(
  params: unknown,
  ctx: HostContext,
  expectedWorkspaceId: string,
):
  | { readonly ok: true; readonly scope: CallScope }
  | { readonly ok: false; readonly reasonCode: string; readonly workspaceId: string; readonly sessionKey: string } {
  if (!isRecord(params)) {
    return { ok: false, reasonCode: "invalid-params", workspaceId: "-", sessionKey: "-" }
  }
  const workspaceId = sanitizeToken(params.workspaceId)
  const sessionKey = sanitizeToken(params.sessionKey)
  for (const key of Object.keys(params)) {
    if (!CLOSE_ALLOWED_KEYS.has(key)) {
      return { ok: false, reasonCode: "unknown-field", workspaceId, sessionKey }
    }
  }
  if (
    !isNonEmptyString(params.workspaceId) ||
    !isNonEmptyString(params.roomId) ||
    !isNonEmptyString(params.callerMemberId) ||
    !isNonEmptyString(params.sessionKey)
  ) {
    return { ok: false, reasonCode: "missing-call-scope", workspaceId, sessionKey }
  }
  if (params.workspaceId !== expectedWorkspaceId) {
    return { ok: false, reasonCode: "workspace-mismatch", workspaceId, sessionKey }
  }
  const agent = resolveAgentMemberId(params, ctx)
  if (!agent.ok) {
    return { ok: false, reasonCode: "missing-agent", workspaceId, sessionKey }
  }
  return {
    ok: true,
    scope: {
      workspaceId: params.workspaceId,
      roomId: params.roomId,
      callerMemberId: params.callerMemberId,
      agentMemberId: agent.memberId,
      sessionKey: params.sessionKey,
    },
  }
}

function scopesMatch(left: CallScope, right: CallScope): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.roomId === right.roomId &&
    left.callerMemberId === right.callerMemberId &&
    left.agentMemberId === right.agentMemberId &&
    left.sessionKey === right.sessionKey
  )
}

function parseUpgradeStatus(event: unknown): number | undefined {
  if (isRecord(event)) {
    if (typeof event.status === "number" && Number.isInteger(event.status)) return event.status
    const message = typeof event.message === "string" ? event.message : ""
    const match = /\bstatus(?:\s+code)?:\s*(\d{3})\b/iu.exec(message)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  return undefined
}

/**
 * Register `x-hh/voice/mint`, `x-hh/voice/close`, and the `voice-mint@1` / `voice-client@1` capabilities on one team's
 * host tables. Returns a cleanup hook to abort pending close timers when the team stops.
 */
export function registerVoiceMint(tables: HostTables, options: VoiceMintRegistrationOptions): { close(): void } {
  const envFile = options.envFile?.trim() ? options.envFile.trim() : undefined
  const endpoints = options.endpoints ?? GPT_LIVE_ENDPOINTS
  const fetchImpl: VoiceFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const openSocket: VoiceOpenSocket = options.openSocket ?? defaultOpenSocket
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = options.now ?? (() => Date.now())
  const maxTerminalRecords = Math.max(1, options.maxClosed ?? VOICE_CLOSED_RETENTION_MAX)
  const closedTtlMs = Math.max(1, options.closedTtlMs ?? VOICE_CLOSED_TTL_MS)
  const { workspaceId: expectedWorkspaceId, roster, log } = options

  const sessions = new Map<string, SessionRecord>()
  const inFlightCloses = new Map<
    string,
    { readonly scope: CallScope; readonly promise: Promise<HostVoiceCloseResult> }
  >()
  const activeTimers = new Set<ReturnType<typeof setTimeout>>()

  const sessionMapKey = (workspaceId: string, sessionKey: string) => `${workspaceId}\0${sessionKey}`

  const setRecord = (key: string, record: SessionRecord) => {
    sessions.delete(key)
    sessions.set(key, record)
  }

  const pruneTerminal = (nowMs: number = now()) => {
    for (const [key, record] of sessions) {
      if (record.kind === "closed" && record.closedAt !== undefined && nowMs - record.closedAt > closedTtlMs) {
        sessions.delete(key)
      }
    }
    let terminalCount = 0
    for (const record of sessions.values()) {
      if (record.kind === "closed" || record.kind === "refused" || record.kind === "unknown") terminalCount += 1
    }
    if (terminalCount <= maxTerminalRecords) return
    for (const [key, record] of sessions) {
      if (record.kind === "closed" || record.kind === "refused" || record.kind === "unknown") {
        sessions.delete(key)
        terminalCount -= 1
        if (terminalCount <= maxTerminalRecords) break
      }
    }
  }

  const logMint = (
    level: "info" | "error",
    workspaceId: string,
    sessionKey: string,
    outcome: string,
    extra: Readonly<Record<string, string | number | undefined>> = {},
  ) => {
    const parts = [
      `workspace=${sanitizeToken(workspaceId)}`,
      `session=${sanitizeToken(sessionKey)}`,
      `outcome=${outcome}`,
    ]
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) parts.push(`${k}=${String(v)}`)
    }
    log[level](`ahp-host: AHP_VOICE_MINT: ${parts.join(" ")}`)
  }

  const logClose = (
    level: "info" | "error",
    workspaceId: string,
    sessionKey: string,
    outcome: string,
    extra: Readonly<Record<string, string | number | undefined>> = {},
  ) => {
    const parts = [
      `workspace=${sanitizeToken(workspaceId)}`,
      `session=${sanitizeToken(sessionKey)}`,
      `outcome=${outcome}`,
    ]
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) parts.push(`${k}=${String(v)}`)
    }
    log[level](`ahp-host: AHP_VOICE_CLOSE: ${parts.join(" ")}`)
  }

  type KeyCheck = EnvKeyRead | { readonly ok: false; readonly reason: "undeclared" }
  let lastKeyState: string | undefined

  /**
   * Read `OPENAI_API_KEY` from the declared consumer fleet env file and report startup / state transitions loudly:
   * missing key is never silent (@cto 8634dc29 item 2).
   */
  const checkKeyState = (): KeyCheck => {
    if (envFile === undefined) {
      const state = "missing:undeclared"
      if (state !== lastKeyState) {
        lastKeyState = state
        log.error(
          "ahp-host: AHP_VOICE_MINT_OFF: no voice env file declared (--voice-env-file); voice-mint is off (voice-mint@1 not advertised)",
        )
      }
      return { ok: false, reason: "undeclared" }
    }
    const read = readEnvKeyFromFile(envFile, OPENAI_API_KEY_NAME)
    const state = read.ok ? "present" : `missing:${read.reason}`
    if (state !== lastKeyState) {
      lastKeyState = state
      if (read.ok) {
        log.info(
          `ahp-host: AHP_VOICE_MINT_READY: ${envFile} holds ${OPENAI_API_KEY_NAME}; voice-mint is on (voice-mint@1, voice-client@1)`,
        )
      } else {
        log.error(
          `ahp-host: AHP_VOICE_MINT_OFF: ${envFile} has no ${OPENAI_API_KEY_NAME} (${read.reason}); voice-mint is off (voice-mint@1 not advertised)`,
        )
      }
    }
    return read
  }

  // Startup check: report loudly right away if the declared file or key is absent.
  checkKeyState()

  const hasKey = () => checkKeyState().ok

  tables.capability({ capability: VOICE_MINT_CAPABILITY, enabled: hasKey })
  tables.capability({ capability: VOICE_CLIENT_CAPABILITY, enabled: hasKey })

  async function mintWithOpenAi(
    key: string,
    request: ParsedMintRequest,
  ): Promise<{
    readonly result: HostVoiceMintResult
    readonly logExtra: Readonly<Record<string, string | number | undefined>>
  }> {
    let status: number | undefined
    try {
      const response = await fetchImpl(endpoints.api, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          session: {
            model: request.model,
            instructions: request.instructions,
            audio: { output: { voice: request.voice } },
            delegation:
              request.delegation === "client"
                ? { type: "client" }
                : {
                    type: "responses",
                    responses: {
                      model: "gpt-6-luna",
                      instructions:
                        "Use the tools the Hightea browser offers for work in the current tab. Use delegate_work for other work. Report refusals and pending work accurately.",
                      parallel_tool_calls: false,
                    },
                  },
          },
          transport: { type: "webrtc", sdp: request.offerSdp },
        }),
      })
      status = response.status
      if (!response.ok) {
        if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
          const cause = await providerRefusal(response)
          return {
            result: {
              kind: "refused",
              code: "VOICE_PROVIDER_REJECTED",
              reason: `GPT-Live declined the voice session (HTTP ${status}).`,
              provider: "openai",
              httpStatus: status,
            },
            logExtra: { code: "VOICE_PROVIDER_REJECTED", status, cause },
          }
        }
        await response.body?.cancel().catch(() => undefined)
        return {
          result: {
            kind: "unknown",
            reason: `GPT-Live did not confirm whether the voice session started (HTTP ${status}).`,
            provider: "openai",
            httpStatus: status,
            step: "start-session",
          },
          logExtra: { status, reason_code: "provider-http-error" },
        }
      }
      const raw: unknown = await response.json()
      if (
        !isRecord(raw) ||
        !isRecord(raw.session) ||
        !isNonEmptyString(raw.session.id) ||
        !isRecord(raw.transport) ||
        raw.transport.type !== "webrtc" ||
        !isNonEmptyString(raw.transport.sdp)
      ) {
        return {
          result: {
            kind: "unknown",
            reason: "GPT-Live did not confirm whether the voice session started.",
            provider: "openai",
            httpStatus: status,
            step: "start-session",
          },
          logExtra: { status, reason_code: "invalid-provider-answer" },
        }
      }
      const expiresAtRaw = raw.session.expires_at
      if (
        expiresAtRaw !== undefined &&
        (typeof expiresAtRaw !== "number" || !Number.isInteger(expiresAtRaw) || expiresAtRaw <= 0)
      ) {
        return {
          result: {
            kind: "unknown",
            reason: "GPT-Live did not confirm whether the voice session started.",
            provider: "openai",
            httpStatus: status,
            step: "start-session",
          },
          logExtra: { status, reason_code: "invalid-provider-expiry" },
        }
      }
      const providerSessionId = raw.session.id
      const answerSdp = raw.transport.sdp
      // Defense in depth: never return any provider field that echoes the API key.
      if (providerSessionId.includes(key) || answerSdp.includes(key)) {
        return {
          result: {
            kind: "unknown",
            reason: "GPT-Live returned an unusable voice session answer.",
            provider: "openai",
            httpStatus: status,
            step: "start-session",
          },
          logExtra: { status, reason_code: "secret-echo-blocked" },
        }
      }
      return {
        result: {
          kind: "minted",
          providerSessionId,
          ...(expiresAtRaw === undefined ? {} : { expiresAt: expiresAtRaw }),
          connect: { kind: "sdp", answerSdp },
        },
        logExtra: { status },
      }
    } catch {
      return {
        result: {
          kind: "unknown",
          reason: `GPT-Live did not confirm whether the voice session started${status === undefined ? "" : ` (HTTP ${status})`}.`,
          provider: "openai",
          ...(status === undefined ? {} : { httpStatus: status }),
          step: "start-session",
        },
        logExtra: { status, reason_code: "transport-failed" },
      }
    }
  }

  function closeWithOpenAi(
    key: string,
    providerSessionId: string,
  ): Promise<{
    readonly result: HostVoiceCloseResult
    readonly logExtra: Readonly<Record<string, string | number | undefined>>
  }> {
    const unconfirmed = (
      reasonCode: string,
      status?: number,
    ): {
      readonly result: HostVoiceCloseResult
      readonly logExtra: Readonly<Record<string, string | number | undefined>>
    } => ({
      result: {
        kind: "unknown",
        reason: `GPT-Live did not confirm that the voice session closed${status === undefined ? "" : ` (HTTP ${status})`}.`,
        provider: "openai",
        step: "close-session",
        ...(status === undefined ? {} : { httpStatus: status }),
      },
      logExtra: { status, reason_code: reasonCode },
    })

    let socket: LinkSocket
    try {
      socket = openSocket(`${endpoints.attach}/${encodeURIComponent(providerSessionId)}/attach`, {
        Authorization: `Bearer ${key}`,
      })
    } catch {
      return Promise.resolve(unconfirmed("socket-open-failed"))
    }

    return new Promise((resolve) => {
      let finished = false
      const timer = setTimeout(() => {
        finish(unconfirmed("timeout"))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      activeTimers.add(timer)

      const finish = (outcome: {
        readonly result: HostVoiceCloseResult
        readonly logExtra: Readonly<Record<string, string | number | undefined>>
      }) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        activeTimers.delete(timer)
        try {
          if (socket.readyState === 0 || socket.readyState === 1) socket.close()
        } catch {
          // silent-fallback-allow: teardown close of already-settled sideband WebSocket
        }
        resolve(outcome)
      }

      socket.addEventListener("open", () => {
        try {
          socket.send(JSON.stringify({ type: "session.close" }))
        } catch {
          finish(unconfirmed("send-failed"))
        }
      })

      socket.addEventListener("error", (event?: unknown) => {
        const status = parseUpgradeStatus(event)
        if (status === 404 || status === 410) {
          finish({ result: { kind: "absent" }, logExtra: { status } })
          return
        }
        finish(unconfirmed("transport-error", status))
      })

      socket.addEventListener("close", () => {
        finish(unconfirmed("closed-before-ack"))
      })

      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return
        let parsed: unknown
        try {
          parsed = JSON.parse(event.data)
        } catch {
          finish(unconfirmed("invalid-json"))
          return
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") return
        if (parsed.type === "error") {
          finish(unconfirmed("provider-error"))
          return
        }
        if (parsed.type !== "session.closed") return
        let seconds: number | undefined
        if (parsed.usage !== undefined) {
          if (!isRecord(parsed.usage)) {
            finish(unconfirmed("invalid-usage"))
            return
          }
          if (parsed.usage.seconds !== undefined) {
            if (
              typeof parsed.usage.seconds !== "number" ||
              !Number.isFinite(parsed.usage.seconds) ||
              parsed.usage.seconds < 0
            ) {
              finish(unconfirmed("invalid-usage"))
              return
            }
            seconds = parsed.usage.seconds
          }
        }
        finish({
          result: seconds === undefined ? { kind: "closed" } : { kind: "closed", providerSeconds: seconds },
          logExtra: seconds === undefined ? {} : { seconds },
        })
      })
    })
  }

  tables.method(VOICE_MINT_METHOD, async (params, ctx): Promise<HostVoiceMintResult> => {
    const parsed = parseMintRequest(params, ctx, expectedWorkspaceId, roster)
    if (!parsed.ok) {
      logMint("error", parsed.workspaceId, parsed.sessionKey, "refused", {
        code: "VOICE_NOT_PERMITTED",
        reason_code: parsed.reasonCode,
      })
      return { kind: "refused", code: "VOICE_NOT_PERMITTED", reason: parsed.reason }
    }
    const { request } = parsed
    const { scope } = request
    const mapKey = sessionMapKey(scope.workspaceId, scope.sessionKey)

    if (request.provider !== "openai") {
      logMint("error", scope.workspaceId, scope.sessionKey, "refused", {
        code: "VOICE_PROVIDER_UNCONFIGURED",
        reason_code: "provider-unsupported",
      })
      return {
        kind: "refused",
        code: "VOICE_PROVIDER_UNCONFIGURED",
        reason: "This host's voice uses OpenAI, not Google.",
        provider: "openai",
      }
    }

    // Condition (c): at most one session per call (`sessionKey`); a second mint for the same call is refused.
    if (sessions.has(mapKey)) {
      logMint("error", scope.workspaceId, scope.sessionKey, "refused", {
        code: "VOICE_NOT_PERMITTED",
        reason_code: "duplicate-call-mint",
      })
      return {
        kind: "refused",
        code: "VOICE_NOT_PERMITTED",
        reason: "A voice session was already minted for this call.",
      }
    }

    // Condition (a): read OPENAI_API_KEY by name from the consumer's declared fleet env file at mint time.
    const keyRead = checkKeyState()
    if (!keyRead.ok) {
      logMint("error", scope.workspaceId, scope.sessionKey, "refused", {
        code: "VOICE_PROVIDER_UNCONFIGURED",
        reason_code: keyRead.reason,
      })
      return {
        kind: "refused",
        code: "VOICE_PROVIDER_UNCONFIGURED",
        reason: "No OpenAI API key is configured in the host's declared voice env file.",
        provider: "openai",
      }
    }

    let settlePending!: () => void
    const pendingPromise = new Promise<void>((resolve) => {
      settlePending = resolve
    })
    sessions.set(mapKey, { kind: "pending", scope, promise: pendingPromise })

    try {
      const { result, logExtra } = await mintWithOpenAi(keyRead.value, request)
      if (result.kind === "minted") {
        setRecord(mapKey, { kind: "active", scope, providerSessionId: result.providerSessionId })
        logMint("info", scope.workspaceId, scope.sessionKey, "minted", logExtra)
      } else if (result.kind === "refused") {
        setRecord(mapKey, { kind: "refused", scope })
        pruneTerminal()
        logMint("error", scope.workspaceId, scope.sessionKey, "refused", logExtra)
      } else {
        setRecord(mapKey, { kind: "unknown", scope })
        pruneTerminal()
        logMint("error", scope.workspaceId, scope.sessionKey, "unknown", logExtra)
      }
      return result
    } finally {
      settlePending()
    }
  })

  tables.method(VOICE_CLOSE_METHOD, async (params, ctx): Promise<HostVoiceCloseResult> => {
    const parsed = parseCloseRequest(params, ctx, expectedWorkspaceId)
    if (!parsed.ok) {
      logClose("error", parsed.workspaceId, parsed.sessionKey, "unknown", {
        reason_code: parsed.reasonCode,
      })
      return { kind: "unknown", reason: "Voice close requires a valid call scope." }
    }
    const { scope } = parsed
    const mapKey = sessionMapKey(scope.workspaceId, scope.sessionKey)

    const existingClose = inFlightCloses.get(mapKey)
    if (existingClose !== undefined) {
      if (!scopesMatch(existingClose.scope, scope)) {
        logClose("error", scope.workspaceId, scope.sessionKey, "unknown", { reason_code: "scope-mismatch" })
        return { kind: "unknown", reason: "Voice close scope does not match the active session." }
      }
      const res = await existingClose.promise
      logClose(res.kind === "unknown" ? "error" : "info", scope.workspaceId, scope.sessionKey, res.kind, {
        reason_code: "concurrent-close",
      })
      return res
    }

    let record = sessions.get(mapKey)
    if (record === undefined) {
      logClose("info", scope.workspaceId, scope.sessionKey, "absent", { reason_code: "not-found" })
      return { kind: "absent" }
    }
    if (!scopesMatch(record.scope, scope)) {
      logClose("error", scope.workspaceId, scope.sessionKey, "unknown", { reason_code: "scope-mismatch" })
      return { kind: "unknown", reason: "Voice close scope does not match the active session." }
    }
    if (record.kind === "pending") {
      await record.promise
      record = sessions.get(mapKey)
      if (record === undefined) {
        logClose("info", scope.workspaceId, scope.sessionKey, "absent", { reason_code: "not-found" })
        return { kind: "absent" }
      }
    }
    if (record.kind !== "active") {
      // #45119 (@cto/hightea 66a42776): a retry close for a session this host minted and already closed confirms
      // idempotently within the bounded retention window (carrying recorded providerSeconds when present), instead of
      // answering "absent" (which left the server's budget hold unconfirmed all day). Keys never minted stay "absent".
      if (record.kind === "closed" && record.minted === true) {
        const nowMs = now()
        pruneTerminal(nowMs)
        const expired = record.closedAt !== undefined && nowMs - record.closedAt > closedTtlMs
        if (!expired) {
          const res: HostVoiceCloseResult =
            record.providerSeconds === undefined
              ? { kind: "closed" }
              : { kind: "closed", providerSeconds: record.providerSeconds }
          logClose("info", scope.workspaceId, scope.sessionKey, "closed", {
            reason_code: "already-closed",
            ...(record.providerSeconds === undefined ? {} : { seconds: record.providerSeconds }),
          })
          return res
        }
        sessions.delete(mapKey)
        logClose("info", scope.workspaceId, scope.sessionKey, "absent", { reason_code: "expired" })
        return { kind: "absent" }
      }
      if (record.kind !== "closed") {
        setRecord(mapKey, { kind: "closed", scope })
        pruneTerminal()
      }
      logClose("info", scope.workspaceId, scope.sessionKey, "absent", { reason_code: "already-ended" })
      return { kind: "absent" }
    }

    const keyRead = checkKeyState()
    if (!keyRead.ok) {
      logClose("error", scope.workspaceId, scope.sessionKey, "unknown", { reason_code: keyRead.reason })
      return {
        kind: "unknown",
        reason: "Could not read the OpenAI API key to close the voice session.",
        step: "read-key",
        provider: "openai",
      }
    }

    const providerSessionId = record.providerSessionId
    const closePromise = (async (): Promise<HostVoiceCloseResult> => {
      const { result: answered, logExtra } = await closeWithOpenAi(keyRead.value, providerSessionId)
      // #43329 / #45119: provider 404/410 for a session this host minted means nothing is running and nothing more can
      // be billed — confirm closed with no usage figure (Room DO settles from serverMeasure, never unconfirmed).
      const result: HostVoiceCloseResult = answered.kind === "absent" ? { kind: "closed" } : answered
      if (result.kind === "closed") {
        const closedAt = Math.max(0, Math.floor(now()))
        setRecord(mapKey, {
          kind: "closed",
          scope,
          minted: true,
          closedAt,
          ...(result.providerSeconds === undefined ? {} : { providerSeconds: result.providerSeconds }),
        })
        pruneTerminal(closedAt)
        logClose("info", scope.workspaceId, scope.sessionKey, "closed", {
          ...logExtra,
          ...(answered.kind === "absent" ? { reason_code: "provider-gone" } : {}),
        })
      } else {
        logClose("error", scope.workspaceId, scope.sessionKey, "unknown", logExtra)
      }
      return result
    })()

    inFlightCloses.set(mapKey, { scope, promise: closePromise })
    try {
      return await closePromise
    } finally {
      inFlightCloses.delete(mapKey)
    }
  })

  tables.method(RETIRED_VOICE_MINT_METHOD, () => {
    throw new HostRefusal(
      "METHOD_RETIRED",
      `${RETIRED_VOICE_MINT_METHOD} is ahpd's name; this host answers ${VOICE_MINT_METHOD}`,
    )
  })
  tables.method(RETIRED_VOICE_CLOSE_METHOD, () => {
    throw new HostRefusal(
      "METHOD_RETIRED",
      `${RETIRED_VOICE_CLOSE_METHOD} is ahpd's name; this host answers ${VOICE_CLOSE_METHOD}`,
    )
  })

  return {
    close() {
      for (const timer of activeTimers) clearTimeout(timer)
      activeTimers.clear()
    },
  }
}

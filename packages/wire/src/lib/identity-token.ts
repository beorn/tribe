/**
 * The launch's identity token (25074 3b). A managed launch carries it, and `register` forwards it as `idToken`; the
 * daemon's composing-layer verifier alone decides what it proves. A client reads its claims only unverified, to name
 * its own launch and actor (readUnverifiedTokenClaims below). An unset or empty variable is a launch without a token;
 * a managed daemon refuses an explicit persona name, while a standalone daemon may serve it as claimed. The variable's
 * name is defined once, in the hab-session-env leaf (25074 S2c, @cto c04ba94d).
 */
import { readCredentialFile } from "./credential-file.ts"
import { HAB_ID_TOKEN_ENV, HAB_ID_TOKEN_FILE_ENV } from "./hab-session-env.ts"

export { HAB_ID_TOKEN_ENV, HAB_ID_TOKEN_FILE_ENV }

export const MANAGED_INBOX_TOKEN_REQUIRED =
  `a managed inbox request requires this launch's identity token (${HAB_ID_TOKEN_ENV}), which a hab seat carries; ` +
  "use --session for an explicit operator target"

/**
 * One reader for the launch's identity token (27314 B1, @cto c13452cd): the `_FILE` path first, then — during the
 * accept-both step — the legacy value. Every reader routes through this one function, so the cutover is one edit.
 */
export function readIdentityTokenFromEnvironment(env: Readonly<NodeJS.ProcessEnv>): string | null {
  const fromFile = readCredentialFile(env[HAB_ID_TOKEN_FILE_ENV])
  if (fromFile !== null) return fromFile
  const raw = env[HAB_ID_TOKEN_ENV]
  return raw === undefined || raw.length === 0 ? null : raw
}

/**
 * What a token names, read BEFORE anything verifies it (25074 3d-1, @cto 082a4259 (c)): its launch (`sid`) and its
 * actor (`act.sub`, with `act.kind` "service" for a hab service). Verification has one home, the daemon; this read
 * checks only presence and shape, so a malformed token fails here, by name, instead of as a daemon refusal nobody can
 * read.
 *
 * The generation opt-in reads a required safe-integer gen from the same payload, with value-free failures for
 * diagnostic attribution. One-argument callers keep their existing sid/actor read and ignore gen.
 */
const MAX_ACT_DEPTH = 8

/** #45113 (RFC 8693 §4.1): recursive unverified `act` claim chain (outer acts now, earlier actors nest in `act`). */
export type UnverifiedActClaim = Readonly<{
  sub: string
  kind?: "service" | "participant"
  act?: UnverifiedActClaim
}>

function parseUnverifiedAct(value: unknown, depth = 0): UnverifiedActClaim {
  if (depth >= MAX_ACT_DEPTH) {
    throw new Error(`${HAB_ID_TOKEN_ENV} is malformed: claim act exceeds maximum depth ${MAX_ACT_DEPTH}; relaunch the seat through hab`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${HAB_ID_TOKEN_ENV} is malformed: nested act must be an object with non-empty sub; relaunch the seat through hab`)
  }
  const fields = value as { readonly sub?: unknown; readonly kind?: unknown; readonly act?: unknown }
  if (typeof fields.sub !== "string" || fields.sub.length === 0) {
    throw new Error(`${HAB_ID_TOKEN_ENV} is malformed: nested act must be an object with non-empty sub; relaunch the seat through hab`)
  }
  const kind = fields.kind === "service" || fields.kind === "participant" ? fields.kind : undefined
  const nested = fields.act === undefined ? undefined : parseUnverifiedAct(fields.act, depth + 1)
  return {
    sub: fields.sub,
    ...(kind === undefined ? {} : { kind }),
    ...(nested === undefined ? {} : { act: nested }),
  }
}

export type UnverifiedTokenClaims = Readonly<{
  sid: string
  actor: string
  sub?: string
  act?: UnverifiedActClaim
  kind?: "service"
}>

export function readUnverifiedTokenClaims(
  token: string,
  options: Readonly<{ generation: true }>,
): UnverifiedTokenClaims & Readonly<{ gen: number }>
export function readUnverifiedTokenClaims(token: string): UnverifiedTokenClaims
export function readUnverifiedTokenClaims(
  token: string,
  options?: Readonly<{ generation: true }>,
): UnverifiedTokenClaims & Readonly<{ gen?: number }> {
  const payload = token.split(".")[1]
  let claims: {
    readonly sid?: unknown
    readonly sub?: unknown
    readonly gen?: unknown
    readonly act?: { readonly sub?: unknown; readonly kind?: unknown; readonly act?: unknown }
  }
  try {
    if (payload === undefined) throw new Error("it is not a three-part JWT")
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as typeof claims
  } catch (error) {
    // The diagnostic opt-in must not quote a JSON parser's token/claim bytes.
    // Keep the existing one-argument failure text unchanged.
    const problem =
      options?.generation === true
        ? "it has no readable JSON claims payload"
        : error instanceof Error
          ? error.message
          : String(error)
    throw new Error(`${HAB_ID_TOKEN_ENV} is malformed: ${problem}; relaunch the seat through hab`)
  }
  if (options?.generation === true && (claims === null || typeof claims !== "object" || Array.isArray(claims))) {
    throw new Error(
      `${HAB_ID_TOKEN_ENV} is malformed: its claims payload is not an object; relaunch the seat through hab`,
    )
  }
  const sid = claims.sid
  const actor = claims.act?.sub
  if (typeof sid !== "string" || sid.length === 0 || typeof actor !== "string" || actor.length === 0) {
    throw new Error(`${HAB_ID_TOKEN_ENV} is malformed: it names no sid or no act.sub; relaunch the seat through hab`)
  }
  const sub = typeof claims.sub === "string" && claims.sub.length > 0 ? claims.sub : undefined
  const nestedAct = claims.act?.act === undefined ? undefined : parseUnverifiedAct(claims.act)
  const base: UnverifiedTokenClaims = {
    sid,
    actor,
    ...(sub === undefined ? {} : { sub }),
    ...(nestedAct === undefined ? {} : { act: nestedAct }),
    ...(claims.act?.kind === "service" ? { kind: "service" as const } : {}),
  }
  if (options?.generation === true) {
    const gen = claims.gen
    if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 0) {
      throw new Error(
        `${HAB_ID_TOKEN_ENV} is malformed: claim gen requires a non-negative safe integer; relaunch the seat through hab`,
      )
    }
    return { ...base, gen }
  }
  return base
}

/**
 * This process's own launch id: its identity token's sid (25074 3d-1). TRIBE_LAUNCH_ID is never read: for a hab seat
 * it held the same value, and after 3d-2 no launcher sets it. Null means no token, a process outside any hab launch.
 */
export function readLaunchIdFromToken(env: Readonly<NodeJS.ProcessEnv>): string | null {
  const token = readIdentityTokenFromEnvironment(env)
  return token === null ? null : readUnverifiedTokenClaims(token).sid
}

/**
 * The same read for a long-running process (the adapter, ag's controller and roster; review of 4c7f239adf, note 2). A
 * malformed token is returned as `malformedToken` rather than thrown: the process names it and runs on, the token still
 * decides nothing, and the daemon's verifier judges it when it is presented. A one-shot uses readLaunchIdFromToken and
 * fails by name instead.
 */
export function readTokenLaunch(
  env: Readonly<NodeJS.ProcessEnv>,
): Readonly<{ launchId: string | null; malformedToken: string | null }> {
  const token = readIdentityTokenFromEnvironment(env)
  if (token === null) return { launchId: null, malformedToken: null }
  try {
    return { launchId: readUnverifiedTokenClaims(token).sid, malformedToken: null }
  } catch (error) {
    return { launchId: null, malformedToken: error instanceof Error ? error.message : String(error) }
  }
}

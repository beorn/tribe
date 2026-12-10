/**
 * 33946: registrations this daemon REFUSED, with when and why. Health must go red on these. On 2026-11-12 a reboot
 * left seats unable to re-register (80 NameConflict refusals in 3 min) while `tribe health` answered healthy: a
 * refused transport leaves no live session for the mailbox-authority check to read. Cleared by that transport's next
 * successful register; expired by TTL so a one-off refusal cannot hold the rail red for ever.
 *
 * #38997 (@cto ddc5f634 / c8ac5657): a token from ANOTHER habitat (verifier rule `aud-is-own-habitat`) is not this
 * habitat's member failing to register. It is kept apart from the member's own entry and names the foreign habitat,
 * so a fixture habitat dialling the live daemon never reads as "registration refused for habmod". `rule` is an open
 * string a verifier plugin defines; the daemon branches only on this one value, and a verdict without it keys by member.
 */

/** The one verifier rule the daemon reads: the token was minted by and for a different habitat. */
export const FOREIGN_HABITAT_RULE = "aud-is-own-habitat"

type Refusal = {
  readonly name: string
  readonly kind: string
  readonly at: number
  readonly pid: number
  readonly launchId: string | null
  readonly missingCredential: boolean
  readonly foreignReason: string | null
  /** Register attempts refused for this name since it last succeeded (#39476): one is a one-off, several in seconds
   *  is a transport replaying, and the page has to be able to say which. */
  readonly attempts: number
  /** When this run of refusals began: the first refusal since the name last registered (#42100). */
  readonly since: number
  /** When a repeating refusal of this name was last logged, if ever: see {@link RegistrationRefusals.sayDue}. */
  readonly saidAt: number | undefined
}

/** #42100 (@cto 18d07792): how often a refusal its claimant keeps retrying is logged again while it lasts. */
export const DUPLICATE_STILL_SAID_EVERY_MS = 10 * 60_000

export type RegistrationRefusals = {
  note(
    name: string,
    kind: string,
    identity: { readonly pid: number; readonly launchId: string | null },
    detail?: { readonly rule?: string; readonly reason?: string },
  ): void
  /** A successful register under `name` clears that member's own refusal and returns it; another habitat's expires by
   *  TTL only. */
  registered(name: string): Readonly<{ kind: string; attempts: number; since: number }> | undefined
  /** This name's current run of refusals, if one is open: how many, and since when (#42100). `foreign` reads a
   *  foreign-habitat refusal kept apart from the member's own (#38997), e.g. probe attempts. */
  episode(name: string, foreign?: boolean): Readonly<{ attempts: number; since: number }> | undefined
  /** Whether a refusal of `name` that keeps repeating is due a log line now: its first, then one every `everyMs`
   *  (#42100). A true answer marks it said. Call before {@link note} so the first refusal of a run reads as due. */
  sayDue(name: string, now: number, everyMs: number): boolean
  unresolved(
    now: number,
    live: ReadonlyArray<{ readonly name: string; readonly pid: number; readonly launchId: string | null }>,
    verifiedPrimary: (name: string) => number | undefined,
  ): { issues: string[]; notes: string[] }
}

export function createRegistrationRefusals(ttlMs: number): RegistrationRefusals {
  const refusals = new Map<string, Refusal>()
  return {
    note(name, kind, identity, detail) {
      if (!name || name.startsWith("pending-") || name === "(no name)") return
      const foreign = detail?.rule === FOREIGN_HABITAT_RULE
      const key = foreign ? `foreign-habitat\u0000${name}` : name
      const previous = refusals.get(key)
      refusals.set(key, {
        name,
        kind,
        at: Date.now(),
        pid: identity.pid,
        launchId: identity.launchId,
        missingCredential:
          kind === "identity-token-missing" && detail?.reason === "missing" && (previous?.missingCredential ?? true),
        foreignReason: foreign ? (detail?.reason ?? "no reason given") : null,
        attempts: (previous?.attempts ?? 0) + 1,
        since: previous?.since ?? Date.now(),
        // A run's first refusal is always said (sayDue answers true with no run open), so it starts marked said.
        saidAt: previous === undefined ? Date.now() : previous.saidAt,
      })
    },
    registered(name) {
      const cleared = refusals.get(name)
      refusals.delete(name)
      return cleared === undefined
        ? undefined
        : { kind: cleared.kind, attempts: cleared.attempts, since: cleared.since }
    },
    episode(name, foreign = false) {
      const key = foreign ? `foreign-habitat\u0000${name}` : name
      const open = refusals.get(key)
      return open === undefined ? undefined : { attempts: open.attempts, since: open.since }
    },
    sayDue(name, now, everyMs) {
      const open = refusals.get(name)
      if (open === undefined) return true
      if (open.saidAt !== undefined && now - open.saidAt < everyMs) return false
      refusals.set(name, { ...open, saidAt: now })
      return true
    },
    /**
     * Refusals still unresolved because the REFUSED transport never got in. A live holder under the same name is
     * not resolution: in the 2026-11-12 incident the holder was each seat's own `ag code` process, so "some live
     * transport holds the name" was exactly the wedge. Resolution is the refused identity registering, or the TTL.
     */
    unresolved(now, live, verifiedPrimary) {
      const issues: string[] = []
      const notes: string[] = []
      for (const [key, refusal] of refusals) {
        const refusedTransportGotIn = live.some(
          (session) =>
            session.name === refusal.name &&
            (session.pid === refusal.pid || (refusal.launchId !== null && session.launchId === refusal.launchId)),
        )
        if (refusedTransportGotIn || now - refusal.at >= ttlMs) {
          refusals.delete(key)
          continue
        }
        const primaryPid =
          refusal.missingCredential && refusal.launchId === null ? verifiedPrimary(refusal.name) : undefined
        if (primaryPid !== undefined) {
          notes.push(
            `${refusal.attempts} refused tokenless registrations for ${refusal.name} since ${new Date(refusal.since).toISOString()}, latest ${new Date(refusal.at).toISOString()}; primary ${primaryPid} verified`,
          )
          continue
        }
        const age = `${Math.max(1, Math.round((now - refusal.at) / 1000))}s ago`
        // 39476: the page must name the transport it refused. It used to say only "the refused transport is still
        // not registered", so a moved seat's replay read as a second seat and nobody could find it: @chief paged on
        // 2026-11-29 on `NameConflict ... pid=2443308`, a pid that belongs to the LIVE holder, not the registrant.
        const serving = live.filter((session) => session.name === refusal.name).map((session) => session.pid)
        const what = [
          `refused pid ${refusal.pid}`,
          ...(refusal.launchId === null ? [] : [`launch ${refusal.launchId}`]),
          refusal.attempts === 1 ? "1 attempt" : `${refusal.attempts} attempts`,
        ].join(", ")
        const served =
          serving.length === 0
            ? "no live transport holds the name"
            : `the name is served now by pid ${serving.join(",")}, so the refusal is a second transport, not the seat going dark`
        issues.push(
          refusal.foreignReason === null
            ? `registration refused for ${refusal.name} (${refusal.kind}) ${age}: ${what}; ${served}; the refused transport is still not registered`
            : `another habitat's token claiming ${refusal.name} was refused (${refusal.kind}) ${age}: ${refusal.foreignReason}; this habitat's ${refusal.name} is unaffected`,
        )
      }
      return { issues: issues.sort(), notes: notes.sort() }
    },
  }
}

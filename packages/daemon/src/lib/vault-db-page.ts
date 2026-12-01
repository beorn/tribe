/**
 * The one alert observation for a refused recall vault (25149, @cto 405805a7; #31086 cutover to Hab log rules).
 *
 * The bus outranks the vault: when `--vault-db` names no file, the daemon boots anyway and emits a canonical
 * `firing` observation on stdout (`wire`, `vault-db`, `missing`) for Hab's alert-rule evaluator to route to `@chief`.
 * A boot that finds the file emits a canonical `resolved` observation (idempotent no-op when no alert stands).
 */

import type { IncidentIdentity } from "tribe-wire"
import { formatAlertObservationLine } from "tribe-wire/lib/alert-observation"
import type { TribeContext } from "./context.ts"

export const VAULT_DB_INCIDENT: IncidentIdentity = { emitter: "wire", subject: "vault-db", condition: "missing" }

export function pageVaultDbRefusal(
  _ctx: TribeContext,
  refusal: { readonly path: string; readonly reason: string } | null,
): void {
  if (refusal) {
    process.stdout.write(
      formatAlertObservationLine({
        emitter: VAULT_DB_INCIDENT.emitter,
        subject: VAULT_DB_INCIDENT.subject,
        condition: VAULT_DB_INCIDENT.condition,
        state: "firing",
        owner: "@chief",
        summary: `vault-db refused: ${refusal.reason}`,
        extra: { path: refusal.path, reason: refusal.reason },
      }),
    )
    return
  }
  process.stdout.write(
    formatAlertObservationLine({
      emitter: VAULT_DB_INCIDENT.emitter,
      subject: VAULT_DB_INCIDENT.subject,
      condition: VAULT_DB_INCIDENT.condition,
      state: "resolved",
      owner: "@chief",
      summary: "vault-db present",
    }),
  )
}

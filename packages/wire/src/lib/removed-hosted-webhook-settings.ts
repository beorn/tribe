/**
 * #45661 (@cto 653bf292, applying 0218afaf): the hosted webhook wake is gone; Hab's route is the only way to wake a
 * hosted agent. A leftover setting that names the removed wake is refused at launch, by name, never ignored.
 */
export const REMOVED_HOSTED_WEBHOOK_SETTINGS = [
  "TRIBE_HOSTED_WEBHOOK_URL",
  "TRIBE_HOSTED_WEBHOOK_SECRET_FILE",
] as const

export function refuseRemovedHostedWebhookSettings(env: NodeJS.ProcessEnv): void {
  for (const name of REMOVED_HOSTED_WEBHOOK_SETTINGS) {
    const value = env[name]
    if (value === undefined || value.trim() === "") continue
    throw new Error(
      `tribe hosted webhook wake removed (#45661): ${name} is set; remove it. Hab's route is the only way to wake a hosted agent`,
    )
  }
}

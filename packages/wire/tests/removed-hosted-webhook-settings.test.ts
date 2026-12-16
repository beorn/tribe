/**
 * @failure #45661: the hosted webhook wake was removed, but a leftover TRIBE_HOSTED_WEBHOOK_URL/_SECRET_FILE could be
 *   ignored at launch, leaving a seat that looks configured for a route that no longer exists.
 * @level unit
 * @consumer stdio-adapter launch, which calls refuseRemovedHostedWebhookSettings(process.env).
 * @testonly none
 */
import { expect, test } from "vitest"
import {
  refuseRemovedHostedWebhookSettings,
  REMOVED_HOSTED_WEBHOOK_SETTINGS,
} from "../src/lib/removed-hosted-webhook-settings.ts"

test("neither removed setting: launch continues", () => {
  expect(() => refuseRemovedHostedWebhookSettings({})).not.toThrow()
  expect(() => refuseRemovedHostedWebhookSettings({ TRIBE_HOSTED_WEBHOOK_URL: "", TRIBE_HOSTED_WEBHOOK_SECRET_FILE: "  " })).not.toThrow()
})

test.each(REMOVED_HOSTED_WEBHOOK_SETTINGS)("a leftover %s refuses by name at launch", (name) => {
  expect(() => refuseRemovedHostedWebhookSettings({ [name]: "leftover" })).toThrow(name)
  expect(() => refuseRemovedHostedWebhookSettings({ [name]: "leftover" })).toThrow(/remove it/u)
  expect(() => refuseRemovedHostedWebhookSettings({ [name]: "leftover" })).toThrow(/Hab's route is the only way/u)
})

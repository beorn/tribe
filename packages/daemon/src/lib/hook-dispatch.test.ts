/**
 * @failure An old settings line that still calls the retired per-prompt hook blocks or fails every prompt, or its text
 *          reaches the agent before each of them.
 * @level l4 — the real hook entry point in a process of its own.
 * @consumer People whose Claude Code settings still name `tribe hook prompt`.
 * @testonly none
 */
import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import { text } from "node:stream/consumers"
import { expect, test } from "vitest"

test("the retired per-prompt hook lets a long prompt through and speaks to the person only", async () => {
  const daemon = resolve(import.meta.dirname, "../daemon.ts")
  const hook = spawn(process.execPath, [daemon, "hook", "prompt", "--vault-db", "/gone/index.db"])
  const refused: Error[] = []
  hook.stdin.on("error", (error) => refused.push(error))
  hook.stdin.end(JSON.stringify({ prompt: "x".repeat(1_000_000) }))

  const [out, err, [status]] = await Promise.all([text(hook.stdout), text(hook.stderr), once(hook, "close")])

  expect([status, err, refused]).toEqual([0, "", []])
  const systemMessage = "This Tribe hook is retired. Run tribe install to remove it."
  expect(JSON.parse(out)).toEqual({ systemMessage })
})

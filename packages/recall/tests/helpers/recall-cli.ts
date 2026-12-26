import { fileURLToPath } from "node:url"

/** The command as it is typed, in a process of its own. */
export async function runRecallCli(argv: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), ...argv], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

# tribe-injection-envelope

Tribe's hooks used to put notes in front of an agent's prompt, framed by this
package. None does any more: the search before each prompt was removed on
Dec 26, 2026, and the code that framed its notes went with it. Two parts are
left.

## Reading old conversations

`parseInjectedContext(text)` finds the framed notes in a saved turn and
returns each one's `source`, `mode` and items.
`hasInjectedContextFrom(text, source)` says whether there is one from that
source. Ag's chat shows old conversations with both. They read three shapes:

- `<injected_context source="…" mode="…">` with `<item …>` inside, the last one
- the same frame around `<recall-memory>` and `<vault-notice>`
- `<recall-memory>` with `<snippet …>`, or `<vault-notice>`, without a frame

```ts
import { parseInjectedContext } from "tribe-injection-envelope"

for (const { source, items } of parseInjectedContext(turnText)) {
  console.log(
    source,
    items.map((item) => item.title),
  )
}
```

## The hooks' log

`src/debug.ts` writes what `tribe hook <event>` reports to
`~/.local/share/bearly/injection.jsonl`, or to the file that
`INJECTION_DEBUG_LOG` or `LOGGILY_FILE` names. The lines go nowhere else,
because Claude Code can put what a hook prints in front of the agent. Only a
file that can't be locked, measured or replaced is named on stderr. The log
keeps the current file and the one before it, at most 32 MiB each.

Each line is a JSON object with `ts`, `pid`, `namespace`, `msg` and what the
hook adds:

```bash
tail -f ~/.local/share/bearly/injection.jsonl | jq 'select(.namespace == "recall:hook:session-start")'
```

## Before you put something in front of a prompt again

On Apr 21, 2026 an agent took such a note for the person's own words and wrote
files because of it. In our host repository `tools/lint-injection-emitters.ts`
refuses TypeScript outside this package that adds one through
`hookSpecificOutput.additionalContext`. The framing, the sanitizer and the
check on the agent's tool calls are in Git's history before Dec 26, 2026.

---
name: orca
description: Use the orca CLI from bash - the system prompt (orca prompt add), the chat's model, effort, fast mode, runner, compaction, conversations, bubbles, plugins (list, install, enable, configure), MCP servers, accounts, spans, cleanup
---
Common tasks and their command. Run it with bash as written; for these there is nothing else to look up.

| Task | Command |
| --- | --- |
| Refresh or reload plugins | `orca reload` |
| After changing an installed plugin | `orca plugin update <name> --yes && orca reload` |
| Install a plugin the user asked for | `orca plugin enable <name> --from <folder> --yes && orca reload` |
| Turn a plugin on or off (when asked) | `orca plugin enable <name>` or `orca plugin disable <name>`, then `orca reload` |
| List plugins and whether each is on | `orca plugin list --json` (one plugin: `orca plugin show <name>`) |
| Read or change a plugin's settings | `orca plugin config <name>` (`--set <key> <JSON>`, `--unset <key>`) |
| Run a plugin's own command (when asked) | `orca <plugin> <command> [args] [--yes]` (`orca tasks close 3`), the same as `/<plugin> <command>` |
| List models | `orca model list [text]` |
| Show the model, effort or fast mode | `orca model`, `orca effort`, `orca fast` (the current one is marked `*`) |
| Change them (when asked) | `orca model <id>`, `orca effort <level>`, `orca fast on` |
| Keep a preference for every agent | `orca prompt add "<line>"` (`orca prompt show` prints the file) |
| Where the time went | `orca spans` (`--json`) |
| Tokens, TTFT, cache hits, round trips of every chat | `~/.orca/traces.jsonl` (`orca traces path`); fields and jq/DuckDB queries: `skill({name: "orca/traces"})` |
| List conversations, bubbles, accounts | `orca list`, `orca bubbles`, `orca accounts` |
| MCP servers | `orca mcp` (`orca mcp test [name]`) |
| Leftover storage | `orca clean --preview` |
| Sync bubbles with the server (when asked) | `orca sync` (`--yes` only to approve pulled plugins); `orca sync off <bubble>`, `orca bubble join <name|id>` |
| Message another chat (when asked) | `orca msg "text" --conversation <id>` |
| Anything else, or a command's exact flags | `orca skill`: the full guide of the installed version (if it fails: `orca help`, `orca plugin help`) |

Rules:

- Commands act on your own conversation, `$ORCA_CONVERSATION` (set in your bash). `--conversation <id>` names
  another one, on every command with a conversation or bubble scope; for `orca plugin` commands it means that
  conversation's bubble. `--bubble <id>` names a bubble; `--global` only when the user asks for a global change.
  `orca plugin update`, `new` and `check` take no scope (an installed plugin is one copy for every bubble).
- A rejected flag or argument exits 2 and says why on stderr, before the usage. Read that line; do not guess again.
- `--yes` only for an install or update the user requested; then verify with `orca plugin list --json`.
- After changing an installed plugin use `update`, not `enable`, then `orca reload` so the running chat loads it.
  `orca reload` is allowed on your own conversation: it restarts the chat's plugin host (the one process that runs
  plugin code) at once, even during your turn; the daemon, transcript, queued inbox, memory and running agents stay.
  A plugin call in flight answers "plugin host stopped ...; retry". New prompt lines and tool specs reach agents at
  their next session or turn.
- Never run `delete`, `stop`, `kill`, `daemon stop`, `clean`, `pull`, `login`, `logout`, `trust` or `untrust` unless
  the user asked for exactly that (`reload` is not on this list).
- The TUI's slash commands that change something (`/model`, `/effort`, `/fast`, `/mux`, `/compact`, ...) are orca
  commands too, with the same code; run them only when the user asks for that change.
- There is one default model, the chat's; every agent follows it. A single agent gets another model or effort only
  through `subagent` spawn's `model`/`effort`, when the user asks for it. `orca model list` prints the models of the
  signed-in accounts (at most 40 per account; `text` filters) and changes nothing; `orca model <id>` refuses an id no
  account offers with exit code 2.
- Compaction: the orchestrator (only it) compacts in the background from 25% of the window. When the user asks, change
  that in `~/.orca/config.toml`: `[[compaction.overrides]]` with `model` (exact id, with any `external:`/`ollama:`
  prefix), `trigger` (0.05-0.9) and optional `account` (`<provider>:<name>`, while selected). Low values wait for ~16k
  message tokens; high ones can block the chat on small windows. One bad entry disables all, with a notice.
- Bubbles: `orca bubble rename <name|id> <new name>`, `orca bubble merge` and `orca bubble <name|id> --dir <folder>`
  change them, only when the user asks; `orca bubble remove` only on an explicit request (`--everywhere` also deletes it
  on the sync server and the user's other devices).
- Sync: `orca sync` pushes and pulls every bubble and `~/.orca/system-prompt.md` with the user's sync server and lists
  only bubbles that changed; pulled plugin code is installed only after the user confirms (the prompt lists each
  plugin and any git repos it pins; nothing is fetched before that, and without `--yes` a non-interactive run never
  clones). Run `orca sync`, `orca sync off|on <bubble|user>`, `orca sync plugins off|on <name>` or
  `orca bubble join <name|id>` (link a chat to a pulled bubble) only when the user asks; never `orca sync setup` or
  `logout`. The server lives in `server/` of the orca repository (`server/README.md`).
- Your system prompt is orca's built-in prompt, then the user's `~/.orca/system-prompt.md` (orca creates it with one
  comment line and never overwrites it; `orca prompt path` prints its path), then the bubble's behavior lines (rules
  for this bubble only), then plugin prompt lines. Agents use an `orca prompt add` line from their next request.
- To write or change a plugin, load the `orca-plugin` skill.

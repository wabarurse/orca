---
name: orca
description: Use the orca CLI from bash - the system prompt (orca prompt add), the chat's model, effort, fast mode, runner, compaction, conversations, bubbles, plugins (list, install, enable, configure), MCP servers, accounts, spans, cleanup
---
Run `orca skill` and follow the guide it prints. It comes from the installed orca, so it matches the commands this
version has. If it fails, start with `orca help` and `orca plugin help`.

What to keep in mind beyond that guide:

- Your own conversation is `$ORCA_CONVERSATION`; pass it with `--conversation` rather than relying on the folder.
- Plugin commands default to this conversation's bubble; `--global` only when the user asks for a global change.
- `--yes` only for an install or update the user requested; then verify with `orca plugin list --json`.
- After changing an installed plugin run `orca plugin update <name> --yes` (not `enable`), then `orca reload` so the
  running chat loads it. Run `orca reload` too when the user asks to refresh or reload plugins. It is allowed on your
  own conversation: it restarts the chat's plugin host (the one process that runs plugin code) at once, even during
  your turn; the daemon, transcript, queued inbox, memory and running agents stay. A plugin call in flight answers
  "plugin host stopped ...; retry". New prompt lines and tool specs reach agents at their next session or turn.
- A plugin's commands run from the shell too: `orca <plugin> <command> [args] [--conversation id] [--yes]`
  (`orca tasks close 3`), the same request as `/<plugin> <command>` in the TUI.
- Never run `delete`, `stop`, `kill`, `daemon stop`, `clean`, `pull` or `login` unless the user asked for exactly that
  (`reload` is not on this list).
- The TUI's slash commands that change something (`/model`, `/effort`, `/fast`, `/mux`, `/compact`, ...) are orca
  commands too, with the same code; run them only when the user asks for that change.
- There is one default model, the chat's (`orca model`, `orca effort`, `orca fast`); every agent follows it. A single
  agent gets another model or effort only through `subagent` spawn's `model`/`effort`, when the user asks for it.
  `orca model list [text]` prints the models of the signed-in accounts (at most 40 per account; `text` filters)
  and changes nothing; `orca model <id>` refuses an id no account offers with exit code 2.
- Bubbles: `orca bubbles` lists them; `orca bubble rename <name|id> <new name>`, `orca bubble merge` and
  `orca bubble <name|id> --dir <folder>` change them, only when the user asks; `orca bubble remove` only on an
  explicit request.
- Your system prompt is orca's built-in prompt, then the user's `~/.orca/system-prompt.md` (orca creates it with one
  comment line and never overwrites it), then the bubble's behavior lines (rules for this bubble only), then plugin
  prompt lines. When the user asks you to keep a preference for every agent, run `orca prompt add "<line>"`; `orca
  prompt show` prints the file, `orca prompt path` its path. Agents use a change from their next request.
- To write or change a plugin, load the `orca-plugin` skill.

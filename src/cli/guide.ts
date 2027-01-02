import { COMMANDS, commandUsage, pluginCommands, type PluginCommand } from "../core/commands";
import { ASK_USAGE } from "./ask";
import { MCP_USAGE } from "./mcp";
import { NOTEBOOK_USAGE } from "./notebook";
import { PLUGIN_USAGE } from "./plugin";
import { SYNC_USAGE } from "./sync";
import { PROMPT_USAGE } from "./prompt";
import { TRACES_USAGE } from "./traces";

const line = (usage: string, about: string): string => `${usage.padEnd(37)} ${about}`;
const CHAT_COMMANDS = COMMANDS.filter(c => c.run !== null).map(c => line(commandUsage(c), c.description)).join("\n  ");

export const BUBBLE_MERGE_USAGE = "orca bubble merge <from> <into> [--dry-run] [--force]";
export const BUBBLE_RENAME_USAGE = "orca bubble rename <name|id> <new name>";

export const BUBBLE_CREATE_USAGE = "orca bubble create <name>";

export const HEADLESS_USAGE = "orca -p \"task\"|- [--json] [--model m] [--effort level] [--image file]... [--cwd folder] [--conversation id | --bubble id|name] [--tools list | --bundle name] [--yes]";

export const OPEN_USAGE = "orca open <conversation id>";

export const USAGE = `orca [start] [folder]            open the TUI for a folder's conversation
  ${OPEN_USAGE}      open the TUI on that conversation (the TUI's Ctrl+K, then Ctrl+O)
  ${HEADLESS_USAGE}
                                       run one task without the TUI; - reads it from stdin; --tools memory,notebook,mcp:<server>/<tool>+<tool> allows only those tools for this run and loads no plugins (pass it again with --conversation)
  ${ASK_USAGE}
                                       one bare model request: no tools, chat or plugins
  ${NOTEBOOK_USAGE}  save a file as a page; prints its id
  orca msg "text" [--conversation id]  send input to a conversation's orchestrator
  orca list                            conversations
  orca spans [conversation] [--json]   where the wall-clock time went
  ${TRACES_USAGE}  the global trace log (model and tool calls, tokens, TTFT); migrate moves usage.jsonl into it
  orca delete --conversation id        stop its agents and remove it
  orca bubbles [--all]                 bubbles and each one's home folder; --all also lists those merged into another
  orca bubble <name|id> --dir <folder>  set a bubble's home folder (chats there see it first)
  ${BUBBLE_CREATE_USAGE}          make an empty bubble; prints its id (exit 3 and the id when the name exists)
  ${BUBBLE_MERGE_USAGE}  merge memory, notebook, behavior, chats, plugins; keep <from> as a backup
  ${BUBBLE_RENAME_USAGE}  rename a bubble (no other bubble may have the name)
  orca bubble remove <name|id> [--here]  delete a bubble no chat uses from this device (a copy stays in sync/backups/bubbles); the next sync also deletes it on the other devices (--here: only this one)
  orca bubble join <name|id> [--conversation id]  link a chat to a bubble (e.g. one pulled by orca sync); sets its home folder if it has none
  ${SYNC_USAGE}
  orca daemon stop [--conversation id]  shut down the chat's orchestrator daemon (to load changed plugins use orca reload instead)
  ${CHAT_COMMANDS}
  ${PROMPT_USAGE.padEnd(36)} your prompt (~/.orca/system-prompt.md), appended to orca's built-in one
  orca mcp [test|login|logout] [name]
  ${PLUGIN_USAGE}
  orca clean [--preview] [--yes] [--json]  delete leftover storage after asking; --preview lists without deleting, --yes skips the question
  orca pull                            update ~/.orca/.runtime/app from origin/main and reinstall ~/.local/bin/orca
  orca skill                           print the guide for agents using this CLI
  orca version
  Each command above from model to untrust is also a slash command in the TUI (/model, ...) running the same code;
  without its argument the TUI offers a picker and the CLI lists the choices. --conversation defaults to
  $ORCA_CONVERSATION inside an agent, else the current folder's conversation.`;

const GUIDANCE = `How to use it as an agent:

- You run inside a conversation: $ORCA_CONVERSATION is its id, $ORCA_DATA its plugin data. Commands that take
  --conversation default to it, so model, effort, fast, compact, rename, reload, stop and daemon stop act on your own chat (the one the
  user is looking at). Pass --conversation id for another one.
- Scopes: plugin commands from an agent default to its conversation's bubble. --conversation <id> means that
  conversation's bubble, --bubble <id> names a bubble, and --global is only for when the user asks for a global change.
  plugin update, new and check take no scope: an installed plugin is one copy for every bubble.
- A rejected flag or argument exits 2 and says why on stderr before the usage (unknown flag --foo for orca plugin list).
- --yes approves a plugin's exact content without asking. Use it only for an install or update the user requested;
  group the plugins of one request in one enable. Verify every change with orca plugin list --json (or show --json).
- After changing an installed plugin, run orca plugin update <name> [--from <folder>] --yes, never enable (enable also
  turns it on). New agents load the new version at once; a running chat keeps what it loaded until orca reload.
- Reloading plugins: after orca plugin update (or enable/disable), or when the user asks to refresh or reload plugins,
  run orca reload. It is allowed on your own conversation: the chat's plugin host restarts at once with the installed
  plugins and the TUI follows by itself; the daemon, transcript, queued inbox, memory and running agents stay.
  It answers "reloaded: N plugins (changed: ...)".
- Read-only, safe any time: help, skill, version, prompt (show, path), list, bubbles, bubble merge --dry-run, spans, traces path, traces batching, traces migrate --dry-run, plugin list/show/check/help,
  plugin config without --set/--unset, mcp, mcp test, clean --preview, and model, effort, fast, accounts, mux or
  notifications without an argument (they list the choices, the current one marked *).
- Change state; only when the user asks: model/effort/fast/accounts/mux/notifications with an argument, compact, stop,
  clear-chat, msg, rename, traces migrate, notebook put, bubble, bubble create, bubble rename, bubble merge, bubble join, sync, sync off/on, sync plugins off/on, trust/untrust, plugin enable/disable/inherit/update/new, plugin config
  --set/--unset, mcp login/logout, prompt add. A running TUI shows a changed model, effort or account within a few seconds.
- Never without an explicit request, and never on your own conversation: delete, bubble remove, sync setup/logout, sync apps revoke, daemon stop, kill, clean (without --preview),
  pull, login, logout (orca reload is the exception above: use it, not daemon stop, to load plugins). They end agents, remove data, replace the binary or change sign-in.
- orca login gemini <name> saves a Google account label. Select it with
  orca accounts gemini:<name>. orca model lists its available models.
- orca login openai|anthropic [name] --key saves an API key typed on the terminal, so only the user runs it. The name
  defaults to default. Select it with orca accounts <provider>:<name>.
- Other model providers (OpenRouter, Ollama, OpenAI-compatible servers) are plugins: orca plugin list shows which are
  on; orca login <provider> [name] [--key] [--url <address>] signs in to one from inside a chat, and its models carry
  its prefix (ollama:<model>, external:<id>) or are vendor/model ids (OpenRouter).
- Do not start the TUI (orca or orca start): it needs the user's terminal. orca -p runs a headless task and
  orca ask one bare model request; both spend model usage, so use them only when asked.
- The system prompt: orca's built-in prompt (the environment only), then the user's ~/.orca/system-prompt.md, then
  the bubble's behavior lines, then plugin prompt lines. When the user asks you to keep a preference for every agent, run
  orca prompt add "<line>"; agents use it from their next request. Rules for one bubble go in behavior lines instead.
- Writing a plugin: load the orca-plugin skill.`;

function tuiLines(plugins: PluginCommand[] | null): string {
  const only = COMMANDS.filter(c => c.run === null).map(c => `  /${c.name}: ${c.description}`);
  const added = plugins === null ? ["  (plugins' slash commands are listed when orca skill runs inside a conversation)"]
    : plugins.map(c => `  /${c.plugin} ${c.name} or /${c.name}: ${c.description} (CLI: orca ${c.plugin} ${c.name} [args] [--conversation id])`);
  return [...only, ...added].join("\n");
}

export async function agentGuide(conversation: string | null): Promise<string> {
  const plugins = conversation === null ? null : await pluginCommands(conversation);
  return `orca for agents

Commands (the same text as orca help, from this installed binary):
  ${USAGE}

orca mcp in detail:
  ${MCP_USAGE}

TUI-only slash commands (they only change what the user's screen shows; ask the user to type one if needed):
${tuiLines(plugins)}

${GUIDANCE}
`;
}

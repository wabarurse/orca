# The older shape: ui.ts, background.ts and tests

Part of the `orca-plugin` skill; the folder and `index.ts` of this shape are in `older-shape`.

## ui.ts: the PluginUi

UI is data: return rows and text; orca draws them. ui.ts runs in the plugin host; the TUI asks it for rows, details,
counts and command runs over the socket, and dialogs (`confirm`, `pick`, `input`) come back to the TUI as requests.

```ts
import type { PluginUi } from "orca/plugin";
const ui: PluginUi = {
  tabs: [{ id: "notes", title: "Notes", chord: null,
    rows: async ctx => [{ id: "n1", name: "first note", status: "new", info: "today", tone: "normal" }],
    details: async (row, ctx) => [{ title: "Note", lines: ["full text"] }],
    actions: [{ key: "d", label: "delete", run: async (row, host) => { if (row && await host.confirm("delete?")) host.note("deleted"); } }] }],
  counts: [{ id: "notes", count: async ctx => 3, label: n => `${n} notes` }],
  commands: [{ name: "note", description: "add a note", run: async (args, host) => { host.note("added"); } }],
  toolLines: { notes: { label: input => `notes(${String(input.action)})`, summary: o => ({ summary: o.text.split("\n")[0] ?? "", failed: !o.ok }) } },
  folds: { notes: { title: n => `${n} notes`, items: (input, o) => o.ok ? [String(input.text)] : [], opens: "notes" } },
};
export default ui;
```

Tabs appear on the work page after Agents (Ctrl+A, then Tab); `chord: "q"` also opens it with Ctrl+Q. The core
uses Ctrl+ a, b, c, d, e, h, j, k, l, n, p, u, v, w, y, z; the questions and tasks plugins take q and t. On the page the core uses j, k, h,
l, q, r, a, A, u (archive and restore), the digits, Tab, Esc, PgUp/PgDn, and s on the Agents tab; any other single
character is yours for actions, and `key: "enter"` runs on Enter.
`tone` is normal, good, warn, bad or dim. A tab belongs to one plugin: rows cannot be added to another plugin's tab.
A count with `id: "questions"` is read as decisions waiting for the user: when it rises the TUI sends a terminal
notification, and while it is above 0 the tab status (OSC 7501) shows the chat as blocked on a question.

The host is the tab's `PluginContext` (so `host.conversation`, `host.data(scope)` work) plus `note`, `confirm`,
`input`, `pick`, `say` (text to the orchestrator as the user, queued as steer input; there is no receipt) and
`open(path)` (the desktop viewer). `pick(title, options, { current, digits })` lists every option with the highlighted
one marked `❯` in the selection colour (j/k/arrows move it, Enter resolves with its index, Esc with null); `current` is the index
it starts on (marked `●`, e.g. a suggested answer) and `digits: true` lets 1–9 pick at once; both are optional. Commands are global: if two enabled plugins define the same name, the first
wins. Counts show in the composer only when above zero; keep them cheap (they run every 2s). A fold turns
finished calls of a tool into "+ <title(n)>" with one line per item (`title(n)` includes the number:
`n => \`${n} notes\``); `opens` is the tab an item opens.

## background.ts: the PluginBackground

Runs in the conversation's plugin host (it used to run in the daemon).

```ts
import type { PluginBackground } from "orca/plugin";
const background: PluginBackground = {
  watchers: [{ name: "poll", everyMs: 30_000, run: async ctx => { /* ctx.notify(text) tells the orchestrator */ } }],
  memory: { title: "Notes", text: async ctx => "- n1: first note" },
  runner: null,
  stop: null,
  remove: null,
};
export default background;
```

- A watcher runs every `everyMs` (never two at once), in the plugin host, while the plugin is on. `ctx.notify(text)` puts a
  message in the orchestrator's inbox from the plugin, which wakes it; `ctx.tell(agent, text)` messages one agent
  (rerouted to the orchestrator when that agent is not running); `ctx.agents()` lists the agents and their states.
  Send one notice per real change, never on every poll; record what you already told.
- `memory` is kept verbatim beside the orchestrator's rolling memory at each compaction (a task list, say).
- `runner` starts agents somewhere you can watch them. `start(launch)` runs `launch.argv` in `launch.cwd` with
  `launch.env`, writing output to `launch.log`, and returns `{ handle, pid }`; `pid: null` is fine, since every agent
  records its own pid and the core judges liveness by it. `launch.env` is the whole environment and may hold
  credentials: never put it in argv or the multiplexer's options (write a 0600 file the command sources and deletes).
  `alive(conversation)` lists the agent ids the runner still holds (null when it cannot tell) and `stop(conversation,
  agent)` ends one; the core calls `stop` for agents this runner started. `name` should equal the plugin name: the
  user selects it with `/mux` in the TUI (a core command listing plain and every enabled plugin runner) or
  `runner = "<name>"` in config.toml; with none enabled the core's plain runner starts agents. Build `start` on
  `launchCommand(launch)`: it puts `launch.env` in a 0600 file the command sources and deletes, and tees the output
  to `launch.log`; run its `argv` and call its `cleanup()` when the window never opened.
- `stop` runs when the daemon stops (an `orca daemon stop`, a deletion, or a signal; not after a crash, and not on
  `orca reload`, which restarts only the plugin host, whose watchers start again): processes you
  started may keep running and the next host's watcher can pick them up. `remove` runs when the conversation is
  deleted, for anything kept outside `$ORCA_DATA` (and to kill what you started).
- There is no hook for an agent ending; a watcher can notice it through `ctx.agents()`.

## Tests

`<name>.test.ts` beside `index.ts`, with `bun:test`. Every test process already runs with a temporary `ORCA_HOME`
(the plugins folder's preload, and `plugin check`); never touch `~/.orca` or the user's files. A test creates a
conversation with `createConversation(dir, name)` and takes its fakes from `orca/plugin/testing`:
`toolContext(conversation, cwd, overrides)` for tools, `pluginContext(conversation, "<name>", cwd)` for hooks and tabs,
`recordingHost(ctx, answers)` for tab actions and commands (it records `note`, `say` and `open`), and `item`,
`present` and `unwrap` in place of `!` and casts; background code gets `backgroundContext(conversation, "<name>", dir)`
or a recording fake. Test what is expensive when wrong: storage round trips, refusals, the hook decisions.

Faking a CLI (tmux, gh): prefer an injectable runner. If you put a fake binary on PATH, look the program up with
`Bun.which(name, { PATH: process.env.PATH })` (plain `Bun.which` ignores PATH changed at runtime and finds the real
one) and assert the fake was the one found. eslint runs with inline config disabled: `// eslint-disable` comments
do nothing, fix the code instead.


# The older shape: index.ts, ui.ts, background.ts (still supported)

Every existing plugin of this shape keeps working unchanged: the host imports `index.ts` (and `ui.ts` /
`background.ts` when they are set), derives a plugin.json from them, and serves tabs, counts, commands, tool lines and
folds as data over the socket. `orca2/plugin` and `orca2/plugin/testing` still resolve. Differences from before:
its code runs in the host process (tool `run`, hooks, tabs, counts, watchers, runner), a guard rule runs as the
plugin's `tool.before` on bash, `parallel` functions are not consulted (its calls run one at a time), and a hook
sees every tool call (there is no filter to declare). New plugins should use plugin.json.


Part of the `orca-plugin` skill. This file covers the folder and `index.ts`; `ui.ts`, `background.ts` and the tests are in
`older-shape-ui-background` (`skill({"name": "orca-plugin/older-shape-ui-background"})`).

## Folder

```
<name>/
  index.ts        the Plugin (loaded in the plugin host)
  events.ts       the events it sends (optional): export default defineEvents(...)
  ui.ts           tabs, counts, commands, tool lines, folds (optional): export default the PluginUi
  background.ts   watchers, memory, runner, stop/remove (optional): export default the PluginBackground
  skills/<skill>/SKILL.md   skills agents using the plugin can load
  <name>.test.ts  bun:test tests; plugin check runs them
  README.md       what it adds and why
```

A plugin imports orca only through `orca/plugin`, which orca provides when it loads the plugin: `definePlugin`,
`defineUi`, `defineBackground`, the types, `ok`/`fail`/`parseJson`/`errorMessage`, `paths`, `z` (zod), and the helpers `writeAtomic(file, text)` (whole-file write), `withStorageLock(path, fn)` (one writer at a time across
processes), `exec(argv)` and `which(name)` (run a CLI from orca's home; a program on the current PATH) and
`launchCommand(launch)` (the agent launch command every runner uses). Start an agent's command with `agentEnv(conversation, agent, data)`,
once per command and with `detached: true`: the guard finds its processes by that env. It throws while commands are held because the machine is
short of memory, unless the tool's `command` input only reads or stops things; let the error reach the agent. Prefer what the contexts give. It never
imports another plugin or orca's source files directly. What two plugins would share belongs in the core, exported
from `src/core/plugins/api.ts`.

## index.ts: the Plugin

Every field is required; use empty lists and null for what the plugin does not have.

```ts
import type { Plugin } from "orca/plugin";

const plugin: Plugin = {
  name: "notes",
  description: "One line the user reads when approving it.",
  tools: [{ tool, roles: ["orchestrator", "worker"], replaces: false }],
  prompt: [{ role: "orchestrator", text: "One short line on when to use the notes tool." }],
  skills: ["skills/notes"],
  storage: [{ scope: "conversation", about: "notes/notes.json: the notes" }],
  hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] },
  guard: [],
  bundles: [],
  retention: [],
  provides: [],
  uses: [],
  emits: [],
  on: [],
  ui: "./ui.ts",          // or null
  background: null,       // or "./background.ts"
};
export default plugin;
```

### Tools

```ts
const tool = {
  parallel: input => input.action === "list",       // true only for read-only calls
  spec: { name: "notes", description: "What it does and when to use it.", input_schema: { type: "object", properties: { action: { type: "string", enum: ["add", "list"] }, text: { type: "string" } }, required: ["action"] } },
  async run(input, ctx) { return "text the model reads"; },
};
```

`run` returns a string (or text and image blocks). Throwing becomes an error result the model sees; return
`"refused: why"` for a refusal that is not a crash. `ctx` gives: `conversation`, `agent`, `role`, `branch` (null for
the orchestrator), `cwd` (the agent's folder), `data` (the `$ORCA_DATA` root: your folder is `join(ctx.data, "<name>")`
and may not exist yet, so create it), `trusted`, `pluginSkills`, `callId`, `signal` (stop when aborted), `model`,
`provider`, `settings`, and `runtime` (`spawn`, `agents`, `stop`, `confirm`). Keep descriptions precise and stable: they are in every request
and the prompt cache depends on them not changing.

`roles` decides which agents get the tool. `replaces: true` takes the place of a core tool with the same name
(`bash`, `read`, `write`, `edit`, `subagent`, `inbox`, `memory`, `notebook`, `behavior`, `skill`, `web_search`,
`mcp`); keep its input compatible, since prompts mention the core tool.

### Prompt and skills

`prompt` lines are added only to agents whose bundle uses the plugin, one short line each. Put longer guidance in a
skill (`skills/<skill>/SKILL.md` with a `description:` line); agents find it with the `skill` tool.

### Storage: `$ORCA_DATA`

- `$ORCA_DATA/<plugin>/`: this conversation's data (scope `conversation`)
- `$ORCA_DATA/bubble/<plugin>/`: shared by the bubble's conversations (`bubble`)
- `$ORCA_DATA/global/<plugin>/`: shared by everything (`global`)

Declare each scope you use in `storage` with what is kept there. In a tool, `join(ctx.data, "<plugin>")` is the
conversation folder (create it); in hooks, UI and background code call `await ctx.data("conversation" | "bubble" |
"global")`, which creates the folder and returns `{ ok: true, data: folder }`, or `{ ok: false, error }` (e.g. `bubble`
before the conversation has one, or any scope once the conversation is deleted). Agents may read these folders;
change them only through your tools. Deleting a conversation deletes its folder.

Writing: write files whole (a temp file in the same folder, then rename) so a reader never sees half a file. That
alone does not stop two processes (a worker's tool and the daemon's watcher) from losing each other's update in a
read-modify-write: wrap it in `withStorageLock`, or keep one writer per file (for example one file per record, named
by its id).

Another plugin's data: reading `$ORCA_DATA/<other>/` is allowed (from `ctx.data("conversation")` that is
`join(dir, "..", "<other>")`); writing it is not, so change it by telling the orchestrator, whose tools do.
Say in your description which plugin you read; there is no dependency field, so handle its absence.

### Hooks

Each hook gets the call and a context (`plugin`, `conversation`, `agent`, `role`, `branch`, `cwd`, `data(scope)`).
`afterTool` sees the tool's result as the model got it (text): for a core `subagent spawn`, read the branch and
bundle from the call's input, not from the result.

- `beforeTool(call, ctx)` → `{ action: "run", input }` (maybe changed), `{ action: "block", reason }`, or
  `{ action: "ask", question }` (the user answers yes/no in the TUI; headless runs answer no unless `--yes`).
- `afterTool(call, { ok, content }, ctx)` → the result, maybe changed.
- `beforeRequest({ system, messages, tools }, ctx)` → the request, maybe changed. Changing `system` or `tools`
  breaks the prompt cache; prefer adding to `messages`.
- `onInput(message, ctx)` → `{ action: "keep", text }` or `{ action: "drop", reason }` for each user message.

A hook that throws blocks the call (beforeTool) or fails the result; keep hooks fast and total.

### Guard

`guard` adds commands agents must never run to the core's list (recursive grep, editors, unbounded git log/diff,
secrets, broad deletes, sudo, curl|sh). The bash tool checks every command it is about to run, after the `beforeTool`
hooks, against both lists (`core/tools/bash/guard/`). Each rule is `{ id, group: "efficiency" | "security", test,
reason, suggest }`; `test(call)` gets `{ tool: "bash", input, command, root }` once per simple command of the bash call
(`command.program`, `args`, `env`, `cwd`, `before`/`after` in its pipeline) and returns true to refuse. The model reads
`refused (<id>): <reason>. Use: <suggest(call)>` as the tool result and nothing runs. Rules see bash commands only; to
stop another tool's call, use a `beforeTool` hook. Keep tests fast and pure.

### Retention: archiving and cleaning up

Every row on a plugin tab can be archived: the core keeps which ids are archived (per conversation, in
`archived.json`), shows them under a closed "Archived (n)" heading at the bottom of the tab, and gives the user `a`
(archive), `A` (archive all, after y) and `u` (restore). The plugin stores nothing for this. `retention` adds the rules:

```ts
retention: [{
  tab: "notes",                 // the tab whose row ids these are
  archiveAfterDays: 7,          // a settled item is archived this long after it settled (null: only by hand)
  purgeAfterDays: 14,           // orca clean deletes an item archived this long
  settled: async ctx => [{ id: "n1", at: "2026-11-20T10:00:00Z" }],  // finished items and when they finished
  locate: async (id, ctx) => null,          // a file or folder holding the item, to show its size; or null
  purge: async (ids, ctx) => { /* delete these items from your storage */ },
}],
```

The daemon archives due items once an hour; `orca clean` archives what is due too, then calls `purge` for items
archived longer than `purgeAfterDays` (`clean --preview` lists them first). An item the user restored with `u` is
never archived again automatically. `purge` deletes only the ids it is given, and an id may already be gone.

### Links: working with other plugins

Plugins never import each other; they reach each other through the core, which looks things up when they are used
(no load order). Every context has `links` (`ctx.links`, `host.links`, a tool's `ctx.links`).

```ts
import { z } from "zod";
import { defineService } from "orca/plugin";
provides: [defineService("add", "add a note; returns { id }", z.object({ text: z.string() }), async (input, ctx) => ok({ id: "n1" }))],
uses: ["tasks"],                                   // shown on Ctrl+P; a call to a plugin that is off returns an error
```

- **Services** ask and wait: `await ctx.links.call("notes", "add", { text })` returns `Result<unknown>`; parse it with
  your own Zod schema. The core checks the input against the provider's schema first and runs the provider in its own
  context (its storage, `ctx.from` is the caller).
- **Events** announce; see Events below.
- **The runner** is the one shared contract: `await ctx.links.runner()` is the runner `/mux` chose (plain, tmux, rex or
  a plugin's), `ctx.links.runnerNamed(name)` a specific one. `start` runs any long-lived command under a label,
  `alive`/`stop` take that label, and `attach(conversation, label)` returns how to show it (`host.attach(plan)` in a tab
  action shows it: Rex brings its window forward, tmux takes over the terminal until you detach). A runner plugin
  implements all four; the processes plugin runs its commands this way.

### Events

An event is one contract for the sender, every receiver and the chat. `events.ts` holds only contracts:

```ts
import { defineEvent, defineEvents, span, z } from "orca/plugin";
export default defineEvents(
  defineEvent("notes/added", "a note was added: { id, text }", z.object({ id: z.string(), text: z.string() }), {
    title: note => "note added",                       // the box header after "from plugin notes · "; null for none
    model: note => `note ${note.id}: ${note.text}`,    // what the model reads; null = only the user sees the box
    render: (note, width) => [[{ ...span(note.id, "good"), bold: true }, span(` ${note.text}`)]],
  }),
  defineEvent("notes/synced", "notes were synced: { count }", z.object({ count: z.number() }), null), // no box
);
```

```ts
import events from "./events";
import { on } from "orca/plugin";
emits: events,
on: [on("tasks/merged", async (task, ctx) => { task.number /* typed from tasks' contract */ })],
// anywhere with links (tool ctx, hook ctx, watcher ctx, service/listener ctx, host):
await ctx.links.emit("notes/added", { id: "n1", text: "hi" });      // Result<null>
```

- **Names** are `<plugin>/<event>`; a plugin declares and sends only its own (`core/…` is the core's, and no plugin
  may be named `core`). `emits` must be `events.ts`'s export.
- **Types**: the payload type comes from the schema, and the same type reaches `emit`, every `on` handler and the
  display. `orca plugin check` builds `orca/events` (`import type { EventMap } from "orca/events"`) from the core
  events and every installed plugin's `events.ts`, so an unknown event name or a wrong payload is a type error in the
  sender and in every receiver. A receiver never brings a schema; at run time each payload is checked against the
  sender's contract when it is sent and again when it is delivered.
- **One transport**: `emit` checks the payload (JSON, at most 16 KiB) and queues it for the conversation; the
  conversation's daemon has the plugin host deliver it, in order and at most once, to every enabled plugin's `on` listeners
  (`ctx.from` is the sender), whichever process sent it (an agent's tool, the TUI, a watcher). A listener that
  throws does not stop the others. Events are not replayed for plugins that were off.
- **A box in the chat** is an event whose contract has a display: on delivery the orchestrator's chat gets a box
  headed `from plugin <name>` (` · <title>`), saved in the transcript and shown again when the chat reopens; `model`
  text (at most 4000 characters) reaches the model in the user turn next to it. `render` returns `BlockLine`s, lists of
  spans `{ text, tone, bold, link }` (`span(text, tone)`; `link` an http(s) or mailto URL): escapes and control
  characters are removed, lines wrap, and a box shows at most 20 rows ("… N more"). `render` runs once, in the plugin
  host, when the event is delivered (at a width of 76): its lines are stored in the transcript as `text` parts, so
  the TUI never runs it and the box still shows after the plugin is gone. A render that throws shows the `model` text
  or "(no renderer)". To show a box for something you receive, send your own event with a display from the listener.
- **Core events** (`CORE_EVENTS`, no box):

  | event | payload | sent by |
  | --- | --- | --- |
  | `core/agent.started` | `{ agent, role, branch, state }` | the agent's process, once it runs |
  | `core/agent.reported` | same, `state: "reported"` | the agent, when its message to the orchestrator is sent |
  | `core/agent.stopped` | same, the final state | the agent at its end, `stop` (`stopped`), or the daemon's watchdog when it died (`exited`) |
  | `core/turn.started` | `{ agent, turns }` | the daemon (orchestrator, turn number) and each agent run (`turns: 1`) |
  | `core/turn.ended` | `{ agent, turns, status, error }` | the same; `status` is done, cancelled or failed |
  | `core/compaction` | `{ agent, before, after }` (estimated tokens) | the agent loop, when compaction shrank its context |
  | `core/plugin.enabled`, `core/plugin.disabled` | `{ plugin }` | the daemon, when the chat's plugins changed since it last looked |

### Bundles

A bundle is an agent preset: `{ name: "scout", role: "worker", prompt: "...", plugins: ["notes"] }`. The
orchestrator starts it with `subagent spawn` (`bundle: "scout"`); its agents are named `scout-<branch>`.
`plugins: ["*"]` uses every enabled plugin.


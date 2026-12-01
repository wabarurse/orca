# Plugin architecture: one host, a manifest, typed events

Status: **design doc, not built.** Nothing in `src/` changes with this document. The two ports under
`docs/plugin-architecture/examples/` are illustrative: they are never loaded or run. They type-check and lint in the
repository gate against a stand-in API (`examples/host-api.ts`), so the shapes below are at least consistent.

Grounded in `main` at 6294113, [#347](https://github.com/wabarurse/orca/pull/347) (events and chat boxes, head
e0a54b0) and [#348](https://github.com/wabarurse/orca/pull/348) (`orca reload`, head d21c5b2). `file:line` refers to
`main` unless it is marked `#347:` or `#348:`. Appendix D lists all the evidence.

## Summary

1. **One plugin host per conversation.** Plugin code runs in one process only, `orca host`. Workers, the daemon, the
   TUI, `orca -p` and the CLI never import plugin code. They call the host over a local Unix socket. `orca reload`
   restarts the host and nothing else. This differs from the brief, which put the host inside the daemon (§4.2 says why).
2. **`plugin.json` declares what a plugin adds**: tools with their JSON Schemas, prompt lines, skills, storage,
   hooks, commands, tabs, status counts, event contracts, settings and retention. The core reads the manifest without
   running any code. That covers approval, the Plugins page, `plugin check`, the generated `EventMap`, the system
   prompt and tool specs.
3. **A plugin is activated lazily** by one `activate(host)` function. Every registration returns a `Disposable`, so
   reload and disable are a clean teardown. `stop`, `remove` and `watchers` go away.
4. **Events are the only way in and out.** The core's hooks become *answerable* core events (`core/tool.before` answers
   allow, block, rewrite or ask). Plugins talk to each other through the same `send` and `on`, over the same transport,
   with types generated from the manifests.
5. **The UI is data only.** Chat boxes, tool lines, folds, tabs and counts are built from a fixed set of parts that the
   TUI knows how to draw. No plugin `render()` runs in the TUI. Every `/command` is also `orca <plugin> <command>`.

The slot set drops from 25 kinds spread over three modules to 13 manifest sections, which are all data, and one
`activate` function with 8 registration calls (§5). The tasks port
goes from 380 to 293 hand-written lines, and coding-rules from 98 to 72 (§6).

## 1. Goals and non-goals

Goals. The first five are the user's requirements.

- **G1** Events are strictly typed contracts shared by the sender, the receiver and the frontend. There is one way to
  send and one way to receive.
- **G2** Plugins can put boxed blocks into the chat.
- **G3** Reload is a CLI command plus a skill that agents know about.
- **G4** Every `/` command is also a CLI command.
- **G5** The UI stays data.
- **G6** One copy of plugin code runs per conversation, so no version skew between processes.
- **G7** The core can know what a plugin adds without running it.
- **G8** Fewer slots, and one hook style.

Non-goals: a marketplace or remote installs; sandboxing plugin code (trust stays approval by hash plus folder trust,
as today); custom rendering or webviews; changing core tools; keeping the old plugin API beyond one migration phase.

## 2. Today

```
 TUI process            daemon process (orchestrator)       worker / reviewer / orca -p     CLI (orca msg, plugin …)
 ───────────            ─────────────────────────────       ────────────────────────────    ────────────────────────
 import ui.ts           import index.ts every turn          import index.ts at start         import index.ts on
  tabs rows/details      tools, hooks, prompt                tools, hooks, prompt             links.call / emit
  counts each refresh    import background.ts                links.emit → file queue
  commands (TUI-only)     watchers (poll), memory, runner
  toolLines, folds        stop / remove hooks
  #347 block render()    #347 drains events/ queue, runs `on`
        │                          │                                  │
        └──── files: inbox/, daemon/commands/, events/, live.jsonl, status.json, transcript ────┘
```

Pain points, with evidence:

- **P1. Four kinds of process load plugin code.** Workers and `-p` load it through `openSession → assemble →
  availablePlugins` (session.ts:93, assemble.ts:36, process/agent.ts:34, headless.ts:54). The daemon loads it again for
  every orchestrator turn (daemon.ts:136), for watchers (daemon.ts:31-45) and for stop/remove (lifecycle.ts:14-27). The
  TUI imports `ui.ts` (tui/plugins.ts:10-21, uis.ts:9-26) and runs plugin code on every refresh to compute counts
  (app.ts:258-262). Any `links.call` or `emit` re-imports plugins in the caller's process (context.ts:13-19, :24, :34).
- **P2. Version skew.** `import()` caches by path (loader.ts:135-144), but approval is checked against the current
  file hash (loader.ts:192). After `orca plugin update`, a running daemon or TUI passes the approval check for v2 while
  it keeps executing v1, and new workers run v2. #348 works around this by restarting the daemon (#348:
  daemon.ts:185-193) and purging `require.cache` in the TUI (#348: loader.ts:145-149, app.ts:261).
- **P3. Discovery is repeated on every call.** `availablePlugins` walks and hashes every file of every user plugin
  (loader.ts:46-59, :192). This runs for each assemble, each `links.call` and each `emit`. In #347 it runs twice per
  delivered event (#347: events.ts:64, :68 → context.ts:16-22).
- **P4. 25 slot kinds, 15 used.** `Plugin` has 15 slots counting the 4 hooks (types.ts:79-96, :63). `PluginUi` has 5
  (types.ts:134) and `PluginBackground` has 5 (types.ts:160). Across the 10 installed plugins, these are never used:
  `beforeRequest`, `onInput`, `guard`, `bundles`, `provides`, `uses`, `emits`, `on`, `commands` and `stop`
  (Appendix E).
- **P5. Four ways to react.** There are interceptor chains (`beforeTool`, `afterTool`, `beforeRequest`, `onInput`;
  hooks.ts:16-61), event listeners (`on`, #347: contracts.ts:55-59), services (`provides`/`call`, context.ts:23-32),
  lifecycle hooks (`stop`/`remove`, lifecycle.ts:14) and polling watchers (daemon.ts:106-111). Each has its own context
  type: `PluginContext`, `LinkContext`, `BackgroundContext` and `UiHost` (types.ts:11, :29, :140, :110).
- **P6. Rendering runs plugin code in the TUI.** Tool lines are functions registered globally in the TUI
  (tui/plugins.ts:17, toolview.ts:32). Folds are functions (tui/plugins.ts:18). Tab rows and details are fetched by
  calling plugin code (app.ts:745, :759). The #347 boxes call `display.render(payload, width)` in the TUI (#347:
  contracts.ts:11-15, tui/view.ts:105-111).
- **P7. A plugin's contributions are only known by running it.** `validatePlugin` checks a default export
  (loader.ts:123-156), so the Plugins page and `plugin check` must import code. An unapproved plugin cannot be
  described before the user approves it. The same goes for duplicated prompt lines: coding-rules lists `reviewer`,
  which `RoleRecord` maps to `worker` (roles.ts:4), so workers get its line twice.
- **P8. `/` commands from plugins are TUI-only.** The TUI runs them (app.ts:573-575). The agent guide labels them
  "TUI-only" (guide.ts:59), and name collisions are silently dropped (commands.ts:230-239). This breaks G4.
- **P9. Transport is a polled file queue.** #347 writes events to `events/` and the daemon drains it every 100 ms
  during a turn, or when an `fs.watch` wake fires while idle (#347: events.ts:16-30, daemon.ts:154). Events are
  one-way, so they cannot carry an answer, which is why hooks stayed a separate mechanism.

Some things work well today and should stay. #347 already moves every listener into the daemon (#347:
events.ts:68), gives events one contract per name and generates an `EventMap` (#347: cli/plugin.ts:42-45). #348 gives
reload a CLI command, a `/` command from the shared table and a skill line (#348: commands.ts:198-199,
skills/orca/SKILL.md).

## 3. What VS Code does, and what to copy

Sources: [contribution points](https://code.visualstudio.com/api/references/contribution-points), the
[Language Model Tool API](https://code.visualstudio.com/api/extension-guides/ai/tools) and
[Our approach to extensibility](https://vscode-docs.readthedocs.io/en/stable/extensions/our-approach/). That last page
says VS Code "loads and runs extensions in a separate process, the extension host process", so that "a misbehaving
extension cannot impact VS Code". It loads extensions "as late as possible" through activation events, and it gives no
DOM access: it ships "a built-in set of UI components" instead.

| VS Code | orca today | Proposal |
|---|---|---|
| Extension host: one separate Node process runs all extensions | plugin code in 4 kinds of process (P1) | **copy**: one `orca host` per conversation |
| `package.json` `contributes`, read without running code | everything is code (P7) | **copy**: `plugin.json` `contributes` |
| Activation events (`onCommand`, `onView`, `onLanguageModelTool`), mostly inferred from contributions | everything is loaded eagerly | **copy**, inferred from the manifest |
| `Disposable` plus `context.subscriptions` | `stop`/`remove` hooks, no unregistration | **copy** |
| `languageModelTools` (name, `modelDescription`, `inputSchema`, `when`), `lm.registerTool`, `prepareInvocation` (invocation and confirmation messages) | `PluginTool` with a function `parallel` and a TUI `toolLines` | **copy**: schema, roles and label templates in the manifest; handler in code; the `ask` answer for confirmation |
| Chat `ChatResponseStream`: markdown, button, progress, reference, file tree | #347 `render(payload, width)` → styled lines | **copy** the idea: a fixed set of box parts |
| Tree views (`TreeDataProvider` returns items), status bar items and badges | tabs and counts as TUI-side functions | **copy**: a tab provider returns rows (already data); status is a count |
| `configuration` contribution (JSON Schema settings) | settings are an untyped record (settings.ts:7) | **copy** |
| Workspace trust | folder trust (trust.ts) | already have it |
| `commands.executeCommand(id, ...rest: any[])` as the cross-extension API | `links.call(plugin, service, input: unknown)` | **don't copy**: plugin-to-plugin calls are typed events |
| Webviews (arbitrary HTML) | #347 `render()` | **don't copy**: it is the custom rendering we are removing |
| Marketplace, auto-update, `extensionDependencies` installs | local folders, approval by hash | **don't copy** |

## 4. Proposed architecture

```
 TUI            orca -p / CLI         worker / reviewer              daemon (orchestrator turns)
  │  rows, status, boxes   │ commands      │ tool calls, hooks, events      │ tool calls, hooks, memory, retention
  └───────────────┬────────┴───────────────┴──────────────┬─────────────────┘
                  │  conversations/<id>/host/sock   (JSON lines: call, answer, send, cancel)
            ┌─────▼──────────────────────────────────────────────────────────┐
            │ orca host --conversation <id>   (the only importer of plugin code) │
            │  reads plugin.json of enabled plugins → registry (no code)          │
            │  activates plugin main.ts lazily → handlers + Disposables           │
            │  routes: tools · core/* answerable events · plugin events · ui      │
            │  writes boxes and tool views into the transcript as data            │
            └────────────────────────────────────────────────────────────────────┘
   The core reads plugin.json directly for prompts, tool specs, approval, the Plugins page, EventMap types and /help.
```

### 4.1 What runs where

| Concern | Who | How |
|---|---|---|
| System prompt, tool specs, skills, storage lines | every agent process | read from `host/registry.json`: the approved manifests that the host writes at start and on reload. Agents run no plugin code and do no hashing |
| Tool `run`, matching hooks | host | socket call; only calls matching a hook's declared `tools`/`roles` filter leave the agent |
| Event delivery, timers (`every`), memory sections, retention, runners | host | in-process inside the host |
| Tabs, status counts, `/` commands, box and tool-view drawing | TUI or CLI | asks the host for data and draws the parts it knows |

### 4.2 The host process: why not inside the daemon

The brief put plugin code in the daemon. The code points to a separate process supervised by the daemon:

- **Workers outlive the daemon.** `orca daemon stop` and crashes end the daemon while workers keep going (main.ts:123,
  client.ts:42-52). If the host *is* the daemon, a worker
  that needs a plugin tool has to start an orchestrator. That orchestrator would then run turns on its inbox without
  the user (daemon.ts:126). A host has no turn loop, so anyone can start it safely (`ensureHost`, built like
  `ensureDaemon` at client.ts:12-29, with a lock).
- **Reload does not need to wait for a turn.** #348 has to finish the orchestrator's turn before it restarts (#348:
  client.ts:69, daemon.ts:185-193), because restarting the daemon restarts the orchestrator. Restarting the host leaves
  turns running. In-flight plugin calls fail with "plugin host reloaded; retry", which is the same answer a crash gives.
- **Isolation.** A plugin that hangs or crashes takes down the host, not the orchestrator. This is VS Code's reason
  for a separate extension host.
- **`orca -p`** starts a host with `--exit-when-idle`: it exits a few seconds after its last client disconnects. Tests
  can start the same host code in-process on the socket.

Cost: the orchestrator's own plugin calls also cross the socket. Measured on this machine (Bun 1.4.2, Apple M5 Pro,
Appendix F), a cross-process round trip with a 2 KB JSON message takes 0.011 ms at p50 and 0.028 ms at p99, and
connecting takes 0.04 ms. That is far below a single model request, and below the 100 ms poll the file queue uses
today (P9). A call pays validation plus that round trip. Agents call the host only for tool calls that match a
declared hook filter: coding-rules hooks `write`/`edit`/`skill`, rex hooks `bash`, and a `read` never leaves the agent.

Failure rules:

- **Host down.** The caller runs `ensureHost` and retries once. If that fails:
  - plugin tools return `plugin host unavailable: <log path>`;
  - `core/tool.before` handlers **fail closed** (block). Today a throwing `beforeTool` blocks too (hooks.ts:21);
  - `core/tool.after` handlers pass the result through with a notice. Today a throwing `afterTool` turns the result into
    a failure (hooks.ts:36). The change is deliberate, so a down host does not corrupt results;
  - notifications are written to a spool file, which the host drains at start.
- **Host crash mid-call.** The socket closes, so callers fail that call. The daemon (or the next `ensureHost`)
  restarts the host with backoff and appends a transcript note. When an agent's socket closes, the host aborts that
  agent's in-flight `signal`s.
- **Daemon crash.** Plugins are unaffected.
- **Trust.** Unchanged. The host loads user plugins approved by hash, and repo plugins only in trusted folders. It hashes
  once at start and on reload, not on every call (P3). Since the manifest is read without code, `orca plugin enable`
  can show *what a plugin will add* before the user approves it.
- **Socket path.** macOS limits a Unix socket path to 104 bytes. If `conversations/<id>/host/sock` is too long (for
  example a temporary `ORCA_HOME`), the host binds `$TMPDIR/orca-<hash>.sock` and writes the path to
  `host/sock.path`.

### 4.3 `plugin.json`

The full examples are [tasks](plugin-architecture/examples/tasks/plugin.json) and
[coding-rules](plugin-architecture/examples/coding-rules/plugin.json). The sections are:

```json
{ "name": "tasks", "version": "2.0.0", "description": "…", "main": "main.ts",
  "contributes": {
    "tools":    [{ "name": "task", "roles": ["orchestrator", "worker"], "description": "…", "input": { "JSON Schema": "…" },
                   "parallel": { "action": ["list"] },
                   "view": { "label": ["task({action}: {name})", "task({action} #{task})", "task({action})"],
                             "fold": { "one": "{n} task", "many": "{n} tasks", "opens": "tasks" } } }],
    "prompt":   [{ "role": "orchestrator", "text": "…" }],
    "skills":   ["skills/…"],
    "storage":  [{ "scope": "conversation", "about": "…" }],
    "hooks":    [{ "event": "core/tool.after", "tools": ["subagent"], "roles": ["orchestrator"] }],
    "events":   { "tasks/merged": { "about": "…", "payload": { "JSON Schema": "…" }, "box": true } },
    "commands": [{ "name": "close", "args": [{ "name": "task", "type": "integer" }], "description": "…", "confirm": "close task #{task}?" }],
    "tabs":     [{ "id": "tasks", "title": "Tasks", "chord": "t", "actions": [{ "key": "c", "label": "close", "command": "close", "args": ["{row}"] }] }],
    "status":   [{ "id": "tasks", "one": "{n} task", "many": "{n} tasks" }],
    "memory":   { "title": "Tasks" },
    "retention":[{ "tab": "tasks", "archiveAfterDays": 7, "purgeAfterDays": 14 }],
    "settings": { "JSON Schema": "…" },
    "runner":   null
  },
  "activation": null }
```

- Templates (`{field}`) are the only logic in the manifest. A `label` list picks the first template whose fields are
  all present, which replaces the `toolLines.label` function. `parallel` is a field-value match, which replaces the
  function at loader.ts:64.
- `activation` is `null` by default, meaning it is inferred: `onTool:task`, `onEvent:core/tool.after`, `onTab:tasks`,
  `onCommand:close`, `onStatus:tasks`, `onEvent:core/memory.collect`. A plugin lists events here only to add
  `onStart`, for timers.
- `orca plugin check` validates the manifest with Zod, rejects duplicates (for example the twice-mapped role in P7),
  generates `contract.ts` (the plugin's types, below), type-checks `main.ts` against it and runs the plugin's tests.

### 4.4 Activation and disposables

`main.ts` exports `activate(host)`. Here is coding-rules, condensed from [main.ts](plugin-architecture/examples/coding-rules/main.ts):

```ts
export const activate: Activate<CodingRulesContract> = async host => {
  const folder = await host.data("conversation");
  const fileOf = (agent: string): string | null => folder.ok ? join(folder.data, `${agent.replace(/[^\w-]/g, "_")}.json`) : null;
  host.on("core/tool.before", async ({ tool, input, caller }) => {
    const required = typeof input.path === "string" ? requiredRules(input.path) : [];
    const loaded = await loadedRules(fileOf(caller.agent));
    const missing = required.filter(rule => !loaded.includes(rule));
    return missing.length === 0 ? { action: "allow" } : { action: "block", reason: `load … then retry this ${tool}.` };
  });
  host.on("core/tool.after", async ({ input, ok, caller }) => { /* record the loaded skill */ return { action: "keep" }; });
};
```

- `host.tool`, `host.on`, `host.command`, `host.tab`, `host.status`, `host.box` and `host.every` each return a
  `Disposable`. The host keeps them per plugin. On reload, disable or host exit it disposes them in reverse order
  (timers cleared, handlers dropped), then drops the module. A plugin with something extra to clean up registers
  `host.on("core/host.stopping", …)`.
- A handler registered for something the manifest does not declare is an activation error. A manifest entry with no
  handler after activation shows as a problem on the Plugins page. The manifest and the code cannot drift silently.
- The `Host<C>` methods are generic over the plugin's generated contract, so `host.tool("task", input => …)` gets
  `TaskInput` and the event names are checked at compile time ([host-api.ts](plugin-architecture/examples/host-api.ts)).

### 4.5 Events: one contract, one `send`, one `on`

- **A contract is a manifest entry.** It has a name `<owner>/<event>`, an `about`, a payload JSON Schema, an optional
  answer schema and `box`. Core events are the same kind of entry in a core manifest. #347's `CORE_EVENTS` is the
  start of one (#347: core-events.ts:10-19).
- **Types.** `orca plugin check` builds one `EventMap` from every installed manifest, as #347 does from Zod (#347:
  cli/plugin.ts:42-45), plus a per-plugin `contract.ts` with `tools`, `sends` and `hears`. The sender (`send`), the
  receiver (`on`) and the frontend (box parts, §4.6) compile against the same generated types. At runtime the host
  validates every payload and answer against the schema, using `z.fromJSONSchema` (Zod 4.6, already a dependency;
  round trip checked in Appendix F). Receivers are never trusted blindly the way #347's `z.custom(() => true)` is
  (#347: contracts.ts:53).
- **One way out and one way in.** `host.send(name, payload)` returns `Result<Answer>`, and `host.on(name, handler)`
  returns the answer. A notification has the answer `null`. An *answerable* event folds the answers of its handlers in
  manifest order:
  - `core/tool.before`: `allow | block | rewrite(input) | ask(question)`. The first `block` wins, `rewrite`s chain and
    `ask` goes to the frontend. This is today's `beforeTool` (hooks.ts:16-30), and the bash `guard` rules collapse into it.
  - `core/tool.after`: `keep | append(text) | replace(ok, text)`. This is today's `afterTool`.
  - `core/request.before` (system, messages, tools → rewritten) and `core/input` (`keep(text) | drop(reason)`) replace
    `beforeRequest` and `onInput`. Nobody uses them today (P4), so they are kept but stay behind the hook filter.
  - `core/memory.collect`, `core/retention.settled`, `core/retention.purge`, `core/agent.launch` / `alive` / `stop` /
    `attach` (runners) and `core/conversation.removing` replace `memory`, `retention`, `runner` and `remove`.
  - Notifications: the #347 set (`core/agent.started`, `…stopped`, `turn.*`, `compaction`, `plugin.*`) plus
    `core/tick`.
- **Plugin to plugin** goes through the same calls. All plugins share one host, so delivery is an in-process call with
  validation. Services (`provides`/`uses`/`call`) become answerable plugin events; nobody uses them today.
- **Ordering and limits.** Per sender, events are delivered in order. Each handler gets a timeout: 5 s for a hook,
  configurable for a tool, the tool's own timeout for tools. A handler that throws or times out counts as `block` for
  `tool.before` and as `keep` everywhere else, and its plugin gets a problem entry. Payloads are capped at 16 KiB, as in
  #347 (#347: blocks.ts:7).

### 4.6 The UI as data: boxes, tool views, tabs and status

- **Boxes.** An event with `"box": true` gets its box from `host.box(name, payload => Box)`. That function runs in the
  host when the event is sent, and the resulting `Box` is stored in the transcript as data. #347 already has the
  `block` entry and the caps (#347: blocks.ts). The TUI draws a fixed set of parts:
  - `text` (spans with tone, bold and link);
  - `fields` (key and value rows);
  - `table`;
  - `status` (label and tone);
  - `progress` (done/total);
  - `buttons` (each one runs a command with arguments).

  Width-dependent layout belongs to the TUI. Old boxes still draw after their plugin is removed, because the parts are
  stored. The frontend's contract is the part schema, which is fixed and versioned by the core. It is not each plugin's
  payload. (This differs from #347, where the TUI renders payloads; decision D3.)
- **Tool views.** At call start the TUI fills the manifest's `label` templates from the input, with no call to the
  host. At the end the tool's reply carries `view: { summary, failed, fold }`. The core stores it in the transcript next
  to the tool result. `toolLines`, `folds` and the global `registerToolLine` go away (toolview.ts:32).
- **Tabs** are `host.tab(id, { rows, details })`. Rows and sections are already plain data (types.ts:105-106). Actions
  are manifest entries that name a command plus arguments (`{row}`), with an optional `confirm` the frontend asks.
- **Status counts** are `host.status(id, () => n)`. The TUI asks for them on refresh (one socket call for all counts)
  and labels them with the manifest's `one` and `many` templates.
- **Frontend requests.** A command can ask for input with `ui.confirm`, `ui.pick` or `ui.input`. These are requests
  from the host to whichever frontend started the command: TUI dialogs, a TTY prompt for the CLI, or `--yes` /
  `--answer` flags when there is no TTY. They replace `UiHost`, and `note`/`say`/`open`/`attach` become the command's
  `Result<string>` plus a typed `attach` answer, which is already data (types.ts:156).

### 4.7 Commands are CLI commands

A manifest command `close` on plugin `tasks` is `/tasks close 3` in the TUI and `orca tasks close 3 [--conversation id]`
from the shell. Both send the same `command` request to the host. The agent guide lists every plugin command with its
CLI form instead of "TUI-only" (guide.ts:59). Namespacing by plugin removes the silent first-one-wins collisions
(commands.ts:230-239). Core commands stay in the shared `COMMANDS` table, which #348 already uses for `reload`.

### 4.8 Reload

`orca reload [--conversation id]`, `/reload` and the line in the `orca` skill (#348) stay as they are. What happens
underneath:

1. The host stops taking new calls.
2. It answers in-flight calls with "reloading; retry".
3. It disposes everything.
4. It re-reads the manifests and re-hashes.
5. It execs a fresh `orca host`, so there is no module cache to purge.

Agents pick up changed *manifests* (prompt lines, tool specs) at their next session start, as today. The reload summary
from #348 (`reloaded: N plugins (changed: …)`, #348: channel.ts) is reused as is.

## 5. Every current slot and what replaces it

| Today (types.ts) | Replacement |
|---|---|
| `name`, `description` | manifest `name`, `description` (+ `version`) |
| `tools[].tool.spec` / `roles` / `replaces` | manifest `tools[]` (name, description, input schema, roles, `replaces`) |
| `tools[].tool.run` | `host.tool(name, (input, caller) => ToolReply)` |
| `tools[].tool.parallel` (fn) | manifest `parallel` field match |
| `prompt`, `skills`, `storage` | manifest, unchanged in meaning |
| `hooks.beforeTool` | manifest `hooks` filter + `on("core/tool.before")` → allow/block/rewrite/ask |
| `hooks.afterTool` | `on("core/tool.after")` → keep/append/replace |
| `hooks.beforeRequest`, `hooks.onInput` | `on("core/request.before")`, `on("core/input")` (unused today) |
| `guard` (bash rules with functions) | `on("core/tool.before")` filtered to `bash` (unused today) |
| `bundles` | manifest `bundles` (already pure data: name, role, prompt, plugins) (unused today) |
| `retention` (tab, days, settled/locate/purge) | manifest `retention` (tab, days) + `on("core/retention.settled" / ".purge")`; `locate` folds into `settled` items' `path` |
| `provides` / `uses` / `links.call` | answerable plugin events; `uses` → declared `hears` (unused today) |
| `emits` / `on` / `defineEvent` / `links.emit` (#347) | manifest `events` + `host.send` / `host.on` |
| #347 `display { title, model, render }` | `"box": true` + `host.box(event, payload => Box)` (parts) |
| `ui` / `background` module paths | gone: one `main` |
| `PluginUi.tabs` (rows, details, actions) | manifest `tabs` + `host.tab(id, { rows, details })`; actions → commands |
| `PluginUi.counts` | manifest `status` + `host.status(id, count)` |
| `PluginUi.commands` (TUI-only) | manifest `commands` + `host.command`; also `orca <plugin> <command>` |
| `PluginUi.toolLines` | manifest `tools[].view.label` templates + `ToolReply.view.summary/failed` |
| `PluginUi.folds` | manifest `tools[].view.fold` + `ToolReply.view.fold` |
| `UiHost` (note, confirm, input, pick, say, open, attach) | command `Result<string>` + frontend requests `ui.confirm/pick/input`; `attach` as data |
| `PluginBackground.watchers` | `host.every(ms, run)` (with `onStart` activation) or `on("core/tick")` |
| `PluginBackground.memory` | manifest `memory.title` + `on("core/memory.collect")` |
| `PluginBackground.runner` | manifest `runner: { name }` + `on("core/agent.launch" / ".alive" / ".stop" / ".attach")` |
| `PluginBackground.stop` | `Disposable`s (+ `core/host.stopping` if needed) |
| `PluginBackground.remove` | `on("core/conversation.removing")` |
| `PluginContext`, `LinkContext`, `BackgroundContext`, `ToolContext` | one `Host` (plugin-wide) + per-call `Caller` (agent, role, branch, cwd, signal) |

## 6. Proof: tasks and coding-rules ported

The files under [examples/](plugin-architecture/examples/) are **illustrative and not run**. Nothing loads them, and
`host-api.ts` is a type-only stand-in for the proposed `orca/host` module. They pass this repository's `tsc --noEmit`
and `eslint`. `contract.ts` shows what `orca plugin check` would generate. `tasks/store.ts` is copied unchanged
except for its import path.

| Plugin | Before (installed, ~/.orca2/plugins) | After (hand-written) | Generated |
|---|---|---|---|
| tasks | index.ts 181 + ui.ts 83 + background.ts 16 + retention.ts 27 + store.ts 73 = **380** | plugin.json 42 + main.ts 178 + store.ts 73 = **293** | contract.ts 25 |
| coding-rules | index.ts **98** | plugin.json 15 + main.ts 57 = **72** | contract.ts 10 |

Where the lines went:

- Tasks loses three entry modules and three context types. The tool input is typed and validated from the schema, so
  `text()`, `numberOf()`, `parseStatus` and the "unknown action" branch disappear. `toolLines` and `folds` become
  manifest templates plus `view`. The close action and its confirm become a manifest command (now also
  `orca tasks close 3`).
- coding-rules no longer checks `call.name`, because the manifest filter sends it only `write`/`edit`/`skill`. Its
  duplicate `reviewer` prompt line is gone.

What did not get simpler: tasks' tree `outline` and `details` are the same code, because they were already data
producers. `linkPR` is unchanged. One behaviour changes: a model that sends `task: "#3"` now gets a schema error
instead of today's lenient parse.

## 7. What happens to #347 and #348

Recommendation: **merge both first, then build this on top.**

- **#348 (`orca reload`)**: merge as is. The command, the `/reload` entry in the shared table, the skill line, the
  plugin hashes in `status.json` and the reload summary all survive. Only the mechanism moves from "restart the daemon
  after the turn" to "restart the host now" (phase 2).
- **#347 (events and boxes)**: merge. None of the 10 installed plugins uses `emits`, `on` or boxes (Appendix E), so
  the API that will be replaced has no users yet. The parts that carry forward:
  - the contract-per-name model;
  - `CORE_EVENTS` and the core emit points in agent/daemon;
  - the `EventMap` generation in `plugin check`;
  - the transcript `block` entry with its caps and sanitising;
  - listeners running in one process.

  The parts that get replaced: the TUI `render(payload, width)` (by parts), the `events/` file queue (by the socket,
  kept as the down-host spool) and the Zod-in-code contract (by the manifest; see D2). The alternative, folding #347
  into phase 3 without merging, delays boxes for the user and saves little: the TUI render path is small (#347: blocks.ts:74-99 and tui/view.ts:105-111).
  Mark `display.render` as provisional in the `orca-plugin` skill if it merges.

## 8. Migration

| Phase | Change | Installed plugins |
|---|---|---|
| 0 | Merge #347 and #348. `orca plugin check` writes a `plugin.json` *derived* from today's `index.ts`, and the core starts reading it for the prompt, specs, approval page and `/help`, with `index.ts` as the fallback. | nothing breaks |
| 1 | `orca host` with a **legacy adapter**: the host imports old-style `index.ts`, `ui.ts` and `background.ts` and serves them over the socket. Workers, the daemon and the TUI stop importing plugin code. Tool views are computed in the host and stored in the transcript. | no source changes; behaviour differences below |
| 2 | The new API (`plugin.json` + `activate`) works alongside the adapter. `orca reload` restarts the host. Port the 10 plugins; the tasks and coding-rules ports are drafted here. `orca <plugin> <command>` goes live. | ported one at a time |
| 3 | Remove the adapter and the old types (`Plugin`, `PluginUi`, `PluginBackground`, `guard`, services, `render`), update the `orca-plugin` skill and the example fixture (CLAUDE.md requires all three to change together). | old-style plugins stop loading, with a problem entry that names a proposed `orca plugin port` helper |

Phase 1 behaviour differences, per plugin:

| Plugin | Uses (Appendix E) | Phase 1 impact | Phase 2 port |
|---|---|---|---|
| claude-artifacts | tool, prompt, skill | `claude` CLI runs as a child of the host, not the agent; cwd, env and signal are forwarded | small |
| coding-rules | prompt, skills, beforeTool, afterTool | hooks cross the socket only for matching tools; host down → write/edit blocked | drafted (§6) |
| images | tool, retention, tabs, counts, toolLines, folds | tab "open" uses `host.open` → becomes a command result | small |
| pr-watch | prompt, watcher (30 s), tabs, counts | watcher runs in the host instead of the daemon; no change otherwise | small; a good first box user (`pr-watch/blocked`) |
| processes | tool, prompt, watcher (2 s), remove, tabs, counts, toolLines, folds | started processes become children of the host (they are detached already); `tell(owner)` unchanged | medium |
| questions | tool, prompt, tabs (pick/input), counts, toolLines, folds | `host.pick` / `host.input` become frontend requests over the socket | medium (frontend requests) |
| rex | prompt, skill, beforeTool (bash env), runner | bash calls matching `rex` cross the socket; the runner start goes through the host | medium (runner events) |
| sandbox | tool, toolLines | the sandboxed child is spawned by the host; abort follows the caller's socket | small |
| tasks | tool, prompt, storage, afterTool, retention, memory, tabs, counts, toolLines, folds | none visible | drafted (§6) |
| tmux | skill, runner | runner through the host | small |

## 9. Risks and open questions

- **One event loop for every plugin.** A synchronous or CPU-heavy plugin (for example a `spawnSync`) stalls every agent's
  plugin calls in the conversation. Today it stalls only its own process. Mitigations: per-call timeouts, a watchdog
  that restarts a host blocked for more than N seconds, and the `plugin check` lint flags `*Sync` calls. If that is not
  enough, run one host per plugin later; the protocol is the same.
- **Plugin tools move out of the calling agent's process.** Anything that relied on `process.pid`, `process.cwd()` or
  the agent's environment breaks. `Caller` carries cwd and the agent's env (`agentEnv`). Phase 1 runs all 10 plugins'
  tests against the adapter to find these cases.
- **Host lifecycle bugs.** Examples: two hosts racing for a socket, or stale socket files. Use the existing
  storage-lock pattern (lock.ts) and the `ensureDaemon` loop.
- **Manifest and code drift** is caught at activation (§4.4), but only at run time. `plugin check` catches it earlier.
- **Templates creep into a language.** Keep them to `{field}` and first-match lists. Anything else is code in the host
  that returns data.
- **Open:** should agents get manifest changes mid-session (a new prompt line changes the cache prefix; CLAUDE.md asks
  for stable prompts)? The proposal says no: next session.
- **Open:** do `core/tool.before` answers from several plugins need priorities, or is manifest order (alphabetical, as
  `enabledNames` sorts at enable.ts:12) enough?

## 10. Decisions for the user

- **D1. Where the host lives.** Either a separate `orca host` process supervised by the daemon (recommended, §4.2),
  or inside the daemon as the brief proposed. Inside the daemon is simpler, but reload has to wait for turns, workers
  cannot start it safely, and a plugin crash takes down the orchestrator.
- **D2. Where contracts are written.** Either JSON Schema in `plugin.json` with TypeScript generated from it
  (recommended; the core reads it without code), or Zod in a `contract.ts` with `orca plugin build` writing the JSON
  into the manifest. The second option keeps #347's Zod authoring but adds a build step that must stay in sync.
- **D3. What the frontend renders.** Either the host turns the payload into fixed parts that are stored in the
  transcript (recommended), or the TUI renders payloads from manifest templates. Parts make the frontend contract one
  fixed schema. With payload rendering, the TUI depends on every plugin's payload types.
- **D4. #347 and #348.** Merge both now and build on top (recommended, §7), or hold #347 and fold it into phase 2.
- **D5. Fail-closed hooks.** When the host is down, should `tool.before` hooks block (recommended, matching today's
  throw → block), or should agents proceed without plugin gates?

---

## Appendix A. Host protocol (JSON lines over the socket)

```
→ { "id": 7, "kind": "hello", "agent": "worker-x", "role": "worker", "build": "<BUILD_ID>" }
← { "id": 7, "kind": "ready", "plugins": { "tasks": "<hash>" } }
→ { "id": 8, "kind": "tool", "plugin": "tasks", "tool": "task", "input": { … }, "caller": { … } }
← { "id": 8, "kind": "answer", "ok": true, "data": { "ok": true, "text": "…", "view": { … } } }
→ { "id": 9, "kind": "send", "event": "core/tool.before", "payload": { … } }
← { "id": 9, "kind": "answer", "ok": true, "data": { "action": "block", "reason": "…" } }
→ { "id": 10, "kind": "cancel", "of": 8 }
← { "id": 0, "kind": "ui", "request": 11, "ask": { "confirm": "close task #3?" } }      (host → frontend)
→ { "id": 11, "kind": "answer", "ok": true, "data": true }
```

`hello` carries `BUILD_ID`, so a client built from another orca version gets a clear error instead of skew.
`orca pull` hands running hosts over the same way it hands over daemons.

## Appendix B. Core event catalogue (first cut)

| Event | Payload | Answer |
|---|---|---|
| `core/tool.before` | tool, input, caller | allow / block / rewrite / ask |
| `core/tool.after` | tool, input, ok, text, caller | keep / append / replace |
| `core/request.before` | system, messages, tools, caller | same shape, rewritten |
| `core/input` | message | keep(text) / drop(reason) |
| `core/memory.collect` | agent | { title, text } |
| `core/retention.settled` / `.purge` | tab / tab, ids | items / null |
| `core/agent.launch` / `.alive` / `.stop` / `.attach` | launch / conversation / agent / label | runner results (types.ts:149-156) |
| `core/agent.started` / `.reported` / `.stopped`, `core/turn.started` / `.ended`, `core/compaction`, `core/plugin.enabled` / `.disabled` | as in #347 core-events.ts | null |
| `core/tick` | at | null |
| `core/conversation.removing`, `core/host.stopping` | conversation | null |

## Appendix C. Box parts

See `Part` and `Box` in [host-api.ts](plugin-architecture/examples/host-api.ts). The core validates every part and
keeps #347's caps: 16 KiB per box, a 120-character title, 4000 characters of model text and 20 rows on screen, with
sanitised text and only `http(s)`/`mailto` links (#347: blocks.ts:6-9, :31-36). `buttons` run commands, so a click
is the same request as `/plugin command args`.

## Appendix D. Evidence index

- Loading: loader.ts:46-59 (hash walk), :123-156 (validate + import), :167-203 (`availablePlugins`), :192 (approval);
  assemble.ts:35-81; session.ts:88-137; daemon.ts:31-45, :106-111, :136; lifecycle.ts:14-27; context.ts:13-57;
  uis.ts:9-26; tui/plugins.ts:10-21; app.ts:203, :258-262, :573-575, :745, :759; commands.ts:230-239; guide.ts:59.
- Slots: types.ts:11-20 (PluginContext), :22-27 (Links), :29-49 (services, events, listen), :53-63 (hooks),
  :65-96 (Plugin), :104-136 (UI), :140-160 (background); hooks.ts:16-61.
- #347: core/events.ts:16-74 (file queue, drain, box append), plugins/contracts.ts:11-59 (`defineEvent`, `display`,
  `on` with `z.custom`), core-events.ts:10-22, plugins/context.ts:16-75, tui/view.ts:105-111, blocks.ts.
- #348: daemon/daemon.ts:83-96, :185-193; daemon/client.ts:60-78; daemon/channel.ts (`markReload`,
  `reloadSummary`); plugins/loader.ts:145-149; tui/app.ts:261; commands.ts:198-199.

## Appendix E. Slot use by the 10 installed plugins

Counted from `~/.orca2/plugins/*/{index,ui,background}.ts`, test files excluded.

| Slot | Used by |
|---|---|
| tools | claude-artifacts, images, processes, questions, sandbox, tasks |
| prompt | claude-artifacts, coding-rules, pr-watch, processes, questions, rex, tasks |
| skills | claude-artifacts, coding-rules, rex, tmux |
| beforeTool | coding-rules, rex |
| afterTool | coding-rules, tasks |
| retention | images, tasks |
| tabs / counts | images, pr-watch, processes, questions, tasks |
| toolLines / folds | images, processes, questions, sandbox (toolLines only), tasks |
| watchers | pr-watch, processes |
| memory | tasks |
| runner | rex, tmux |
| remove | processes |
| beforeRequest, onInput, guard, bundles, provides, uses, emits, on, commands, stop | **none** |

## Appendix F. Measurements

These were run on 2026-11-30 with Bun 1.4.2 on an Apple M5 Pro. The scripts are kept in the orchestrator's artifacts,
not in the repository.

- Cross-process Unix socket round trip, 2 KB JSON, 2000 calls: p50 0.011 ms, p99 0.028 ms. Connecting: 0.043 ms.
- `z.toJSONSchema` → `z.fromJSONSchema` round trip (Zod 4.6.7) on an object with an integer, an enum and a nullable
  string: it accepts the valid value and rejects the invalid one.

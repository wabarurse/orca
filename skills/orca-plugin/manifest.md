# plugin.json and main.ts

Part of the `orca-plugin` skill: every plugin.json section, the handlers `activate(host)` registers and how to test
them. The loop (new, check, enable, update, reload) is in the skill itself.

## plugin.json

Every section is optional; missing ones are empty. A worked example of every section is
`src/test/plugins/example-host/` in the orca repository; ported real plugins are `src/test/plugins/ported/`.

```json
{ "name": "notes", "version": "1.0.0", "description": "One line the user reads when approving it.", "main": "main.ts", "ui": "ui.ts",
  "contributes": {
    "tools": [{ "name": "note", "roles": ["orchestrator", "worker"], "description": "What it does and when to use it.",
      "input": { "type": "object", "properties": { "action": { "type": "string", "enum": ["add", "list"] }, "text": { "type": "string" } }, "required": ["action"] },
      "parallel": { "action": ["list"] },
      "view": { "label": ["note({action}: {text})", "note({action})"], "fold": { "one": "{n} note", "many": "{n} notes", "opens": "notes" } } }],
    "prompt":   [{ "role": "orchestrator", "text": "One short line on when to use the note tool." }],
    "skills":   ["skills/notes"],
    "storage":  [{ "scope": "conversation", "about": "notes/notes.json: the notes" }],
    "hooks":    [{ "event": "core/tool.before", "tools": ["write", "edit"], "roles": ["worker"] }],
    "events":   { "notes/added": { "about": "a note was added: { id, text }", "payload": { "type": "object", "properties": { "id": { "type": "string" }, "text": { "type": "string" } }, "required": ["id", "text"] }, "box": true } },
    "hears":    ["core/agent.reported", "tasks/merged"],
    "commands": [{ "name": "drop", "description": "drop a note", "args": [{ "name": "id", "type": "string" }], "confirm": "drop note {id}?" }],
    "tabs":     [{ "id": "notes", "title": "Notes", "chord": null, "actions": [{ "key": "d", "label": "drop", "command": "drop", "args": ["{row}"] }] }],
    "status":   [{ "id": "notes", "one": "{n} note", "many": "{n} notes" }],
    "memory":   { "title": "Notes" },
    "retention":[{ "tab": "notes", "archiveAfterDays": null, "purgeAfterDays": 30 }],
    "runner":   null,
    "bundles":  [],
    "providers":[],
    "schemes":  ["note"] },
  "activation": null,
  "repos": [{ "url": "https://github.com/3b1b/manim.git", "commit": "<40-hex commit>", "path": "vendor/manim" }] }
```

- `input` and event `payload`s are JSON Schema. The host validates every tool input and every payload against them
  (a bad input is answered `refused: …` without running your code) and fills absent optional inputs with `null`, so
  the generated `NoteInput` has `text: string | null`.
- Templates (`{field}`) are the only logic: `label` takes the first template whose fields are all present in the
  input; `{n}` is the count; `{row}` the selected row's id; command args by name in `confirm`.
- `parallel`: `true`, `false`, or field values that make a call read-only (run concurrently with others).
- `hooks` filter which calls reach the plugin at all: a call to another tool or role never leaves the agent.
- `activation` is inferred (onTool, onEvent, onTab, onCommand, onStatus). List `"onStart"` only to activate at host
  start, for `every` timers.
- `repos`: external git repositories the plugin needs, pinned to an exact commit (`url` https/ssh, `commit` 40 hex,
  `path` inside the plugin folder). `orca sync` uploads the plugin without them (and without `node_modules`, `.venv`,
  `venv`, `__pycache__`, `dist`, `build`, dotfiles and what `.gitignore` lists); a device installing the plugin clones
  each repo at that commit and shows the URLs in the approval prompt. Keep the folder at `path` out of version control
  of the plugin itself.
- `schemes`: link schemes your ui.ts draws inline in the chat (below): `"note"` claims `[label](note:<target>)`. A
  scheme is lowercase (`[a-z][a-z0-9+.-]`, 2-32 long); `http`, `https`, `file` and `mailto` are built in and cannot be
  claimed.
- `orca plugin check` rejects duplicates (a tool or command twice, the same prompt line twice for one role; `reviewer`
  is a worker; a scheme twice, or one another installed plugin claims) and actions naming undeclared commands.

## main.ts: activate(host)

```ts
import type { Activate } from "orca/host";
import type { NotesContract } from "./contract";

export const activate: Activate<NotesContract> = async host => {
  const dir = await host.data("conversation");
  host.tool("note", async (input, caller) => ({ ok: true, text: `noted ${input.text ?? ""}`, view: { summary: "noted", failed: false, fold: input.text } }));
  host.on("core/tool.before", async ({ tool, input, caller }) => tool === "write" ? { action: "block", reason: "…" } : { action: "allow" });
  host.box("notes/added", note => ({ title: "added", model: `note ${note.id}: ${note.text}`, parts: [{ kind: "text", spans: [{ text: note.text, tone: "normal", bold: true, link: null }] }] }));
  host.command("drop", async ([id], ui) => (await ui.confirm(`really drop ${id ?? ""}?`)) ? { ok: true, data: "dropped" } : { ok: false, error: "kept" });
  host.tab("notes", { rows: async () => [], details: async row => [] });
  host.status("notes", async () => 0);
  host.every(30_000, async () => { await Bun.write(join(dir.ok ? dir.data : "", "beat"), new Date().toISOString()); });
};
```

- Each registration returns a `Disposable`. On reload, disable or host exit the host disposes them in reverse order
  (timers stop, handlers drop). For anything else to clean up, `host.on("core/host.stopping", …)`. A handler for
  something plugin.json does not declare fails activation; a declared tool, tab or command without a handler is a
  problem on the Plugins page.
- `host.on(event, run)` answers: `core/tool.before` → `allow | block(reason) | rewrite(input) | ask(question)` (the
  first block wins, rewrites chain); `core/tool.after` → `keep | append(text) | replace(ok, text)`;
  `core/memory.collect` → `{ title, text }`; `core/retention.settled` → `{ items }`, `core/retention.purge`;
  `core/agent.launch|alive|stop|attach` for a `runner`; notifications (`core/agent.*`, `core/turn.*`,
  `core/compaction`, `core/plugin.*`, other plugins' events listed in `hears`) answer `null`.
- `host.send(event, payload)` sends one of your declared events: it is validated, delivered to every enabled
  listener in the host, and returns their answers. With `"box": true` your `host.box` turns the payload into **parts**
  (`text`, `fields`, `table`, `status`, `progress`, `buttons`) that are stored in the transcript with the payload;
  the TUI draws them unless your `ui.ts` has a component for that event (below), so the box still shows after your
  plugin is gone, and `model` is what the orchestrator reads.
- A tool's `ToolReply` is `{ ok, text, view }`; `view.summary`/`failed` are its line under the call and `view.fold`
  one item for the manifest's fold. Views are stored next to the transcript by the host.
- Commands: `/notes drop n1` (or `/drop n1`) in the TUI and `orca notes drop n1 [--conversation id] [--yes]` from the
  shell send the same request. `ui.confirm/pick/input` reach whichever frontend asked (TUI dialog, TTY prompt,
  `--yes`). `ui.attach(plan)` shows a terminal or a runner's window (a `runner.attach` answer) in that frontend.
- `host.notify(text)` writes the orchestrator's inbox, `host.tell(agent, text)` an agent's, and `host.agents()` lists
  the conversation's agents. `host.runner()` is the runner `/mux` chose (plain when none), `host.runnerNamed(name)` an
  enabled runner plugin's runner or `null`: start a command in its window with `runner.start(launch)`, then `alive`,
  `stop` and `attach` it by the launch's `agent` label.
- Handlers get 30 s; a `tool.before` handler that throws or times out blocks the call. When the host is down (it
  crashed and cannot start) `tool.before` hooks block (fail closed), `tool.after` passes the result with a notice and
  plugin tools answer `plugin host unavailable: …`.
- One event loop runs every plugin of the conversation: never block it (`*Sync` calls, busy loops). A host that
  answers nothing for 30 s while a call waits is killed and started again; every call in flight then fails. Your tool
  runs in the host, not the agent: use `caller.cwd` and `caller.data`, not `process.cwd()`.
- A rejection nobody handles or a throw outside a handler is written to `logs/host.log` and the host keeps serving;
  await or catch your promises all the same. A status count gets 5 s and is not asked again while it runs.
- When the host restarts during a call (`orca reload`, a crash), `tool.before` is asked again on the new host, so
  it must give the same answer when asked twice; a tool call and `tool.after` are not repeated.

## ui.ts: components the TUI draws

`"ui": "ui.ts"` names a file that only the TUI imports (never the plugin host, agents, the daemon, `orca -p` or the
CLI). It draws your boxes and tabs with OpenTUI renderables; tools, hooks, timers, commands and providers stay in
`main.ts`. The TUI imports it lazily (the first box of yours on screen, or when your tab opens), and only when the
folder still has the approved hash the host loaded (`orca plugin update` + `orca reload` after a change). Import
renderables and types from `orca/ui` only (it re-exports `BoxRenderable`, `TextRenderable`, `ScrollBoxRenderable`,
`StyledText`, `RGBA`, `TextAttributes`, `t`, `fg`, `bg`, `bold`, `dim`, `italic`, `underline` from the TUI's own
OpenTUI), never `@opentui/core`.

```ts
import { bold, BoxRenderable, fg, StyledText, TextRenderable, underline, type Components, type TabComponent } from "orca/ui";
import type { NotesContract } from "./contract";

const notes: TabComponent = ({ ctx, width, height, theme, actions }) => {
  const root = new BoxRenderable(ctx, { flexDirection: "column", width, height });
  const list = new TextRenderable(ctx, { content: "" });
  root.add(list);
  const load = (): void => { actions.rows("notes").then(rows => { list.content = rows.ok ? rows.data.map(r => r.name).join("\n") : rows.error; ctx.requestRender(); }, () => undefined); };
  load();
  return { node: root, hint: "d drop", key: key => key.text === "d", resize: (w, h) => { root.width = w; root.height = h; }, refresh: load, dispose: null };
};

export const components: Components<NotesContract> = {
  boxes: { "notes/added": ({ ctx, data, theme }) => new TextRenderable(ctx, { content: new StyledText([bold(fg(theme.accent)(data.text))]) }) },
  tabs: { notes },
  inline: { note: ({ label, target, theme }) => ({ spans: [fg(theme.accent)("◆ "), underline(label)], onClick: actions => { actions.note(`note ${target}`); }, onHover: null }) },
};
```

- A box component gets `{ ctx, data, title, width, theme, actions, plugin }` and returns a renderable, or
  `{ node, dispose }` when it holds a timer or subscription (`dispose` runs when the chat drops the box). `data` is
  the saved payload, checked against the event's `payload` schema first. It is drawn inside the `from plugin …`
  frame, at most 20 rows (the rest is cut), and drawn again when the width or the plugin's hash changes. The saved
  parts are shown instead when the plugin is off, gone or not approved, ui.ts does not load, the data does not match,
  the component throws or returns no renderable, or one render takes over 50 ms (that box kind then stays on its
  parts until the TUI restarts). All boxes drawn in one frame share 100 ms: past it the rest show their parts until
  the next resize. Reasons go to the chat's `logs/ui.log` and once to the TUI's status line.
- A tab component is a whole page below the tab line: it gets `{ ctx, width, height, theme, actions, plugin }` once
  when the tab opens and returns `{ node, key, resize, refresh, dispose, hint }`. `key(key)` sees every key but Esc
  first and returns `true` when it used it (otherwise `q`, Tab, h/l and 1-9 move between pages); mouse handlers on
  your renderables (`onMouseDown`, `onMouseScroll`, …) get clicks and the wheel directly. `refresh` runs every 2 s
  while the page is open, `resize` on a terminal resize, `dispose` when the page closes or turns; `hint` is read once
  and shown in the status line. Building the view and each `key`, `refresh` and `resize` get 250 ms; one that throws
  or takes longer ends the component and the page shows the host's `host.tab` rows, so keep that provider as the
  fallback.
- An inline link is a markdown link the model writes in a reply, `[app.ts](note:n1)`, whose scheme is in your
  `schemes`. Tell the model the syntax with a fixed `prompt` line (no dates or counts in it, so the prompt cache
  holds). The TUI calls `inline[scheme]` with `{ label, target, url, theme, plugin }` (`target` is the URL after
  `scheme:`, `plugin.directory` the chat's folder) and draws the returned `{ spans, onClick, onHover }` in place of
  the link, inside the paragraph or list item: `spans` are strings or `fg(...)`/`bold(...)` chunks, one line of at
  most 60 columns (newlines are dropped, spaces do not wrap). The render and `onHover` must have no side effects:
  they run on every redraw and whenever the pointer passes, on text the model wrote. Only `onClick(actions)` acts;
  `onHover(note)` may only show a hint with `note(text)`. Both get 250 ms (start async work and return); with both
  `null` the text is not clickable. Links in code spans and code blocks stay text, and a link whose scheme no enabled
  plugin's ui claims renders as before (`label (url)`). A claimed link shows its label alone, dim and underlined with
  no action, while ui.ts is not approved, loading or failed to load, or when the component is missing, throws or
  returns no view. A link drawn once is kept (it is not drawn again until your plugin changes). One render over 20 ms,
  or links that together go over the frame budget, show labels and only the blocks that fell back are tried again on
  the next frame; 3 such misses (or slow or throwing clicks) within a minute keep that scheme on labels. Rendering never changes
  the saved reply, so old chats draw the same way. When two enabled plugins claim one scheme, the first by name
  keeps it.
- Limits are measured, not enforced: orca runs your code on the TUI's thread and checks the time after it returns,
  so a synchronous endless loop hangs orca and cannot be stopped. A throw that escapes (a rejected promise nobody
  catches, a throwing timer or mouse handler, also of a string or number) is traced to your plugin: by the component,
  key, timer or promise of yours it came from, by the renderable a mouse handler sits on, or by its stack. It is
  logged, your boxes go back to their parts and your tab to its rows, and orca keeps running. One that cannot be
  traced (for example a throw inside `queueMicrotask`, where Bun loses track) is logged as orca's in
  `.runtime/tui.log`. A `dispose` that throws is logged too. Catch in your handlers
  all the same.
- The TUI bundles ui.ts with its relative imports (`Bun.build`, `orca/*` kept external) from the very bytes it hashed
  into `.runtime/ui/<name>-<hash>-<build>.js` (with a `.sha256` it checks on every use) and imports that file, so an
  updated plugin never mixes old and new modules and a lazy `import("./x.ts")` inside ui.ts is part of the approved
  hash. ui.ts may import only `orca/*`, `node:` / Bun built-ins and files of its own folder: an import from
  `node_modules` or outside the folder is not in the hash, so the ui is refused (its boxes show their parts). Bundles
  unused for 7 days are deleted when another one is built.
- `actions`: `command(name, args)` runs your declared command through the host (its `confirm` and `ui.*` dialogs
  show in the TUI); `tool(name, input)` runs one of your tools as the user the way an agent's call runs: every
  enabled plugin's `core/tool.before` first (a block refuses it, an ask shows a yes/no dialog, a host that does not
  answer refuses it), then `core/tool.after`, with a `tool` span in `spans.jsonl`. The tool's `roles` must include
  `orchestrator` (the user's role) and your plugin must still be on; the call is cancelled when your tab closes, your
  box's block leaves the chat (not on a redraw or resize), the chat is cleared (a call from an inline link's
  `onClick`), your plugin faults or is turned off, the chat closes, or
  the user presses Esc in that chat; `rows(tab)` / `details(tab, row)`
  ask your `host.tab` provider, `data(scope)` is your data folder, `open(url)` opens an http(s)/mailto link,
  `note(text)` flashes a line.
- `theme`: `text`, `muted`, `faint`, `accent`, `border`, `surface`, `tones` (normal, good, warn, bad, dim) as hex, and
  `colour` (false under `NO_COLOR`).
- Test components with `orca/ui/testing`: `drawBoxForTest(component, data, width, actions)` gives the drawn text,
  `drawInlineForTest(component, label, url, actions)` the drawn text with `click()` and `hover()` (the hint notes),
  `openTabForTest(component, width, height, actions)` a probe with `frame()`, `press(name, text)`, `resize`,
  `refresh`, `hint`, `failed`, `close`; `fakeActions()` records the calls. `orca plugin check` type-checks ui.ts
  against `orca/ui` and runs these tests.

## Model providers

Only the Claude and OpenAI logins (subscription and API key) are built in; every other model provider is a plugin
(the user's `openrouter`, `ollama`, `external`). A provider is data in plugin.json plus four handlers:

```json
"providers": [{ "name": "echo", "label": "echo server", "about": "an OpenAI-compatible server (models echo:<id>)",
  "prefix": "echo:", "namespaced": false, "login": ["url", "key"],
  "url": { "default": null, "example": "http://localhost:8080/v1" },
  "settings": [{ "name": "context", "about": "the context window when the server does not say", "type": "integer" }],
  "account": "echo ({url})", "suffixes": [], "tag": null, "effort": false, "fast": false,
  "summaryEffort": "low", "summaryRoom": "window", "slowMs": null, "search": false }]
```

- Routing: a model id goes to the provider whose `prefix` it starts with (longest first), else an id with a `/` to the
  one provider with `namespaced: true` (OpenRouter-style `vendor/model`), else `claude*` to Anthropic and the rest to
  OpenAI. Exactly one of `prefix` (lowercase, ending in `:`) or `namespaced` is set; `anthropic`, `openai`, `gemini`
  and `none` are kept by the core. A plugin that is off in the bubble serves nothing: its ids are refused with what
  to turn on.
- `login` lists the kinds, the first being the default: `oauth` (the plugin runs the browser flow), `key` (`--key`, the
  core asks for the key hidden), `url` (`--url <address>`, the core asks with `url.default` prefilled; with `key` also
  listed, `--key` adds a key). `settings` become `--<name> <value>` flags. `orca login <name> [profile] [flags]`,
  `/login` (picker), `/logout <name> <profile>`, `/accounts` and the selection (`<name>Account` in config.toml) are the
  core's; logins need a chat (they run in its plugin host).
- Accounts are files the plugin writes with `writeStored(name, profile, value, signal)` and reads with
  `readStored(name, profile)` (`~/.orca/.runtime/auth/api-keys/<name>/<profile>.json`, 0600). `/accounts` lists each
  file as `<name>:<profile>`, described by the `account` template over its fields (`{label}`, `{name}` too); a file
  the template cannot fill counts as not signed in. Never put a secret in the template.
- `suffixes` (routing variants like `:nitro`) and `tag` (a default tag like `:latest`) only widen what `/model <id>`
  accepts against the model list. `effort`/`fast`: whether `/effort` and `/fast` are allowed. `summaryEffort`: the
  effort sent with summaries when the model reports none. `summaryRoom: "window"` lets summaries use the whole
  remaining window as `max_tokens` (local servers); `slowMs` raises the 5 min timeout of one background summary part.

```ts
import { chatClient, readStored, writeStored, z } from "orca/plugin";

host.provider("echo", {
  models: async (profile, signal) => [{ id: "echo:coder", context: 131072, efforts: null, fast: null, detail: null, preferred: true }],
  complete: async (request, stream) => chatClient({ name: "echo", account: `echo:${request.profile}`, baseURL, apiKey,
    wireModel: model => model.slice("echo:".length), thinkTags: true, extraBody: () => ({}), maxTokens: () => null },
    { idleMs: null, totalMs: null, backoffMs: null }).complete(request, stream),
  login: async (login, ui) => { ui.say("checking…"); await writeStored("echo", login.profile, { url: login.url }, ui.signal); return { ok: true, data: "saved" }; },
  warning: async (profile, model, signal) => null,
  search: null,
});
```

- `models(profile, signal)`: the account's models now. `context` feeds the window, `efforts`/`fast` the `/effort` and
  `/fast` choices, `detail` the `/model` picker line, the first `preferred` one is chosen when the user switches to the
  account. The core caches nothing between processes; list live.
- `complete(request, stream)`: `request` is `{ model, profile, system, messages, tools, maxTokens, format, settings,
  cacheScope, signal }` (Anthropic-shaped messages and tools); answer a `Turn` (`content` blocks, `stop`, `usage`
  `{ input, cachedInput, cacheWriteInput, output, reasoning }`, `inputTokens`, `completion`). While it runs send
  `stream.text(delta)` for the answer, `stream.token()` once at the first token (it is the trace's ttft),
  `stream.notice(text)` for a chat notice and `stream.retry(event)` per retry. Throw a `ModelRequestError` (from
  `orca/plugin`) to keep the core's error kinds (restart after an interrupted stream, the model-list hint on a 404).
  The deltas go over the host socket as they come; the agent writes the trace line, so usage and cache tokens land
  in `traces.jsonl` like a native provider's.
- `chatClient(endpoint, limits)` is the core's Chat Completions client (streaming, tool calls, `reasoning_content`
  and `<think>` blocks as thinking, image parts, retries and idle/total deadlines, rate-limit coordination per
  account): an OpenAI-compatible provider is the handlers above around it. `chatBody`, `chatMessages`,
  `readChatStream`, `thinkSplit`, `mapImages`, `serverAddress` (https, http only for loopback) and `loginOAuth` (PKCE
  with a local callback) are exported too.
- `login(login, ui)`: `login` is `{ profile, kind, url, key, settings }` (what the core collected); check it once,
  save with `writeStored`, answer the line the user reads. `ui.say(text)` prints, `ui.browse(url)` opens a browser in
  the frontend that asked and answers false when it could not (over ssh, say), `ui.signal` is its cancel (Esc in the TUI). `warning(profile, model, signal)`: a line shown
  after `/model` and `/accounts` (a small context, say), or `null`. `search`: `null`, or web search for the
  `web_search` tool when `"search": true`.
- When the host cannot start, a turn on a plugin provider fails with `<name> (plugin <plugin>) did not answer: …; orca
  reload restarts the plugin host`. When it is lost mid-stream (`orca reload`, `orca pull`, a crash), the turn is asked
  again on a new host after 2 s and 8 s, like an interrupted native stream.
- A plugin that contributes only `providers` is left out of the system prompt's "Plugins on in this bubble" list:
  agents have nothing of it to call, and the prompt (and its cache) stays what it was before the provider moved out of
  the core. Add any other contribution and it is listed.

## Tests (plugin.json shape)

`orca/plugin/testing` has `loadManifestPlugin(dir, conversation)`, the same adapter the host uses:

```ts
const chat = await createConversation(import.meta.dir, "t");
const plugin = unwrap(await loadManifestPlugin(import.meta.dir, chat.id));
expect((await plugin.tool("note", { action: "list" }, toolContext(chat.id, import.meta.dir))).content).toBe("no notes");
```

A provider: `callProvider(plugin, "echo", "models" | "complete" | "login" | "warning", params)` answers `{ answer,
deltas, said, browsed }` (the stream deltas, `ui.say` lines and `ui.browse` urls). Run it in `tempHome(...)` so
`writeStored` writes a temporary home.


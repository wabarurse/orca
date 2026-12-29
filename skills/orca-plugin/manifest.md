# plugin.json and main.ts

Part of the `orca-plugin` skill: every plugin.json section, the handlers `activate(host)` registers and how to test
them. The loop (new, check, enable, update, reload) is in the skill itself.

## plugin.json

Every section is optional; missing ones are empty. A worked example of every section is
`src/test/plugins/example-host/` in the orca repository; ported real plugins are `src/test/plugins/ported/`.

```json
{ "name": "notes", "version": "1.0.0", "description": "One line the user reads when approving it.", "main": "main.ts",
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
    "links":    [{ "pattern": "(?<=\\bnoted )n\\d+", "command": "show", "env": [] }],
    "memory":   { "title": "Notes" },
    "retention":[{ "tab": "notes", "archiveAfterDays": null, "purgeAfterDays": 30 }],
    "runner":   null,
    "bundles":  [] },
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
- `links`: text in the chat (replies, tool lines, boxes) that matches `pattern` (a JavaScript regular expression,
  matched with the `u` flag on each drawn row) is underlined, and a click runs `command` with the values of the TUI's
  environment variables `env` first and the matched text last (declare the command's last arg as `rest`). A link is
  shown only while every variable in `env` is set to one word, so `["REX_BLOCK"]` limits it to a TUI inside Rex.
  Web links win where both match.
- `repos`: external git repositories the plugin needs, pinned to an exact commit (`url` https/ssh, `commit` 40 hex,
  `path` inside the plugin folder). `orca sync` uploads the plugin without them (and without `node_modules`, `.venv`,
  `venv`, `__pycache__`, `dist`, `build`, dotfiles and what `.gitignore` lists); a device installing the plugin clones
  each repo at that commit and shows the URLs in the approval prompt. Keep the folder at `path` out of version control
  of the plugin itself.
- `orca plugin check` rejects duplicates (a tool or command twice, the same prompt line twice for one role; `reviewer`
  is a worker) and actions naming undeclared commands.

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
  (`text`, `fields`, `table`, `status`, `progress`, `buttons`) that are stored in the transcript; the TUI only draws
  parts, so the box still shows after your plugin is gone, and `model` is what the orchestrator reads.
- A tool's `ToolReply` is `{ ok, text, view }`; `view.summary`/`failed` are its line under the call and `view.fold`
  one item for the manifest's fold. Views are stored next to the transcript by the host.
- Commands: `/notes drop n1` (or `/drop n1`) in the TUI and `orca notes drop n1 [--conversation id] [--yes]` from the
  shell send the same request. `ui.confirm/pick/input` reach whichever frontend asked (TUI dialog, TTY prompt,
  `--yes`).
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

## Tests (plugin.json shape)

`orca/plugin/testing` has `loadManifestPlugin(dir, conversation)`, the same adapter the host uses:

```ts
const chat = await createConversation(import.meta.dir, "t");
const plugin = unwrap(await loadManifestPlugin(import.meta.dir, chat.id));
expect((await plugin.tool("note", { action: "list" }, toolContext(chat.id, import.meta.dir))).content).toBe("no notes");
```


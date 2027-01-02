# orca

The harness: a small core plus plugins. `README.md` is for users; developer notes live here. Bun + TypeScript; use
`bun` for everything (`bun test`, `bun run check`, `bun run lint`, `bun src/cli/main.ts`), run from the repository
root. No Node, npm or vite. The binary is `orca`; this was `orca2` under `v2/` until v1 was removed.

Rules:
- Every relative import stays inside the repository (`src/independence.test.ts`).
- Home is `~/.orca` (`ORCA_HOME` overrides it); tests always get a temporary `ORCA_HOME` (the preload). Never touch
  the real home in tests or validation: installation, `orca pull` and `bun run migrate-home` are checked against
  temporary homes only (`migrate-home --dry-run --home <tmp>`).
- Types: required fields with `null`, empty lists or unions, not optional `?` fields, in new code.
- TypeScript: no `any`, `as` casts or `!` (use `unknown` and check it); `type`, never `interface`; outside data is
  parsed with Zod; explicit checks (`count > 0`, `x !== null`), never truthiness; every promise awaited or handled;
  every `switch` over a union covers all cases; no comments (`@ts-ignore`, `@ts-expect-error` and `eslint-disable`
  included; inline ESLint config is off). Expected failures return the one `Result` (`src/config/result.ts`:
  `ok`/`fail`) instead of throwing. The gate is `tsc --noEmit && eslint . --max-warnings 0 && bun test`; never
  weaken `tsconfig.json`, `eslint.config.ts` or the `package.json` scripts to pass it.
- `typescript` is aliased to TypeScript 6 (`@typescript/typescript6`) so `tsc` and typescript-eslint share it.
- Layers point down: config < api < core < tui · cli. No plugin lives in this repository: plugins are the user's,
  in `~/.orca/plugins/` (or a trusted folder's `.orca/plugins/`), and import orca only through `orca/plugin`
  (`src/core/plugins/api.ts`, provided at load by `src/core/plugins/modules.ts`; `orca2/plugin` and
  `orca2/plugin/testing` stay registered there as deprecated aliases for plugins written for orca2). What a plugin
  needs from the core is exported there. A plugin.json `ui` file (`ui.ts`) is the one exception to "the host is the
  only importer": only the TUI imports it (`src/tui/plugin-ui/`: lazily, after checking the folder still has the
  approved hash the host loaded, bundled with `Bun.build` from the hashed bytes into `.runtime/ui/<name>-<hash>-<build>.js` with a `.sha256` checked on
  every use; imports outside the folder or from node_modules are refused; bundles unused for 7 days go on the next build), through `orca/ui` (`src/tui/plugin-ui/api.ts`, OpenTUI renderables re-exported from
  the TUI's own copy, registered by `src/tui/plugin-ui/modules.ts`; `orca/ui/testing` for plugin tests). It exports
  `components: { boxes, tabs, inline }`; a box whose component is missing, failing or slow falls back to its saved parts, a tab
  to its `host.tab` rows, an inline link (a markdown link in a reply whose scheme the plugin claims in plugin.json
  `schemes`, drawn by `src/tui/plugin-ui/inline.ts` while the markdown renders) to its label; a throw that escapes it (traced by the plugin callback it came from through an AsyncLocalStorage,
  the renderable a mouse handler sits on, or the stack; `src/tui/plugin-ui/faults.ts`) is logged instead of ending
  the TUI, and one of no known plugin goes to `.runtime/tui.log` as orca's. Known gaps (Bun/OpenTUI, no crash either way): Bun drops
  the context in `queueMicrotask`, so a throw there is logged as orca's; OpenTUI timers that bypass the renderer's
  `clock` (clipboard poll, scrollbox arrow repeat, tree-sitter init), first started inside a plugin call, keep that
  plugin's context, so a core error thrown from them is blamed on the plugin. `actions.tool` runs through the same dispatch as an agent's call (`src/core/host/user-tool.ts`:
  tool.before/after hooks, a span). Agents, the daemon, the host, `-p` and the CLI never import it.
- Keep tool descriptions and role prompts stable (the prompt cache depends on them); plugin prompt lines too.
- The system prompt is rebuilt on every request (`src/core/system-prompt.ts`): the built-in role prompt
  (`src/core/prompt.ts`: environment only, no preferences, except the reply tone in `<tone>`, which is for every agent
  and the user asked to be built in; orchestrator and worker differ only in `<workflow>`), then
  `~/.orca/system-prompt.md` (created with one comment line on first run, never overwritten; `orca prompt
  show|path|add`), then the bubble's behavior lines (rules for that bubble only; rules for every agent go through
  `orca prompt add`), then plugin prompt lines. Working directory, git branch, platform and date go in the
  `environment` reference section (`src/core/knowledge.ts`), not the system prompt.
- A new manifest section or core event goes into `src/core/host/manifest.ts` / `src/core/host/api.ts`, the
  `orca-plugin` skill (`skills/orca-plugin/manifest.md`) and the example plugin (`src/test/plugins/example-host`,
  plugin.json + main.ts, a test fixture) together. The older shape (`src/core/plugins/types.ts`, fixture
  `src/test/plugins/example`) is kept loading through the host's legacy adapter (`src/core/host/legacy.ts`, which
  derives a manifest from it); change it only to keep existing plugins working.
- `install.sh` clones the app into `~/.orca/.runtime/app` and runs `bun run install:local`, which builds
  `dist/orca` and installs `~/.local/bin/orca` atomically with a receipt (`src/core/install/installation.ts`).
  `src/cli/scripts/` holds the run-and-exit scripts: `build.ts`, `install.ts`, `pull.ts`, `clean.ts` and
  `migrate-home.ts` (the one-off `~/.orca2` → `~/.orca` cutover; it never runs at startup).
  Copy the runtime only with `git clone --no-hardlinks ~/.orca/.runtime/app <dir>`: a plain local clone hard-links
  its objects. `orca pull` accepts hard-linked files inside the runtime's `.git`, but refuses them everywhere else.

From a checkout:

```bash
bun install
bun run install:local                  # build dist/orca and install ~/.local/bin/orca
bun src/cli/main.ts login anthropic personal    # or openai personal; --import copies an existing Claude Code / Codex login
bun src/cli/main.ts                    # TUI for the current folder's conversation (bun run dev)
bun src/cli/main.ts -p "task" --json   # headless: every event as JSON lines
bun run check && bun run lint && bun test
```

`orca pull` fast-forwards the clone to origin/main, rebuilds, reinstalls and hands running daemons over;
`orca clean --preview` scans once and saves the plan (`.runtime/clean-plan.json`, valid 15 min, same home) and lists it; `orca clean` asks and then applies exactly that plan, re-checking each item (still there, same stamp, nothing live in it) and keeping what changed, and scans itself only without a fresh plan. The scan reads files synchronously, runs retention in a short-lived in-process plugin host only for chats whose enabled plugins keep something (never an `orca host` per chat), and writes nothing but the plan.
Chats are rarely deleted, so what grows is picked up by age, in live chats too (`src/core/clean-agents.ts`): a
finished worker's worktree goes with `git worktree remove` + prune when no agent of that branch runs or has mail,
its agents ended 7 days ago or more, it is git-clean, its only ignored files (`status --ignored=matching`) sit in
rebuildable folders (`REGENERABLE`: node_modules, dist, build, .next, target, .venv, __pycache__, .turbo, coverage),
and its HEAD is in the default branch (local or `origin/`) or its upstream is gone (no fetch, no `gh`); a
zero-commit branch counts as merged. Dirty trees, other ignored files and unmerged ones are kept with the reason.
The recheck and the removal hold the owners' run-record locks, and a spawn re-runs `workspaceFor` after `beginRun`
when its cwd vanished. A finished agent's transcripts (rotated ones too), log and run record go after 30 idle days
when it has no undelivered message and its branch is merged, gone or deleted (`branchFate` fails closed: a missing
folder or any git error keeps them; only git's "not a git repository" counts as no checkout), checked again at
apply; never the orchestrator's. The name and branch are added to `runs/cleaned.txt`, so `agentNames` still knows
it (the chat view keeps hiding its reports) and `inbox` answers like for an ended agent; a respawn starts fresh,
on the default model. The plan also holds `suggestions` that are never applied (`src/core/clean-suggest.ts`): the
five largest chats (folder + worktrees, 10 MB or more; sizes measured once per scan) and the five longest idle
(30 days or more), none with a running agent or a live daemon, each with `orca delete --conversation <id>`, plus
kept worktrees of finished workers. The preview and the question before `orca clean` show them. Clean runs only
when the user runs it.

Coming from orca2 (home `~/.orca2`, binary `orca2`): stop every orca2 chat and agent, then `bun run migrate-home
--dry-run` and `bun run migrate-home`. It renames `~/.orca2` to `~/.orca` only when `~/.orca` does not exist,
rewrites the stored absolute `~/.orca2/…` paths (`meta.json`, `runs/*.json`, plugin data JSON, `bubble.json`,
transcripts, `spans.jsonl`, `archive.sqlite` text) and runs `git worktree repair` in each worktree. Then build from
the moved clone (`cd ~/.orca/.runtime/app && git pull --ff-only origin main && bun install --frozen-lockfile && bun
run install:local`; an old `orca2 pull` builds from `v2/` and cannot) and remove `~/.local/bin/orca2` by hand. A
folder's `.orca2/plugins/` is still read (deprecated) while it has no `.orca/plugins/`.

What the core is:
- One agent loop (`src/core/loop/agent.ts`) for the orchestrator, workers and plugin bundles: inbox → model → tools
  (through plugin hooks) → inbox, until the model stops and nothing new arrived. Enter queues input as steer (read
  after the current tool batch), Tab while busy as follow-up.
- The orchestrator daemon (`src/core/daemon/`): one process per conversation runs every orchestrator turn and an
  exit watchdog, and supervises the plugin host; TUIs and `orca msg` only read files and write the inbox.
- The plugin host (`src/core/host/`): one `orca host --conversation <id>` process per conversation is the only
  importer of plugin code. It reads `plugin.json` manifests (or derives one from an `index.ts` plugin), activates
  plugins lazily and serves tools, hooks (`core/tool.before` fails closed when it is down), tabs, status counts,
  commands, events and boxes (stored as fixed parts), watchers/timers, memory, retention and runners over a JSON-lines
  Unix socket (`conversations/<id>/host/sock`, or `$TMPDIR/orca-<hash>.sock` when that path is too long). Agents,
  the daemon, the TUI and the CLI get the registry and call it through `src/core/host/client.ts`/`remote.ts`;
  `orca reload` restarts only the host. Test runs (a `*.test.ts` entry or registered builtins) serve the same host
  in-process; `ORCA_HOST=process|inprocess` forces one.
- Deleting a chat (`removeConversation`, `src/core/lifecycle.ts`) first writes `conversations/<id>/deleting`. From
  then on the chat is in no list and gets no message, daemon, reload or TUI switch (`listConversations`, `say`,
  `ensureDaemon`, `runDaemon`, `reloadDaemon`), while `readConversation` still serves the plugins' `remove` hooks (run in the plugin host, which is then stopped and its socket removed). A
  delete that stops halfway stays hidden; `orca delete --conversation <id>` (or `orca clean`) finishes it.
- Deleting a bubble (`d` on its row, `src/core/bubble-delete.ts`): `previewBubbleDelete` fills the question,
  `beginBubbleDelete` takes the lock `.runtime/bubble-locks/delete-<id>` (while it is held the row is hidden), writes
  `bubbles/<id>/deleting` (its chat ids; `joinBubble` and a merge refuse it from then on), compares the chats with the
  ones the user confirmed (a difference deletes nothing and asks again) and marks them all `deleting`. Marking
  (`markDeletingIn`) and every bubble change of a chat (`moveChat`) hold `.runtime/bubble-locks/chat-<id>`: a chat that
  has left is skipped and reported, a marked one can no longer move. Its `finish` runs
  `removeConversation` per chat (four at once, starts paced by `guard/pace.ts` like a pull handoff: ten, then one every
  3 s; a refused plugin host start is waited out for 120 s and then keeps the chat, since its plugins' cleanup has not
  run; a single chat's delete skips that cleanup with a note instead), then `removeBubbleHere` (see Sync). A failed chat
  keeps the bubble, shown as "half deleted"; `d` again finishes it. Misc is refused.
- A merged source has `mergedInto` in its `bubble.json` (local, not synced) and is left out of the Bubbles page, the
  picker and `orca bubbles` (`--all` lists it) until a chat joins it or its target is gone (`mergedAway`). One merged before that field existed is recognised
  by `recogniseMerged` when it has no chats and one other bubble holds all its memory entries (node, time, author, text)
  and notebook page ids; the name is never looked at.
- The plain runner (`src/core/runner/`): agents are detached child processes with a log and a run record
  (`runs/<agent>.json`); workers in a Git checkout get a worktree under `~/.orca/worktrees/`. Runner plugins (tmux,
  rex) start agents through the core's `launchCommand`; `/mux` saves the choice as `runner` in config.toml.
- One default model: the chat's `/model` (`meta.model ?? config.model`) with its effort and fast mode, for the
  orchestrator and every agent (there are no per-role models; an old `workerModel` key in config.toml is ignored).
  `subagent` spawn takes optional `model` and `effort`, checked before launch (`src/core/agent-model.ts`: account,
  model list, effort levels) and stored in the run record, so a respawn of the branch keeps them unless new ones are
  given; `resolveModel(conversation, model, effort)` gives an agent on its own model only the effort it was given.
  `/model <id>` checks the id first (`checkModel`, `src/core/settings.ts`): it is saved when its account lists it
  (also as an OpenRouter routing variant, an untagged Ollama name or an OpenAI fine-tune of a listed model), when
  it is in the built-in window table, or when the list is empty; otherwise the command exits 2 and nothing changes.
  `list [text]` or no argument prints the signed-in accounts' models. `resolveModel` fails a turn early only for a
  name that cannot be a model (an option, a command word, spaces); a turn whose model cannot be resolved still
  opens, reads its input and ends with that error. An id missing from the fetched list is sent as it is, and a
  provider's rejection then also says what the account offers (`withModelHint`, `src/core/loop/agent.ts`).
- Started once: an agent process holds the storage lock `runs/<agent>.holder` while it runs, and a second process
  for the same agent exits with 70. A run record changes only under `runs/<agent>.json.lock`; the launcher adds the
  runner's handle, the agent its own pid, and a process writes only the record whose `run` id it was started with
  (`updateOwnRun`). A spawn holds `runs/<agent>.spawning` until the record exists, so `inbox` (which refuses a name
  that is no agent of the chat) accepts mail for an agent whose worktree is still being made. A storage lock (`src/config/lock.ts`) whose owner is dead, or that has no readable `owner.json`
  (or a leftover `takeover/`, which is renamed away so only one taker proceeds) and is over 5 s old by its folder
  time, is taken over; an `owner.json` that exists but cannot be read counts as held. Limits: a holder stopped for 5 s
  or more between creating the folder and writing its owner (SIGSTOP, sleep) can lose it, and a clock moved back
  keeps an ownerless lock held until it catches up. A daemon start holds `daemon/starting` (`ensureDaemon`): other callers wait for it instead of
  launching, a dead owner's marker is taken over, and a live owner gives its start up after 120 s. A plugin host start is
  claimed the same way (`host/starting`): one caller spawns `orca host`, the others wait for its socket; the host
  itself serves only while it holds `host/lock`, and writes `host/sock.path` atomically after it listens. A start
  waits while the host process lives (120 s at most, then it is killed) and a failed start is not repeated for 3 s.
  Host calls have deadlines (`HOST_LIMITS` in `src/core/host/client.ts`: 45 s for hooks and reads, none for tools
  and commands); a host that answers nothing for 30 s while a call waits is killed and the next call starts a new
  one; a host of another build is stopped only by a client that started after it; hooks other than `tool.after`
  and reads are asked again when the host restarted mid-call; the host exits when its `meta.json` is gone.
- Starting orca from orca (`src/core/runner/self.ts`, `chain.ts`): only the compiled binary, `src/cli/main.ts` or an
  explicit `ORCA_SELF` is ever started as a daemon, plugin host or agent; a script that imports orca gets an error
  instead of being run again. Each of those starts adds its time to `ORCA_LAUNCH_CHAIN`, which everything below inherits;
  a chain ends at `maxLaunchDepth` (config.toml, 8) starts within 5 minutes. The daemons an `orca pull` handoff restarts
  begin a fresh chain: it replaces running daemons of another build one for one, so a loop cannot grow through it.
- The guard (`src/core/guard/`) is shared by every chat through one SQLite file, `.runtime/guard/guard.sqlite`; its folder
  is handed down as `ORCA_GUARD_DIR`, so a child with another `ORCA_HOME` still counts, while tests get their own.
  Starting a daemon, host or agent claims a slot in one transaction (`claimLaunch`): `maxProcesses` live ones (0 = 3 per GB
  of memory, 24 to 120) and `maxStartsPerMinute` (60); a row counts only while its pid still has the start time it was
  recorded with, a start that never came up for 120 s. A refusal (`runner/refusal.ts`) is not retried for 30 s by the
  TUI's wake or by host calls; a pull handoff paces its restarts and waits a refusal out.
  Commands of agents (`bash`, and plugins through `agentEnv`) carry their id in `ORCA_COMMAND`; `trees.ts` finds a
  command's processes by parent, process group and that mark, never daemons, hosts, agents, apps or anything that holds a
  terminal the command was not started in. One daemon, host, agent or `-p` run holds the lease and samples memory twice a
  second (`darwin.ts` through libSystem, `linux.ts` through /proc; no child processes).
  Two triggers stop a command's tree, each pid's start time checked first: processes (`crowd.ts`: over
  `maxTreeProcesses`, 200, for 10 s, or 60 and more after climbing steadily by 30 in a minute, counted live so short
  commands do not add up), and critical memory (`level.ts`), but only a tree that caused a real part of the fall or a
  dominant one while the system itself is critical. The memory level comes from the time left at the current fall, the
  system's pressure level and a last floor (`memoryFloorPercent`, 2); a low but steady amount is fine. Warning, or
  `maxCommandProcesses` (1000), holds new agents and commands (`heldBack`); commands that read or stop things
  (`tools/bash/cleanup.ts`) and the user's own daemon and host still start. `agentEnv` throws in a plugin tool while held,
  unless the tool's `command` input is such a command. A failed reading or a state older than 10 s holds nothing.
  `memoryGuard = false` turns the memory part off.
- Accounts (`src/api/auth/`): a named account is `<provider>:<name>`. Only Claude and OpenAI are built in:
  subscriptions (Claude, Codex OAuth) and API keys (`orca login openai|anthropic <name> --key`; `src/api/auth/api-keys.ts`,
  stored 0600 under `.runtime/auth/api-keys/<provider>/`, checked once on save). Anthropic keys use the native Messages
  client, OpenAI keys the Responses API on api.openai.com. The selection is `account`/`openaiAccount` in config.toml.
- Every other model provider is a plugin (`providers` in plugin.json, `host.provider(name, { models, complete, login,
  warning, search })`; the user's `openrouter`, `ollama` and `external`). The model picks the provider (`providerFor`,
  `src/api/model/provider-for.ts`): a plugin `prefix` (`ollama:`), else an id with a `/` to the `namespaced` plugin,
  else `claude*` Anthropic and the rest OpenAI; an id that only a plugin could serve and none that is on does is
  `none` and is refused with what to turn on. Ids that look native (no `/`, no `<word>:` prefix but `ft:`) never ask the
  plugin host, so the native path is unchanged. `src/core/providers.ts` loads the routes from the host registry
  (`loadRoutes`, remembered for the sync callers: budget, rolling, `listedForm`, `summaryEffort`), lists plugin
  accounts from `.runtime/auth/api-keys/<name>/` (the `account` template over the stored JSON) and wraps a plugin
  provider: `complete` is one `provider` host call whose `stream` messages (`{"kind":"stream","of":id,"data":…}`,
  text/token/notice/retry deltas) reach `onText`, the trace's first token and retry events; the `Turn` comes back as
  the answer, a `ModelRequestError` keeps its kind/reason/status (`modelErrorFrom`), and a host that does not answer is
  `<name> (plugin <plugin>) did not answer: …`. `metered` runs in the agent, so traces are the same for both. The
  selection of a plugin provider is `<name>Account` in config.toml (`providerAccounts`; `saveConfig` writes it back
  as that key), so accounts saved before the providers moved (`openrouterAccount`, `ollamaAccount`,
  `externalAccount`, their key files) keep working once the plugin is on. `orca login <plugin provider> …` and `/login`
  parse `--key`, `--url` and the declared `settings` flags, ask for the url and key, and call the plugin's `login`
  in the chat's host (`ui.say`, `ui.browse` for OAuth). The Chat Completions client (`chatClient` in
  `src/api/chat-completions.ts`: streaming, tool calls, `<think>`/`reasoning_content` as thinking blocks signed
  `{"provider": ...}` that the Anthropic client drops and `estimate` skips, images, retries and deadlines) and the
  storage helpers (`readStored`, `writeStored`, `serverAddress`, `loginOAuth`) are exported from `orca/plugin` for
  them.
- Browser sign-ins share `loginOAuth` (`src/api/auth/oauth.ts`). `browserPlace` (`browser-place.ts`) decides whether the
  link opens on this machine (orca opens it, `open-browser.ts`) or needs the ssh tunnel steps, where no browser is
  opened: tmux's session environment first, then `SSH_CONNECTION` / `SSH_TTY`; Linux with neither ssh nor a display
  gets the steps with a placeholder address. Other multiplexers keep the variables they started with, so those can be
  stale. The words are in `login-text.ts`: `loginLines` builds typed lines (title, step, code, note, wait, blank),
  `loginText` is what `write` and a plugin's `ui.say` carry, `readLoginText` gets the lines back for drawing
  (`signInRows`, `src/tui/view.ts`). A plugin's login runs it in the plugin host, with that process's
  environment. `missingAccount` (`src/core/missing-account.ts`) is the one check for "no account for this model": it
  reads saved accounts from disk, asks the plugin host only for a plugin model's provider, and answers "nothing
  missing" after 1 s, on an error or for an unknown provider. The TUI shows it and holds messages until it clears;
  `orca -p` exits 1 with it.
- First run: `enter` (`src/tui/app.ts`) shows `LoginScreen` (`src/tui/login-screen.ts`) before any chat is made or drawn
  when `neverSignedIn` finds no stored account at all. It only looks at files (subscriptions, keys and addresses of any
  provider, Google profiles), so a broken or expired login, or a plugin that is not loaded, never brings it up. "Other
  ways" makes the chat early, because plugin providers need its host; going back or quitting removes it. After the login `modelForFirstLogin`
  (`src/core/settings.ts`) moves the default model, and an opened chat's own model, to the account's first model when
  their provider has no account. With only a Google account there is no such model, so `onGoogleOnly`
  (`missing-account.ts`) puts chats made in the TUI on it instead.
- Memory: workers compact in the foreground at 90% of the window; the orchestrator keeps background rolling memory
  from 25% of the window by default (~50k verbatim tail). `[[compaction.overrides]]` in config.toml (`model` exact id,
  optional `account` `<provider>:<name>`, `trigger` 0.05–0.9; `src/config/compaction.ts`, resolved at every boundary by
  `src/core/compaction-trigger.ts`, the account's entry first) changes that share for the orchestrator only. An
  override never fires below the fixed cost (system + tools) plus 16k tokens of messages, and its tail is at most half
  of what is above the fixed cost; all of it is capped by the input room, where compaction blocks. A bad section is
  ignored whole, with one chat notice per distinct error. `saveConfig` keeps keys and tables it does not know (not
  comments) and copies a config.toml that does not parse to `config.toml.invalid` first. Everything compaction replaces is archived in `archive.sqlite`; `memory search`
  finds it. Bubbles share memory nodes, notebook pages, behavior lines and plugin switches.
  A chat without a bubble (the picker's "misc (no project)", Esc on first open, headless, never chosen) joins the one
  `misc` bubble (`miscBubble`, `src/core/bubbles/store.ts`), the fixed id `MISC_ID` (`bubble-00000000`) on every device and
  the server (an older per-home misc is renamed to it and its old id deleted on the server at the next sync); old
  no-bubble chats move there when opened (`settleBubble`: TUI header poll, daemon start, headless).
- Sync (`src/core/sync/`, `src/cli/sync.ts`, `server/`): `orca sync` pushes and pulls each bubble and the user's
  `system-prompt.md` (scope `user`; behavior lines are bubble-only) with a self-hosted server, one item at a time (memory entry,
  node head, page, behavior line, plugin switch, bubble name); the later hybrid-clock stamp wins, deletes are
  tombstones, and each device keeps a manifest and cursor per scope in `~/.orca/sync/` (`orca sync setup [url]` checks
  `/v1/health` and registers the device by hostname with no pairing code, `POST /v1/register`; anyone who reaches the
  server can register, so the tailnet is the trust boundary; token in `~/.orca/sync.json`, 0600; the server URL must be
  https except loopback). Items are stamped when they were edited or deleted
  (`stampPending`, `manifest.ts`: the item's own edit time, a deletion when first seen, always above the last known
  stamp) and kept as `pending` until the server accepts them; only accepted items count as pushed. A first sync of an
  existing bubble takes the server's value for items that differ after saving the local value in `~/.orca/sync/backups/`.
  An apply that fails keeps the cursor; a body that cannot be read is skipped, never a deletion; a page id must match
  `PAGE_ID`. `items.ts` is pure and shared with the server; `local.ts` flattens and applies through the bubble writers
  (memory and behavior are read, merged and written under their locks: `updateNodes`, `updateBehavior`); `auto.ts` runs in
  the daemon maintenance check (pull at start, then after 5 idle minutes since the last chat activity, never while a turn
  or a live agent is running in the bubble, under `.runtime/sync-locks/<scope>`). A bubble deleted elsewhere is removed
  here except its plugin data, or kept while chats here use it. Deleting is local and sync carries it; nothing deletes
  on the server directly and nothing asks, and the later stamp wins against edits. `removeBubbleHere` (the page, `orca
  bubble remove`) writes a stamped record to `sync/bubble-deletions.json` before the folder goes, and
  `syncBubbleDeletions` (`bubble-deletions.ts`) sends it; `--here` and `orca clean` stop syncing the bubble instead. A
  synced bubble or plugin folder that is just gone counts too, stamped with the last sync that saw it (so it never beats
  a later edit): at once in a manual sync, in auto-sync only after an hour and not when all of them are gone
  (`missing.ts`). A bubble that chats use or whose folder is damaged is pulled again; a missing or unreadable root,
  `sync off`, a running install and a never-installed pull are no deletion; misc never goes. A deleted bubble with a
  later local edit is revived whole (`syncDeleted`: the full copy with its original stamps), an old copy revives
  nothing. A deleted plugin (`plugin-deletions.ts`, `plugin-state.ts`) loses its approval and `runner`, keeps its
  switches for a reinstall, and is off in running chats meanwhile (`enabledNames`). Everything removed is first moved to
  `sync/backups/{bubbles,plugins}/` (no copy, no removal); `orca clean` drops those after 30 days.
  Approved plugins (`plugins.ts`, `stage.ts`) are uploaded as
  `name@hash` bundles: a file list whose contents are content-addressed blobs (sha256), leaving out dependency/build
  folders, dotfiles, symlinks, `.gitignore` matches and the git repos `plugin.json` pins under `repos` (url + commit + path).
  They are pulled into `~/.orca/sync/plugins/` (staging only, size and path checked first); only `orca sync` installs
  them: it lists each plugin, hash and pinned repo (url, commit), asks (or needs `--yes`; a non-interactive sync without
  it never fetches), and only then clones (`repos.ts`: https/ssh only, isolated git config, no hooks or prompts, no
  symlinks, no nested or overlapping destinations, no `.git` path parts) before `installStaged` in `cli/plugin.ts`.
  Plugin data never syncs. `server/` (Bun; metadata in Postgres in the shared `infra-postgres`, file contents in the
  `infra-minio` bucket `orca` through Bun's S3 client; SQL migrations in `server/migrations/`; Dokploy compose, Tailscale
  only) imports only `src/core/sync/items.ts` and `src/config/result.ts`; see `server/README.md` (deploy and use) and
  `server/NOTES.md` (storage, limits, migrations, cleanup, MCP connector). The server is also an MCP connector
  for the Claude/ChatGPT/Gemini apps (public `/mcp` + OAuth on port 8788 via a Dokploy domain behind the Cloudflare tunnel,
  public address from the request host; approval only on the tailnet page, whose address the server learns from tailnet
  requests via the host's `tailscale serve --https 8787`; no extra env vars);
  its memory/notebook tools write items as device `d-00000000`, behavior is read-only; `orca sync apps` lists/revokes apps. The engine reports progress as `SyncEvent`s
  (`events.ts`: connect, step, wait, scope start/plan/batch/done, plugin start/bytes/done, repo start/done) to a
  `Progress` callback and holds no terminal code; `cli/sync-progress.ts` renders them (TTY: one redrawn status line on
  stderr with finished lines kept above it; otherwise plain lines), changed scopes and the summary go to stdout, and
  auto-sync passes `silent`. Errors name what was being done (`listing bubbles on <url>: timed out after 30s`);
  listing has a 30 s deadline, sync batches 120 s, a plugin file transfer fails after 60 s without bytes, and a
  scope lock held by another sync is waited for (said once) for 120 s.
- Spans: model requests, tool calls, waits, launches and compactions go to the conversation's `spans.jsonl`
  (`orca spans`): the per-chat timeline the TUI and `orca spans` show, removed with the chat.
- Traces: `~/.orca/traces.jsonl` (`src/config/traces.ts`, schema `v: 2`; fields and jq/DuckDB queries in
  `skills/orca/traces.md`) is the one global metrics log: a `model` line per provider request (`metered`,
  `src/api/usage.ts`: tokens, TTFT, cache, tool names), a `tool` line per tool call (`src/core/loop/dispatch.ts`), a
  `retry` line per provider retry and an `agent` line per agent run (`createAgent`). Ids come from an
  AsyncLocalStorage scope (`traceScope`/`currentTrace`): one `traceId` per orchestrator turn, kept by the workers it
  spawns (the run record's `trace`), and `parentSpanId` chains tool → model call → agent run → spawning `subagent`
  call. TTFT is marked in each streaming client with `callTrace().firstToken()`. Spans and traces share ids (a model
  span's id is the model line's `spanId`, a tool span's the call id), so they join instead of drifting; metrics are
  read from traces only. An append is one plain `O_APPEND` write and takes no lock; only while a leftover
  `usage.jsonl` (the old name, still written by agents of an older build) or `usage.jsonl.migrating` exists does it
  first wait up to 1.5 s for `.runtime/traces.lock` and move it in (without the lock it appends anyway). The move
  renames it to `usage.jsonl.migrating`, copies it once to `backups/usage.jsonl.<stamp>` (never deleted), converts
  it to `v: 1` lines (old fields kept, new ids `null`), verifies them (line count, per-kind counts, token sums, every
  line equal) and appends them to `traces.jsonl` in place, never replacing the file, so unlocked appends are never
  lost. `.runtime/traces-migration.json` (the staged file's inode, the offset it started at, its backup) lets a
  crash resume: only lines not yet after that offset are appended, the same backup is reused. A failure puts
  `usage.jsonl` back, writes `.runtime/traces-migration-failed` (shown by every `orca traces` command) and stops
  automatic tries until
  `orca traces migrate` (`--dry-run` only verifies). The 12 tools: `bash`, `read`, `write`, `edit` (orchestrator: `read` only), `subagent`, `inbox`,
  `memory`, `notebook`, `behavior`, `skill`, `web_search`, `mcp`.
- ripgrep: `@vscode/ripgrep` (MIT) installs the platform's `rg` under `node_modules/@vscode/ripgrep-<platform>-<arch>/bin`
  (optional dependency, no postinstall). `agentEnv` appends that folder to `PATH` when no `rg` is on it
  (`src/core/tools/bash/ripgrep.ts`; the compiled binary finds the app folder through `ORCA_APP_DIR`, set by `build.ts`),
  and the recursive-grep refusal suggests `git grep` when neither exists.
- Skills: the `skill` tool returns one file in at most 32,000 bytes (`SKILL_BYTES`, `src/core/tools/skill.ts`); a
  longer one is cut at a line with a note naming the bash command that reads on. `skill({name: "<skill>/<file>"})`
  loads another `.md` file of the skill's folder (regular files only, no symlinks), so a long skill is a short
  `SKILL.md` (the steps and an index) plus reference files. The shipped skills (`skills/orca`: the common commands,
  then `orca skill` for the rest; `skills/orca-plugin` with `manifest.md`, `older-shape.md`,
  `older-shape-ui-background.md`) are embedded by `src/core/builtin-skills.ts` and written to `.runtime/skills/`:
  list a new file there.
- CLI misuse (a wrong flag or argument) exits 2 with `orca: <reason>` and then the usage, both on stderr
  (`pluginArguments` in `src/cli/plugin.ts` for every `orca plugin` subcommand, `misuse` in `src/cli/main.ts`).
  `orca msg` and `orca -p` take their text as the one argument that is neither a flag nor a flag's value, in any
  order; none, several, an unknown `--` flag or a flag without its value is misuse (`src/cli/text-argument.ts`).
  A single-use flag given twice is misuse too, and `-` as the text of `-p` and `orca ask` reads it from stdin.
- For an outside service (tests: `src/cli/one-shot.test.ts`): `orca ask` (`src/core/ask.ts`) is one model request with
  no chat, tools or plugin host, so models served by a provider plugin are refused. `-p --bubble|--image|--effort`
  check their input before the chat exists or remove it again; with `--json` a new chat's id is on the first line, and
  a run that never started ends with one `end` event. `orca bubble create` exits 3 when the name exists.
- `-p --tools <list>` is a security boundary for untrusted input (`src/core/tools/lock.ts`). `assembleLocked` builds
  the run from the core's own tools only and takes nothing from plugins (tools, hooks, including their `tool.before`
  blocks, prompt lines, skills, memory); the host starts only when the model itself comes from a provider plugin.
  Names it narrows: `mcp:<server>/<a>+<b>` (other servers get one refusal that names none), `notebook` (no `path`
  without `read`), `inbox` (only `user`). `subagent`, bare `mcp`, `--bundle` and Gemini chats are refused. The list
  belongs to the run, not the chat: a later run or the TUI on that chat has every tool again. `bash` in the list
  allows everything. A new core tool that reads files, runs code or starts agents needs its limit here.
  `orca plugin` commands with a scope take `--bubble [id]`, `--global` or `--conversation <id>` (that chat's bubble;
  a change is refused when the chat has none or is being deleted).
- A TUI shows one conversation (an orc) per terminal tab; there is no in-app tab bar. Ctrl+K opens the orcs palette
  (`src/tui/orcs.ts`: this folder's orcs recent first, a query searches every folder's names, folders and last
  messages); Ctrl+O there opens `orca open <id>` in a new tmux or Rex window (`src/tui/new-tab.ts`) or copies that
  command. An orc waits on you when it has pending confirms or its transcript changed after `seen.json`, which the TUI
  showing it rewrites (`markSeen`, `src/core/viewer.ts`).
- What shows above the composer (login steps, notes, queued messages) is `ChatScreen.notices`: whole logical lines that
  wrap on screen, so a selection copies them unbroken; a notice is redrawn only when its rows change. `footer` (pick
  lists, the composer) is not selectable: its mouse events go to the input.
- The composer is one `TextInput` (`src/tui/components/text-input.ts`; pure model `editor.ts`, `undo.ts`).
  `ORCA_KEYLOG=/tmp/orca-keys.log bun run dev` logs what each key delivers. Terminal notifications (OSC 9/99/777,
  7501 tab status, 9;4 progress) are written only by the visible TUI through OpenTUI's `NativeSession.write`.

Layout: `src/config` (paths, config.toml, state.sqlite, traces.jsonl, storage locks), `src/api` (providers, accounts, OAuth),
`src/core` (transcript, inbox, bubbles, archive, images, `loop/`, `tools/`, `plugins/`, `runner/`, `daemon/`,
`sync/`, session, headless, trust, knowledge), `src/tui` (OpenTUI view, app shell, work page), `src/cli`, `src/test`
(shared fixtures), `skills/` (shipped with orca), `server/` (the sync server; secrets such as `server/.env` are
gitignored). Home: `config.toml`, `system-prompt.md`, `mcp.json`, `traces.jsonl`, `backups/`, `archive.sqlite`,
`sync.json`, `sync/`, `plugins/`, `skills/`, `global/<plugin>/`, `bubbles/<id>/`, `conversations/<id>/{meta.json, transcript/, inbox/,
runs/, logs/, daemon/, host/, data/, images/}`, `worktrees/<conversation>/<branch>`, `.runtime/`.

Tests: `bunfig.toml` preloads a temporary `ORCA_HOME` for every test file. `ORCA_SCRIPTED=<folder>` swaps the model
for scripted replies (`<folder>/<agent>.json`) so tests can cross processes (`src/core/e2e.test.ts`), and
`ORCA_SELF` names the argv that runs orca itself.

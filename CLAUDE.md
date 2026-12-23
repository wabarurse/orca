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
  needs from the core is exported there.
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
  (`updateOwnRun`). A storage lock (`src/config/lock.ts`) whose owner is dead, or that has no readable `owner.json`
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
- Accounts (`src/api/auth/`): a named account is `<provider>:<name>`. Subscriptions (Claude, Codex OAuth) and API
  keys (`orca login openrouter|openai|anthropic <name> --key`; `src/api/auth/api-keys.ts`, stored 0600 under
  `.runtime/auth/api-keys/<provider>/`, checked once on save). `orca login openrouter <name>` gets that key through
  OpenRouter's OAuth PKCE flow (`loginOpenRouter`, sharing `loginOAuth`'s callback server; it overwrites the same
  file). All share `/accounts`, `/model` and the
  per-provider selection in config.toml (`account`, `openaiAccount`, `openrouterAccount`, `ollamaAccount`, `externalAccount`). The model
  picks the provider (`providerFor`): `ollama:*` Ollama, `external:*` the external server, `claude*` Anthropic, ids with a `/` OpenRouter, the rest
  OpenAI. Anthropic keys use the native Messages client, OpenAI keys the Responses API on api.openai.com, OpenRouter,
  Ollama and external servers the one Chat Completions client (`chatCompletions` in `src/api/openrouter.ts`, given a base URL).
  `orca login ollama <name> [--url]` (`src/api/auth/ollama.ts`) stores only the server address (same folder, 0600,
  http only for loopback hosts), checked once with `/api/tags`; `/model` lists the server's models live
  (`src/api/ollama.ts`: `/api/tags`, `/api/show` capabilities, tool-less models hidden). Ollama's OpenAI endpoint
  cannot set `num_ctx`, so login and `/model` warn when `/api/ps` or the model's `num_ctx` shows (or cannot show) a
  context under 64k and suggest `OLLAMA_CONTEXT_LENGTH`. `orca login external <name> --url <base> [--key]`
  (`src/api/auth/external.ts`) adds any OpenAI-compatible server (llama-server, vLLM, LM Studio): the base is
  normalised to end in `/v1` (same http rule), stored with an optional Bearer key, checked once with `GET {base}/models`;
  `src/api/external.ts` lists `{base}/models` live as `external:<id>` and reads the context from `max_model_len`
  (vLLM), `meta.n_ctx` or `context_length`, else llama-server's `/props` `n_ctx` (`--context` on login overrides it);
  login and `/model` warn when it is unknown or under 64k. Requests add `cache_prompt: true` (summaries also `response_format` json_schema from `CompleteRequest.format`,
  `chat_template_kwargs.reasoning_effort` from the effort, `low` via `summaryEffort`, and the whole remaining window as
  `max_tokens`; a rolling part may take 30 min there; rejected summaries go to `logs/summary-rejected.jsonl`), split a leading (or
  template-opened) `<think>` block out of the answer (`src/api/think-tags.ts`; `reasoning_content`/`reasoning` deltas
  become thinking blocks for every Chat Completions provider, signed `{"provider": ...}` so the Anthropic client drops
  them and `estimate` in `src/core/loop/budget.ts` skips them, since they are never resent), allow 5 idle minutes and
  30 total, and retry 5xx/connection failures with backoff up to 30 s. Images go only to a model whose server reports
  vision (`/props` `modalities.vision` or `capabilities`); unknown ones are tried and asked again without images
  after a 400 that mentions images.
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
  here except its plugin data (`removeBubbleShared`). Approved plugins (`plugins.ts`, `stage.ts`) are uploaded as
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
  `orca plugin` commands with a scope take `--bubble [id]`, `--global` or `--conversation <id>` (that chat's bubble;
  a change is refused when the chat has none or is being deleted).
- A TUI shows one conversation (an orc) per terminal tab; there is no in-app tab bar. Ctrl+K opens the orcs palette
  (`src/tui/orcs.ts`: this folder's orcs recent first, a query searches every folder's names, folders and last
  messages); Ctrl+O there opens `orca open <id>` in a new tmux or Rex window (`src/tui/new-tab.ts`) or copies that
  command. An orc waits on you when it has pending confirms or its transcript changed after `seen.json`, which the TUI
  showing it rewrites (`markSeen`, `src/core/viewer.ts`).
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

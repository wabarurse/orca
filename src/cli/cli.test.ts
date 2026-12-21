import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAntigravityProfiles, selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { fail, loadConfig, ok, paths, saveConfig, type Result } from "../config";
import { createBubble, type Bubble } from "../core/bubbles";
import { ensureBuiltinSkills } from "../core/builtin-skills";
import { command, COMMANDS, commandUsage, type Choices, type CommandContext } from "../core/commands";
import { createConversation, markDeleting, readConversation, saveConversation } from "../core/conversations";
import { pending } from "../core/inbox";
import { HARNESS_ORIGIN, installedApp, pullHarness, updateCommand, withInstallation, type UpdateCommand } from "../core/install";
import { availablePlugins, loadForCheck, registerBuiltins } from "../core/plugins";
import { tempHome } from "../test/home";
import { closedPort, fakeOllama, type FakeModel } from "../test/ollama";
import { fakeExternal } from "../test/external";
import { EXAMPLE } from "../test/plugins";
import { saveOllama, type ProviderName } from "../api/auth";
import { offersModel } from "../api/model";
import { defaultModel, modelChoices } from "../core/settings";
import { cliContext, runCommand } from "./commands";
import { agentGuide, USAGE } from "./guide";
import { main } from "./main";
import { MCP_USAGE } from "./mcp";
import { PLUGIN_USAGE, runPlugin } from "./plugin";
import { pull } from "./scripts/pull";
import { pluginTemplate } from "./template";
import { HEADLESS_FLAGS, MSG_FLAGS, textArgument } from "./text-argument";
import { lockPath } from "../core/daemon/channel";
import { tryStorageLock } from "../core/lock";

async function bubbleOf(conversation: string): Promise<Bubble> {
  const bubble = await createBubble(conversation, conversation);
  if (!bubble.ok) throw new Error(bubble.error);
  return bubble.data;
}

async function asAgentOf(conversation: string | null, run: () => Promise<void>): Promise<void> {
  const before = process.env.ORCA_CONVERSATION;
  if (conversation === null) delete process.env.ORCA_CONVERSATION;
  else process.env.ORCA_CONVERSATION = conversation;
  try { await run(); } finally {
    if (before === undefined) delete process.env.ORCA_CONVERSATION;
    else process.env.ORCA_CONVERSATION = before;
  }
}

describe("orca skill and help", () => {
  async function run(argv: string[]): Promise<{ code: number; text: string; error: string }> {
    const chunks: string[] = [], errors: string[] = [];
    const write = process.stdout.write.bind(process.stdout), writeError = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array): boolean => { chunks.push(String(chunk)); return true; };
    process.stderr.write = (chunk: string | Uint8Array): boolean => { errors.push(String(chunk)); return true; };
    try { return { code: await main(argv), text: chunks.join(""), error: errors.join("") }; } finally { process.stdout.write = write; process.stderr.write = writeError; }
  }

  test("orca skill prints every usage line of orca help, plugin help and the mcp usage", async () => {
    const guide = await run(["skill"]);
    const help = await run(["help"]);
    expect(guide.code).toBe(0);
    expect(guide.text).toBe(await agentGuide(process.env.ORCA_CONVERSATION ?? null));
    const lines = [...help.text.split("\n"), ...PLUGIN_USAGE.split("\n"), ...MCP_USAGE.split("\n")].map(l => l.trim()).filter(l => l.length > 0 && l !== "usage:");
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) expect(guide.text).toContain(line);
    expect(USAGE).toContain("orca skill");
    expect(guide.text).toContain("orca plugin update <name>");
    expect(guide.text).toContain("after orca plugin update (or enable/disable), or when the user asks to refresh or reload plugins,\n  run orca reload. It is allowed on your own conversation");
    expect(guide.text).toContain("(orca reload is the exception above: use it, not daemon stop, to load plugins)");
  });

  test("the installed orca skill names the command of each common task itself and keeps orca skill for the rest", async () => {
    const dirs = await ensureBuiltinSkills();
    const dir = dirs.find(d => d.endsWith(join("skills", "orca")));
    expect(dir).toBeDefined();
    const text = await Bun.file(join(dir ?? "", "SKILL.md")).text();
    expect(text).toStartWith("---\nname: orca\n");
    const rows = [
      "| Refresh or reload plugins | `orca reload` |",
      "| After changing an installed plugin | `orca plugin update <name> --yes && orca reload` |",
      "| List plugins and whether each is on | `orca plugin list --json`",
      "| List models | `orca model list [text]` |",
      "| Keep a preference for every agent | `orca prompt add \"<line>\"`",
      "| Where the time went | `orca spans`",
      "| Anything else, or a command's exact flags | `orca skill`",
    ];
    expect(rows.filter(row => !text.includes(row))).toEqual([]);
    expect(text).toContain("orca help");
    expect(text).toContain("| Run a plugin's own command (when asked) | `orca <plugin> <command> [args] [--yes]`");
    expect(text).toContain("Never run `delete`, `stop`, `kill`, `daemon stop`, `clean`, `pull`, `login`, `logout`, `trust` or `untrust` unless\n  the user asked for exactly that");
    expect(text.length).toBeLessThan(6000);
    expect(dirs.some(d => d.endsWith(join("skills", "orca-plugin")))).toBe(true);
  });

  test("a command used wrongly exits 2 with the reason and its usage on stderr and nothing on stdout", async () => {
    expect(await run(["plugin", "list", "--foo"])).toEqual({ code: 2, text: "", error: `orca: unknown flag --foo for orca plugin list\nusage:\n  ${PLUGIN_USAGE}\n` });
    expect(await run(["msg"])).toEqual({ code: 2, text: "", error: "orca: msg needs the text to send\nusage: orca msg \"text\" [--conversation id]\n" });
    expect(await run(["delete"])).toEqual({ code: 2, text: "", error: "orca: delete needs --conversation <id>\nusage: orca delete --conversation <id>  (stops its agents, removes its folder, $ORCA_DATA and worktrees)\n" });
    expect(await run(["bubble", "merge", "a", "b", "--nope"])).toEqual({ code: 2, text: "", error: "orca: unknown flag --nope for orca bubble merge\nusage: orca bubble merge <from> <into> [--dry-run] [--force]\n" });
    expect(await run(["bubble", "rename", "a"])).toEqual({ code: 2, text: "", error: "orca: bubble rename needs a bubble and one new name (quote a name with spaces)\nusage: orca bubble rename <name|id> <new name>\n" });
    expect((await run(["-p"])).error).toStartWith("orca: -p needs a task\nusage: orca -p \"task\"");
  });

  test("the guide and help list every command of the shared table: runnable ones as CLI commands, the rest as TUI-only", async () => {
    const conversation = await createConversation(process.cwd(), null);
    const guide = await agentGuide(conversation.id);
    for (const c of COMMANDS) {
      if (c.run === null) expect(guide).toContain(`  /${c.name}: ${c.description}`);
      else { expect(USAGE).toContain(commandUsage(c)); expect(guide).toContain(commandUsage(c)); }
    }
    for (const name of ["model", "effort", "fast", "mux", "compact", "accounts", "stop", "rename", "trust", "login", "kill", "clear-chat"]) expect(COMMANDS.find(c => c.name === name)?.run ?? null).not.toBeNull();
    for (const name of ["close", "close-tab", "quit", "help", "plugins"]) expect(COMMANDS.some(c => c.name === name && c.run === null)).toBe(true);
    expect(await agentGuide(null)).toContain("inside a conversation");
  });

  test("the TUI handles exactly the TUI-only commands itself and sends the rest to the table", async () => {
    const source = await Bun.file(join(import.meta.dir, "../tui/app.ts")).text();
    const body = source.slice(source.indexOf("private async command(text: string)"), source.indexOf("const own = this.uis"));
    const handled = new Set([...body.matchAll(/name === "([a-z-]+)"/g)].map(m => m[1]));
    expect([...handled].sort()).toEqual([...COMMANDS.filter(c => c.run === null).map(c => c.name), "kill"].sort());
    expect(source).toContain('coreCommand("kill")');
    expect(body).toContain("coreCommand(name)");
  });
});

describe("orca plugin", () => {
  const RESTART = "New agents load this now; run orca reload [--conversation id] (or /reload) to load it into a running chat: its plugin code, watchers and tabs.\n";
  const home = tempHome("plugin-cli");
  async function ran(args: string[]) {
    let output = "", error = "";
    const code = await runPlugin(
      args,
      (s) => {
        output += s;
      },
      (s) => {
        error += s;
      },
      async () => {
        throw new Error("unexpected read from stdin");
      },
      false,
    );
    return { code, output, error };
  }
  async function cli(...args: string[]) {
    const { code, output } = await ran(args);
    return { code, output };
  }
  async function makePlugin(name: string) {
    const dir = join(paths.plugins, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.ts"), pluginTemplate(name)["index.ts"] ?? "");
    return dir;
  }
  test("plugin check passes a ui.ts written before blocks existed, typed as PluginUi through defineUi", async () => {
    const dir = join(home.path(), "drafts", "older-ui");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.ts"), (pluginTemplate("older-ui")["index.ts"] ?? "").replace("ui: null", "ui: \"./ui.ts\""));
    await writeFile(join(dir, "ui.ts"), `import { defineUi, type PluginUi } from "orca2/plugin";\nconst ui: PluginUi = defineUi({ tabs: [], counts: [], commands: [], toolLines: {}, folds: {} });\nexport default ui;\n`);
    const { code, output } = await cli("check", dir);
    expect(output).toContain("ok   types");
    expect(output).toContain("older-ui: all checks passed");
    expect(code).toBe(0);
  }, 60_000);

  test("event contracts are types for every sender and receiver: plugin check passes a correct receiver and fails an unknown event or a wrong payload", async () => {
    registerBuiltins([EXAMPLE]);
    try {
      const write = async (name: string, on: string, emit: string): Promise<string> => {
        const dir = join(home.path(), "drafts", name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "events.ts"), `import { defineEvent, defineEvents, span, z } from "orca/plugin";\nexport default defineEvents(defineEvent("${name}/counted", "a count: { n }", z.object({ n: z.number() }), { title: () => null, model: p => \`count \${p.n}\`, render: p => [[span(String(p.n))]] }));\n`);
        await writeFile(join(dir, "index.ts"), `import { on, type Plugin } from "orca/plugin";\nimport events from "./events";\nconst plugin: Plugin = { name: "${name}", description: "d", tools: [], prompt: [], skills: [], storage: [], hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] }, guard: [], retention: [], provides: [], uses: [], bundles: [], ui: null, background: null,\n  emits: events,\n  on: [on(${on}, async (pin, ctx) => { await ctx.links.emit(${emit}); })] };\nexport default plugin;\n`);
        return dir;
      };
      const good = await cli("check", await write("counter", `"example/pinned"`, `"counter/counted", { n: pin.total + pin.text.length }`));
      expect(good.output).toContain("ok   types");
      expect(good.code).toBe(0);
      const cases: [string, string, string, string][] = [
        ["misnamed", `"example/pined"`, `"misnamed/counted", { n: 1 }`, "\"example/pined\""],
        ["misread", `"example/pinned"`, `"misread/counted", { n: pin.missing }`, "Property 'missing' does not exist"],
        ["missent", `"example/pinned"`, `"missent/counted", { n: pin.text }`, "Type 'string' is not assignable to type 'number'"],
        ["unsent", `"example/pinned"`, `"unsent/nothing", { n: 1 }`, "\"unsent/nothing\""],
      ];
      for (const [name, on, emit, error] of cases) {
        const bad = await cli("check", await write(name, on, emit));
        expect([name, bad.code, bad.output.includes("FAIL types"), bad.output.includes(error)]).toEqual([name, 1, true, true]);
      }
    } finally { registerBuiltins([]); }
  }, 120_000);

  test("an agent approves the exact local version and changes only its conversation's bubble", async () => {
    registerBuiltins([]);
    const a = await createConversation(home.path(), "a"),
      b = await createConversation(home.path(), "b");
    const ba = await bubbleOf(a.id);
    await bubbleOf(b.id);
    await asAgentOf(b.id, async () => {
      const dir = await makePlugin("probe");
      expect((await cli("enable", "probe")).code).toBe(3);
      expect((await cli("enable", "probe", "--yes", "--from", dir)).code).toBe(0);
      expect((await cli("show", "probe")).output).toContain("probe");
      expect((await cli("list", "--json")).output).toContain('"enabled":true');
      expect((await cli("list", "--bubble", ba.id, "--json")).output).toContain('"enabled":false');
      expect((await loadConfig()).plugins).not.toContain("probe");
      expect((await cli("config", "probe", "--set", "timeout", "4", "--global")).output).toBe('{"timeout":4}\n');
      expect((await cli("config", "probe", "--set", "timeout", "6")).output).toBe('{"timeout":6}\n');
      expect((await cli("config", "probe", "--unset", "timeout")).output).toBe('{"timeout":4}\n');
      expect((await cli("disable", "probe")).code).toBe(0);
      expect((await cli("inherit", "probe")).code).toBe(0);
      expect((await cli("list", "--json")).output).toContain('"override":null');
      expect((await cli("enable", "../bad", "--yes")).code).toBe(2);
    });
  });
  test("--conversation names that conversation's bubble on every plugin command with a scope, whatever conversation the agent runs in", async () => {
    registerBuiltins([]);
    const a = await createConversation(home.path(), "scope-a"),
      b = await createConversation(home.path(), "scope-b");
    await bubbleOf(a.id);
    const bb = await bubbleOf(b.id);
    await asAgentOf(a.id, async () => {
      const dir = await makePlugin("scoped");
      const listed = async (id: string): Promise<string> => (await cli("list", "--json", "--conversation", id)).output;
      expect((await cli("enable", "scoped", "--yes", "--from", dir, "--conversation", b.id)).code).toBe(0);
      expect(await listed(b.id)).toStartWith(`{"scope":"${bb.id}"`);
      expect(await listed(b.id)).toContain('"name":"scoped","enabled":true,"override":"on"');
      expect(await listed(a.id)).toContain('"name":"scoped","enabled":false,"override":null');
      expect((await cli("list", "--json")).output).toBe(await listed(a.id));
      expect((await cli("show", "scoped", "--conversation", b.id)).output).toStartWith("on  scoped");
      expect((await cli("config", "scoped", "--set", "limit", "2", "--conversation", b.id)).output).toBe('{"limit":2}\n');
      expect((await cli("config", "scoped", "--conversation", b.id)).output).toBe('{"limit":2}\n');
      expect((await cli("config", "scoped")).output).toBe("{}\n");
      expect((await cli("disable", "scoped", "--conversation", b.id)).code).toBe(0);
      expect(await listed(b.id)).toContain('"name":"scoped","enabled":false,"override":"off"');
      expect((await cli("inherit", "scoped", "--conversation", b.id)).code).toBe(0);
      expect(await listed(b.id)).toContain('"name":"scoped","enabled":false,"override":null');
      expect(await ran(["list", "--conversation", "c-missing"])).toEqual({ code: 2, output: "", error: "orca: unknown conversation c-missing\n" });
      expect(await ran(["list", "--conversation", b.id, "--global"])).toEqual({ code: 2, output: "", error: "orca: choose one scope: --global, --bubble [id] or --conversation <id>\n" });
    });
  });

  const refused: [string[], string][] = [
    [["list", "--foo"], "unknown flag --foo for orca plugin list"],
    [["list", "extra"], "unexpected argument extra for orca plugin list"],
    [["bogus"], "unknown command orca plugin bogus"],
    [["show"], "orca plugin show needs a plugin name first (lowercase letters, digits, dashes)"],
    [["enable", "../bad", "--yes"], "orca plugin enable needs a plugin name first (lowercase letters, digits, dashes), not ../bad"],
    [["update", "probe", "--conversation", "c-1"], "orca plugin update takes no --conversation: an installed plugin is one copy for every bubble and conversation"],
    [["update", "probe", "--json"], "unknown flag --json for orca plugin update"],
    [["config", "probe", "--set", "key"], "--set needs <key> <JSON>"],
    [["config", "probe", "--set", "a", "1", "--unset", "b"], "orca plugin config takes one --set or --unset"],
    [["list", "--conversation"], "--conversation needs <id>"],
    [["new", "draft", "--nope"], "unknown flag --nope for orca plugin new"],
    [["check", "draft", "--nope"], "unknown flag --nope for orca plugin check"],
    [["enable", "one", "two", "--from", "folder"], "--from takes one plugin name and one folder"],
    [["update", "one", "two", "--from", "folder"], "--from takes one plugin name and one folder"],
    [["inherit", "probe", "--global"], "orca plugin inherit takes no --global: it removes one bubble's own on/off, so name the bubble with --bubble [id] or --conversation <id>"],
  ];
  test.each(refused)("orca plugin %p is refused before anything changes: the reason on stderr, then the usage", async (args, reason) => {
    expect(await ran(args)).toEqual({ code: 2, output: "", error: `orca: ${reason}\nusage:\n  ${PLUGIN_USAGE}\n` });
  });

  test("inherit outside any bubble is refused on stderr", async () => {
    await asAgentOf(null, async () => {
      expect(await ran(["inherit", "probe"])).toEqual({ code: 2, output: "", error: "orca: inherit needs a bubble: pass --bubble [id] or --conversation <id>\n" });
    });
  });

  test("--conversation changes nothing for a chat without a bubble or in deletion: it says so and creates no bubble, while reading still works", async () => {
    const bare = await createConversation(home.path(), "no-bubble");
    const changes = [["enable", "unscoped", "--yes"], ["disable", "unscoped"], ["inherit", "unscoped"], ["config", "unscoped", "--set", "limit", "2"]];
    const refusals = await Promise.all(changes.map(args => ran([...args, "--conversation", bare.id])));
    expect(refusals).toEqual(changes.map(() => ({ code: 2, output: "", error: `orca: conversation ${bare.id} has no bubble, so --conversation names no bubble to change; use --bubble <id> or --global\n` })));
    expect((await readConversation(bare.id))?.bubble).toBeNull();
    expect((await cli("list", "--json", "--conversation", bare.id)).output).toStartWith('{"scope":"global"');
    const going = await createConversation(home.path(), "going");
    await bubbleOf(going.id);
    await markDeleting(going.id);
    const deleted = { code: 2, output: "", error: `orca: conversation ${going.id} is being deleted\n` };
    expect(await ran(["list", "--conversation", going.id])).toEqual(deleted);
    expect(await ran(["disable", "unscoped", "--conversation", going.id])).toEqual(deleted);
  });

  test("built-in mirror is reported once and a trusted repository collision still surfaces", async () => {
    await makePlugin("mirror");
    const fixture = await loadForCheck(join(paths.plugins, "mirror"), "mirror");
    if (!fixture.ok) throw new Error(fixture.error);
    registerBuiltins([
      {
        name: "mirror",
        dir: "builtins/mirror",
        index: async () => ({ default: fixture.data.plugin }),
        ui: null,
        background: null,
      },
    ]);
    try {
      const repo = join(home.path(), "repo");
      const other = join(repo, ".orca", "plugins", "mirror");
      await mkdir(other, { recursive: true });
      await writeFile(join(other, "index.ts"), "throw Error('shadow plugin should not execute')");
      const result = await availablePlugins(repo, true);
      expect(result.plugins.get("mirror")?.source).toBe("builtin");
      expect(result.problems.map((p) => p.dir)).toEqual([other]);
    } finally {
      registerBuiltins([]);
    }
  });

  test("enable groups new approvals and prints one confirmation for the requested plugins", async () => {
    const a = "brief-one", b = "brief-two", c = "brief-three";
    for (const name of [a, b, c]) await makePlugin(name);
    expect((await cli("enable", a, "--global", "--yes")).code).toBe(0);

    const prompts: string[] = [];
    let output = "";
    const args = ["enable", a, b, c, b, "--global"];
    const run = (allow: boolean) => runPlugin(args, line => { output += line; }, () => {}, async question => {
      prompts.push(question);
      return allow;
    }, true);

    expect(await run(false)).toBe(1);
    expect((await loadConfig()).plugins).not.toContain(b);
    expect(output).toBe("Cancelled.\n");
    output = "";
    expect(await run(true)).toBe(0);
    const question = "Allow brief-two and brief-three to run with your permissions?";
    expect(prompts).toEqual([question, question]);
    expect(output).toBe("Enabled brief-one, brief-two, and brief-three globally.\n" + RESTART);
    const alreadyApproved = await cli(...args);
    expect(alreadyApproved).toEqual({ code: 0, output });
  });

  test("a batch validates its names and selected versions before changing enablement", async () => {
    const name = "brief-changed";
    const dir = await makePlugin(name);
    expect((await cli("enable", name, "missing-plugin", "--global", "--yes")).code).toBe(1);
    expect((await cli("enable", name, "brief-two", "--from", dir, "--yes")).code).toBe(2);
    expect(await runPlugin(["enable", name, "--global"], () => {}, () => {}, async () => {
      await writeFile(join(dir, "note.txt"), "changed while waiting for approval");
      return true;
    }, true)).toBe(1);
    const config = await loadConfig();
    expect(config.plugins).not.toContain(name);
    expect(config.approved.some(pin => pin.startsWith(name+"@"))).toBe(false);
  });

  test("update re-approves a changed plugin and leaves every scope's on/off alone", async () => {
    registerBuiltins([]);
    const name = "brief-update";
    const dir = await makePlugin(name);
    expect((await cli("enable", name, "--global", "--yes")).code).toBe(0);
    const conversation = await createConversation(home.path(), "upd");
    const bubble = await createBubble(conversation.id, "upd");
    if (!bubble.ok) throw new Error(bubble.error);
    expect((await cli("disable", name, "--bubble", bubble.data.id)).code).toBe(0);
    const before = await loadConfig();
    expect((await cli("update", name)).output).toBe(`${name} is up to date\n`);
    await writeFile(join(dir, "note.txt"), "edited in place");
    expect((await availablePlugins(null, false)).problems.find(p => p.name === name)?.problem).toBe(`not approved (changed): run orca plugin update ${name}`);
    expect(await cli("update", name)).toEqual({ code: 3, output: `Approval needed for ${name}. Use --yes to approve.\n` });
    expect((await cli("update", name, "--yes")).output).toBe(`Updated ${name}.\n${RESTART}`);
    const after = await loadConfig();
    expect(after.plugins).toEqual(before.plugins);
    expect(after.approved.filter(pin => pin.startsWith(name + "@"))).toHaveLength(1);
    expect(after.approved).not.toEqual(before.approved);
    expect((await availablePlugins(null, false)).plugins.has(name)).toBe(true);
    const listed = (await cli("list", "--bubble", bubble.data.id, "--json")).output;
    expect(listed).toContain(`"name":"${name}","enabled":false,"override":"off"`);
    expect((await cli("list", "--global", "--json")).output).toContain(`"name":"${name}","enabled":true,"override":null`);
    expect((await cli("update", name, "--yes")).output).toBe(`${name} is up to date\n`);
  });

  test("update --from copies the folder and refuses new, built-in and misused names", async () => {
    registerBuiltins([]);
    const name = "brief-copied";
    await makePlugin(name);
    expect((await cli("enable", name, "--global", "--yes")).code).toBe(0);
    const work = join(home.path(), "work", name);
    await mkdir(work, { recursive: true });
    await writeFile(join(work, "index.ts"), pluginTemplate(name)["index.ts"] ?? "");
    await writeFile(join(work, "extra.txt"), "new file");
    expect((await cli("update", name, "--from", work, "--yes")).output).toBe(`Updated ${name}.\n${RESTART}`);
    expect(await Bun.file(join(paths.plugins, name, "extra.txt")).text()).toBe("new file");
    expect((await cli("update", name, "--from", work, "--yes")).output).toBe(`${name} is up to date\n`);
    expect((await loadConfig()).plugins).toContain(name);

    const fresh = await cli("update", "brief-never", "--yes");
    expect(fresh.code).toBe(1);
    expect(fresh.output).toContain("orca plugin enable brief-never");
    const fixture = await loadForCheck(join(paths.plugins, name), name);
    if (!fixture.ok) throw new Error(fixture.error);
    registerBuiltins([{ name: "core-one", dir: "builtins/core-one", index: async () => ({ default: fixture.data.plugin }), ui: null, background: null }]);
    try {
      expect(await cli("update", "core-one")).toEqual({ code: 1, output: "core-one is supplied by Orca and updates with orca\n" });
    } finally { registerBuiltins([]); }
    expect((await cli("update", name, "brief-two", "--from", work)).code).toBe(2);
    expect((await cli("update", name, "--global")).code).toBe(2);
    expect((await cli("update", name, "--bubble")).code).toBe(2);
  });

  test("a never-approved plugin still points to enable", async () => {
    registerBuiltins([]);
    await makePlugin("brief-unseen");
    expect((await availablePlugins(null, false)).problems.find(p => p.name === "brief-unseen")?.problem).toBe("not approved (new): run orca plugin enable brief-unseen");
  });
});

describe("orca pull", () => {
  const sink = (): { write: (text: string) => void; isTTY: boolean; text: () => string } => {
    let all = "";
    return { write: text => { all += text; }, isTTY: false, text: () => all };
  };

  test("orca pull prints one line: moved, already up to date, or failed with the old binary kept; a successful pull starts the reload", async () => {
    const reloads: string[] = [];
    const reload = (binary: string): { ok: true; data: string } => { reloads.push(binary); return ok("log"); };
    const moved = sink(), err = sink();
    expect(await pull(moved, err, false, async () => ok({ binary: "/b/orca", from: "a".repeat(40), to: "b".repeat(40) }), reload)).toBe(0);
    expect(moved.text()).toBe(`✓ orca aaaaaaa → bbbbbbb\n`);
    const same = sink();
    expect(await pull(same, err, false, async () => ok({ binary: "/b/orca", from: "c".repeat(40), to: "c".repeat(40) }), reload)).toBe(0);
    expect(same.text()).toBe(`✓ orca ccccccc is already up to date\n`);
    expect(reloads).toEqual(["/b/orca", "/b/orca"]);
    const failed = sink(), failedErr = sink();
    expect(await pull(failed, failedErr, false, async () => fail("harness checkout has dirty or untracked files"), reload)).toBe(1);
    expect(failedErr.text()).toContain("✗ orca pull failed: harness checkout has dirty or untracked files");
    expect(failedErr.text()).toContain("the installed orca was not replaced");
    expect(reloads.length).toBe(2);
  });
});

describe("orca pull of the runtime clone", () => {
  const offline: UpdateCommand = async (argv, cwd, env) => argv.includes("fetch") ? { code: 1, out: "", err: "offline" } : updateCommand(argv, cwd, env);
  const git = (cwd: string, home: string, ...args: string[]): void => {
    const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    expect(done.exitCode).toBe(0);
  };
  const runtime = async (): Promise<{ home: string; app: string; object: string }> => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "orca-pull-")));
    const app = installedApp(home);
    mkdirSync(app, { recursive: true, mode: 0o755 });
    git(app, home, "init", "-q", "-b", "main");
    git(app, home, "remote", "add", "origin", HARNESS_ORIGIN);
    writeFileSync(join(app, "README.md"), "orca\n");
    git(app, home, "add", "README.md");
    git(app, home, "commit", "-q", "-m", "first");
    const objects = join(app, ".git", "objects");
    const folder = readdirSync(objects).find(name => /^[0-9a-f]{2}$/.test(name)) ?? "";
    const object = join(objects, folder, readdirSync(join(objects, folder))[0] ?? "");
    const file = join(home, `src-${crypto.randomUUID()}`);
    writeFileSync(file, "binary");
    chmodSync(file, 0o755);
    expect((await withInstallation(home, false, installation => installation.replace(file))).ok).toBe(true);
    return { home, app, object };
  };

  test("a git object hard-linked by a local clone passes the safety walk and the pull goes on to fetch", async () => {
    const { home, object } = await runtime();
    linkSync(object, join(home, "clone-object"));
    expect(lstatSync(object).nlink).toBe(2);
    const pulled = await pullHarness({ home, command: offline });
    expect(pulled.ok ? "" : pulled.error).toBe("git fetch failed (exit 1): offline");
  });

  test("a group-writable file in the runtime's .git is refused with that reason", async () => {
    const { home, app } = await runtime();
    const description = join(app, ".git", "description");
    chmodSync(description, 0o664);
    const pulled = await pullHarness({ home, command: offline });
    expect(pulled.ok ? "" : pulled.error).toBe(`refusing unsafe file: ${description} (group/world writable (mode 664))`);
  });
});

describe("install:local", () => {
  const binary = (dir: string, text: string): string => { const file = join(dir, `src-${crypto.randomUUID()}`); writeFileSync(file, text); chmodSync(file, 0o755); return file; };

  test("install:local puts orca in ~/.local/bin with a receipt, replaces its own binary, and refuses one it did not install", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "orca-install-")));
    const first = await withInstallation(home, false, installation => installation.replace(binary(home, "one")));
    expect(first).toEqual({ ok: true, data: join(home, ".local", "bin", "orca") });
    expect(readFileSync(join(home, ".local", "bin", "orca"), "utf8")).toBe("one");
    const second = await withInstallation(home, true, installation => installation.replace(binary(home, "two")));
    expect(second.ok).toBe(true);
    expect(readFileSync(join(home, ".local", "bin", "orca"), "utf8")).toBe("two");
    writeFileSync(join(home, ".local", "bin", "orca"), "#!/bin/sh\nexec bun main.ts\n");
    const refused = await withInstallation(home, false, installation => installation.replace(binary(home, "three")));
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error).toContain("refusing to overwrite unrelated or modified executable");
    const fresh = mkdtempSync(join(tmpdir(), "orca-install-"));
    mkdirSync(join(fresh, ".local", "bin"), { recursive: true });
    writeFileSync(join(fresh, ".local", "bin", "orca"), "#!/bin/sh\n");
    const launcher = await withInstallation(fresh, false, installation => installation.replace(binary(fresh, "x")));
    expect(launcher.ok ? "" : launcher.error).toContain("launcher script you wrote yourself");
  });

  test("install:local names the failed check: a hard-linked binary, a group-writable binary", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "orca-install-")));
    expect((await withInstallation(home, false, installation => installation.replace(binary(home, "one")))).ok).toBe(true);
    const target = join(home, ".local", "bin", "orca"), copy = join(home, "copy");
    linkSync(target, copy);
    const linked = await withInstallation(home, true, installation => installation.replace(binary(home, "two")));
    expect(linked.ok ? "" : linked.error).toBe(`refusing unsafe file: ${target} (hard-linked (nlink 2))`);
    unlinkSync(copy);
    chmodSync(target, 0o775);
    const writable = await withInstallation(home, true, installation => installation.replace(binary(home, "two")));
    expect(writable.ok ? "" : writable.error).toBe(`refusing unsafe file: ${target} (group/world writable (mode 775))`);
  });
});

describe("orca delete", () => {
  const home = tempHome("cli-delete");

  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [], err: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array): boolean => { out.push(String(chunk)); return true; };
    process.stderr.write = (chunk: string | Uint8Array): boolean => { err.push(String(chunk)); return true; };
    try { return { code: await main(argv), out: out.join(""), err: err.join("") }; } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
  }

  test("orca delete removes a chat with its folder and worktrees; a chat whose delete was interrupted is not listed, refuses orca msg, and orca delete finishes it", async () => {
    const whole = await createConversation(join(home.path(), "whole"), "whole");
    const interrupted = await createConversation(join(home.path(), "interrupted"), "interrupted");
    for (const chat of [whole, interrupted]) mkdirSync(join(paths.worktrees(chat.id), "branch"), { recursive: true });
    expect(await run(["delete", "--conversation", whole.id])).toEqual({ code: 0, out: `deleted ${whole.id}\n`, err: "" });
    expect([paths.conversation(whole.id), paths.worktrees(whole.id)].filter(path => existsSync(path))).toEqual([]);

    expect(await markDeleting(interrupted.id)).toEqual(ok(null));
    expect((await run(["list"])).out).not.toContain(interrupted.id);
    expect(await run(["msg", "are you there", "--conversation", interrupted.id])).toEqual({ code: 1, out: "", err: "orca: interrupted is being deleted and takes no messages\n" });
    expect(await pending(interrupted.id, "orchestrator")).toEqual([]);
    expect(await run(["delete", "--conversation", interrupted.id])).toEqual({ code: 0, out: `deleted ${interrupted.id}\n`, err: "" });
    expect([paths.conversation(interrupted.id), paths.worktrees(interrupted.id)].filter(path => existsSync(path))).toEqual([]);
    expect(await run(["delete", "--conversation", interrupted.id])).toEqual({ code: 1, out: "", err: `orca: no conversation ${interrupted.id}\n` });
  });
});

describe("orca msg and orca -p take their text in any order", () => {
  const home = tempHome("cli-msg-text");
  const usage = 'usage: orca msg "text" [--conversation id]\n';

  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [], err: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array): boolean => { out.push(String(chunk)); return true; };
    process.stderr.write = (chunk: string | Uint8Array): boolean => { err.push(String(chunk)); return true; };
    try { return { code: await main(argv), out: out.join(""), err: err.join("") }; } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
  }

  test("the text is delivered whether it comes before or after --conversation", async () => {
    const chat = await createConversation(join(home.path(), "msg"), "msg");
    const release = await tryStorageLock(lockPath(chat.id), chat.id);
    if (release === null) throw new Error("daemon lock taken");
    try {
      expect(await run(["msg", "--conversation", chat.id, "flag first"])).toEqual({ code: 0, out: `sent to ${chat.id}\n`, err: "" });
      expect(await run(["msg", "text first", "--conversation", chat.id])).toEqual({ code: 0, out: `sent to ${chat.id}\n`, err: "" });
    } finally { await release(); }
    expect((await pending(chat.id, "orchestrator")).map(p => p.message.text)).toEqual(["flag first", "text first"]);
  });

  test("no text, several texts, a text starting with -- or a flag without its value is refused and nothing is sent", async () => {
    const chat = await createConversation(join(home.path(), "refused"), "refused");
    expect(await run(["msg", "--conversation", chat.id])).toEqual({ code: 2, out: "", err: `orca: msg needs the text to send\n${usage}` });
    expect(await run(["msg", "--conversation", chat.id, "one", "two"])).toEqual({ code: 2, out: "", err: `orca: msg takes one text argument, got 2: "one" "two"; quote the text\n${usage}` });
    expect(await run(["msg", "--hello", "--conversation", chat.id])).toEqual({ code: 2, out: "", err: `orca: msg unknown flag --hello (the text cannot start with "--")\n${usage}` });
    expect(await run(["msg", "hi", "--conversation"])).toEqual({ code: 2, out: "", err: `orca: msg --conversation needs a value\n${usage}` });
    expect(await run(["msg", "", "--conversation", chat.id])).toEqual({ code: 2, out: "", err: `orca: msg needs the text to send\n${usage}` });
    expect(await pending(chat.id, "orchestrator")).toEqual([]);
    expect((await run(["-p", "--json"])).err).toStartWith("orca: -p needs a task\nusage: orca -p");
    expect((await run(["-p", "--json", "one", "two"])).err).toStartWith('orca: -p takes one task argument, got 2: "one" "two"; quote the task\nusage: orca -p');
    expect((await run(["--print", "--model"])).err).toStartWith("orca: --print --model needs a value\nusage: orca -p");
    expect((await run(["-p", "--verbose", "task"])).code).toBe(2);
  });

  test("the task of -p is the one argument that is not a flag or a flag's value, in any order", () => {
    for (const args of [["task", "--json", "--model", "m"], ["--model", "m", "--json", "task"], ["--cwd", "/tmp", "task", "--yes", "--conversation", "c", "--bundle", "b"]]) {
      expect(textArgument(args, HEADLESS_FLAGS, "task", "a task")).toEqual(ok("task"));
    }
    expect(textArgument(["--conversation", "c", "- a list item"], MSG_FLAGS, "text", "the text to send")).toEqual(ok("- a list item"));
  });
});

describe("orca logout gemini", () => {
  const home = tempHome("cli-gemini");

  test("CLI logout is limited to the requested Gemini subscription alias", async () => {
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    const chat = await createConversation(home.path(), "logout");
    const config = await loadConfig();
    await selectAntigravityProfile("work", false, async () => ok(null), null);
    await selectAntigravityProfile("personal", false, async () => ok(null), null);
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    for (const provider of ["anthropic", "openai", "google"]) {
      expect(await runCommand(logout, [provider, "work", "--conversation", chat.id], write, write)).toBe(1);
      expect(messages.at(-1)).toContain("usage: /logout gemini");
    }
    expect((await readAntigravityProfiles()).profiles).toEqual(["personal", "work"]);
    expect(await runCommand(logout, ["gemini", "work", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toContain("removed saved gemini:work");
    expect(await readAntigravityProfiles()).toEqual({ profiles: ["personal"], selected: "personal" });
    expect(await loadConfig()).toEqual(config);
    expect(await readConversation(chat.id)).toEqual(chat);
  });
});

describe("API-key accounts", () => {
  const home = tempHome("cli-api-keys");

  test.each([
    ["openrouter", ["acme/new:free", "acme/new:batch", "anthropic/claude-sonnet-4.5:free", "openai/gpt-5", "anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5"],
    ["openrouter", ["acme/new:free", "openai/gpt-5:batch", "openai/gpt-5"], "openai/gpt-5"],
    ["openrouter", ["acme/new:free", "acme/other"], "acme/other"],
    ["openrouter", ["acme/new:free"], "acme/new:free"],
    ["openai", ["o3-deep-research", "gpt-5-pro", "gpt-5.1-preview", "gpt-5", "gpt-4.1"], "gpt-5"],
    ["openai", ["gpt-5-pro"], "gpt-5-pro"],
    ["anthropic", ["claude-new", "claude-old"], "claude-new"],
    ["openai", [], undefined],
  ] satisfies [ProviderName, string[], string | undefined][])("a %s key account starts on a sensible model from %p", (name, offered, expected) => {
    expect(defaultModel(name, offered)).toBe(expected);
  });

  test("login openrouter --key checks and saves the key, selects it for the chat, /model lists OpenRouter models, effort is refused and logout removes it", async () => {
    const run = (name: string) => {
      const found = command(name)?.run ?? null;
      if (found === null) throw new Error(`missing ${name} command`);
      return found;
    };
    const chat = await createConversation(home.path(), "keys");
    const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        if (request.url === "https://openrouter.ai/api/v1/key") return request.headers.get("authorization") === "Bearer sk-or-good" ? Response.json({ data: {} }) : Response.json({}, { status: 401 });
        if (request.url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [
          { id: "acme/fresh:free", supported_parameters: ["tools"] },
          { id: "acme/coder", context_length: 100000, supported_parameters: ["tools"] },
          { id: "acme/chat-only", supported_parameters: ["temperature"] },
        ] });
        return new Response("unexpected", { status: 500 });
      }, { preconnect: fetch.preconnect },
    ));
    try {
      const written: string[] = [];
      const ctx = (key: string): CommandContext => ({ ...cliContext(chat.id, home.path(), text => { written.push(text); }), secret: async () => ok(key) });
      expect(await run("login")(["openrouter", "work", "--key"], ctx("sk-or-bad"))).toEqual(fail("OpenRouter rejected this API key; nothing was saved."));
      expect(existsSync(join(paths.runtime, "auth", "api-keys", "openrouter", "work.json"))).toBe(false);
      const saved = await run("login")(["openrouter", "work", "--key"], ctx("sk-or-good"));
      expect(saved).toEqual(ok("signed in to openrouter:work; using openrouter:work; the model changed from claude-sonnet-5-5 to acme/coder (model picks another)"));
      expect(written.join("")).not.toContain("sk-or-good");
      expect((await readConversation(chat.id))?.model).toBe("acme/coder");
      expect((await loadConfig()).openrouterAccount).toBe("work");
      expect((await loadConfig()).account).toBe("");
      expect(await modelChoices("acme/coder")).toEqual(ok([
        { value: "acme/fresh:free", label: "acme/fresh:free", detail: "openrouter", current: false },
        { value: "acme/coder", label: "acme/coder", detail: "openrouter", current: true },
      ]));
      expect(await run("accounts")(["openrouter:work"], ctx(""))).toEqual(ok("using openrouter:work from the next request"));
      expect(await run("model")(["acme/retired"], ctx(""))).toEqual({ ...fail("model not changed: \"acme/retired\" is not a model of openrouter:work, which offers acme/fresh:free, acme/coder. orca model list shows the available models."), exit: 2 });
      expect((await readConversation(chat.id))?.model).toBe("acme/coder");
      await savedOn(chat.id, "acme/retired");
      expect(await run("accounts")(["openrouter:work"], ctx(""))).toEqual(ok("using openrouter:work from the next request; acme/retired is not in this key's model list, pick one with /model"));
      expect(await run("model")(["acme/coder"], ctx(""))).toEqual(ok("model acme/coder from the next request"));
      expect(await run("effort")(["high"], ctx(""))).toEqual(fail("OpenRouter accounts do not support reasoning effort. Use /model to choose a model."));
      expect(await run("fast")(["on"], ctx(""))).toEqual(fail("OpenRouter accounts do not support fast mode. Use /model to choose a model."));
    } finally { mock.mockRestore(); }
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    expect(await runCommand(logout, ["openrouter", "work", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toBe("removed API-key account openrouter:work\n");
    expect(await runCommand(logout, ["openrouter", "work", "--conversation", chat.id], write, write)).toBe(1);
    expect(messages.at(-1)).toContain("no API-key account openrouter:work");
  });

  test("login ollama asks for the address (default localhost), selects the account, /model lists installed models live and warns about a small context; logout removes it", async () => {
    const run = (name: string) => {
      const found = command(name)?.run ?? null;
      if (found === null) throw new Error(`missing ${name} command`);
      return found;
    };
    const chat = await createConversation(home.path(), "ollama");
    const server = fakeOllama([
      { name: "llama3.1:8b", capabilities: null, numCtx: 65536, maximum: 131072, loaded: null },
      { name: "qwen3:8b", capabilities: ["completion", "tools"], numCtx: null, maximum: 40960, loaded: 8192 },
      { name: "nomic-embed-text:latest", capabilities: ["embedding"], numCtx: null, maximum: 2048, loaded: null },
    ], []);
    const warning = "Ollama runs qwen3:8b with a 8192-token context, which silently cuts orca's prompt; set OLLAMA_CONTEXT_LENGTH=64000 (or the context length slider in Ollama's settings) and restart Ollama.";
    try {
      const asked: string[] = [];
      const ctx: CommandContext = { ...cliContext(chat.id, home.path(), () => {}), input: async (question, initial) => { asked.push(`${question}${initial}`); return ok(`${server.url}/`); } };
      const down = await closedPort();
      const refused = await run("login")(["ollama", "home", "--url", down], ctx);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toEndWith("Nothing was saved.");
      expect(asked).toEqual([]);
      const saved = await run("login")(["ollama", "home"], ctx);
      expect(asked).toEqual(["Ollama server address for ollama:home: http://localhost:11434"]);
      expect(saved).toEqual(ok(`signed in to ollama:home; using ollama:home; the model changed from claude-sonnet-5-5 to ollama:qwen3:8b (model picks another). ${warning}`));
      expect((await readConversation(chat.id))?.model).toBe("ollama:qwen3:8b");
      expect((await loadConfig()).ollamaAccount).toBe("home");
      expect(await modelChoices("ollama:qwen3:8b")).toEqual(ok([
        { value: "ollama:llama3.1:8b", label: "ollama:llama3.1:8b", detail: "ollama (tool support unknown)", current: false },
        { value: "ollama:qwen3:8b", label: "ollama:qwen3:8b", detail: "ollama", current: true },
      ]));
      expect(await run("model")(["ollama:llama3.1:8b"], ctx)).toEqual(ok("model ollama:llama3.1:8b from the next request"));
      expect(await run("model")(["ollama:qwen3:8b"], ctx)).toEqual(ok(`model ollama:qwen3:8b from the next request. ${warning}`));
      expect(await run("accounts")(["ollama:home"], ctx)).toEqual(ok(`using ollama:home from the next request. ${warning}`));
      expect(await run("effort")(["high"], ctx)).toEqual(fail("Ollama accounts do not support reasoning effort. Use /model to choose a model."));
      expect(await run("fast")(["on"], ctx)).toEqual(fail("Ollama accounts do not support fast mode. Use /model to choose a model."));
      expect(await run("login")(["ollama", "home", "--url", "http://gpu.example.com:11434"], ctx)).toEqual(fail("the Ollama address must be https (http is allowed for localhost, 127.0.0.1 and [::1]); nothing was saved."));
    } finally { await server.stop(); }
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    expect(await runCommand(logout, ["ollama", "home", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toBe("removed Ollama account ollama:home\n");
    expect(await runCommand(logout, ["ollama", "home", "--conversation", chat.id], write, write)).toBe(1);
    expect(messages.at(-1)).toContain("no Ollama account ollama:home");
    await saveConfig({ ollamaAccount: "" });
  });

  test("login external asks for the address and the optional key, selects the account, /model lists the server's models live and warns about a small context; logout removes it", async () => {
    const run = (name: string) => {
      const found = command(name)?.run ?? null;
      if (found === null) throw new Error(`missing ${name} command`);
      return found;
    };
    const chat = await createConversation(home.path(), "external");
    const server = fakeExternal([
      { id: "qwen4-35b-a3b", extra: { meta: { n_ctx: 32768 } } },
      { id: "Qwen/Qwen4-35B-A3B", extra: { max_model_len: 131072 } },
    ], { key: "sk-local", props: null, replies: [] });
    const warning = "the server runs qwen4-35b-a3b with a 32768-token context, too small for orca's prompt; start it with at least 64000 tokens (llama-server -c 64000, vLLM --max-model-len 64000, or the context length in LM Studio).";
    try {
      const asked: string[] = [];
      const ctx: CommandContext = { ...cliContext(chat.id, home.path(), () => {}),
        input: async (question, initial) => { asked.push(`${question}${initial}`); return ok(`${server.url}/`); },
        secret: async question => { asked.push(question); return ok("sk-local"); } };
      expect(await run("login")(["external", "gpu", "--url", server.url], ctx)).toEqual(fail(`${server.url}/v1 needs an API key (HTTP 401); add --key. Nothing was saved.`));
      expect(asked).toEqual([]);
      const saved = await run("login")(["external", "gpu", "--key"], ctx);
      expect(asked).toEqual(["server address for external:gpu (for example http://localhost:8080/v1): ", "API key for external:gpu: "]);
      expect(saved).toEqual(ok(`signed in to external:gpu; using external:gpu; the model changed from claude-sonnet-5-5 to external:qwen4-35b-a3b (model picks another). ${warning}`));
      expect((await readConversation(chat.id))?.model).toBe("external:qwen4-35b-a3b");
      expect((await loadConfig()).externalAccount).toBe("gpu");
      expect(await modelChoices("external:qwen4-35b-a3b")).toEqual(ok([
        { value: "external:qwen4-35b-a3b", label: "external:qwen4-35b-a3b", detail: "external", current: true },
        { value: "external:Qwen/Qwen4-35B-A3B", label: "external:Qwen/Qwen4-35B-A3B", detail: "external", current: false },
      ]));
      const listed = await orcaModel(chat.id, ["list", "Qwen"]);
      expect(listed.code).toBe(0);
      expect(listed.text).toContain("external:gpu\n  external:Qwen/Qwen4-35B-A3B\n");
      expect(await run("model")(["external:Qwen/Qwen4-35B-A3B"], ctx)).toEqual(ok("model external:Qwen/Qwen4-35B-A3B from the next request"));
      expect(await run("model")(["external:qwen4-35b-a3b"], ctx)).toEqual(ok(`model external:qwen4-35b-a3b from the next request. ${warning}`));
      expect(await run("model")(["external:gone"], ctx)).toMatchObject({ ok: false, exit: 2 });
      expect(await run("accounts")(["external:gpu"], ctx)).toEqual(ok(`using external:gpu from the next request. ${warning}`));
      expect(await run("effort")(["high"], ctx)).toEqual(fail("external servers do not support reasoning effort. Use /model to choose a model."));
      expect(await run("fast")(["on"], ctx)).toEqual(fail("external servers do not support fast mode. Use /model to choose a model."));
      expect(server.requests.every(request => request.authorization === "Bearer sk-local" || request.authorization === null)).toBe(true);
      expect(await run("login")(["external", "gpu", "--url", "http://gpu.example.com:8080/v1"], ctx)).toEqual(fail("the server address must be https (http is allowed for localhost, 127.0.0.1 and [::1]); nothing was saved."));
    } finally { await server.stop(); }
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    expect(await runCommand(logout, ["external", "gpu", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toBe("removed external server account external:gpu\n");
    await saveConfig({ externalAccount: "" });
  });
});

const INSTALLED: FakeModel[] = [
  { name: "llama3.1:8b", capabilities: null, numCtx: 65536, maximum: 131072, loaded: null },
  { name: "qwen3:latest", capabilities: ["completion", "tools"], numCtx: 65536, maximum: 131072, loaded: null },
  { name: "nomic-embed-text:latest", capabilities: ["embedding"], numCtx: null, maximum: 2048, loaded: null },
];
const UNLISTED = "the chat's model \"claude-sonnet-5-5\" is not in these lists; orca model <model> switches\n";

async function savedOn(chat: string, model: string): Promise<void> {
  const current = await readConversation(chat);
  if (current === null) throw new Error(`no conversation ${chat}`);
  await saveConversation({ ...current, model });
}

async function withOllama(models: FakeModel[], run: () => Promise<void>): Promise<void> {
  const server = fakeOllama(models, []);
  try {
    expect((await saveOllama("home", server.url, fetch, null)).ok).toBe(true);
    await saveConfig({ ollamaAccount: "home" });
    await run();
  } finally { await server.stop(); }
}

async function orcaModel(chat: string, args: string[]): Promise<{ code: number; text: string; model: string | null }> {
  const model = command("model");
  if (model === null) throw new Error("missing model command");
  const said: string[] = [];
  const write = (text: string): void => { said.push(text); };
  const code = await runCommand(model, [...args, "--conversation", chat], write, write);
  return { code, text: said.join(""), model: (await readConversation(chat))?.model ?? null };
}

async function modelPicker(chat: string, cwd: string): Promise<Result<Choices>> {
  const ask = command("model")?.ask ?? null;
  if (ask === null || ask.kind !== "pick") throw new Error("model has no picker");
  return ask.choices(cliContext(chat, cwd, () => {}));
}

describe("orca model", () => {
  const home = tempHome("cli-model");

  test.each([
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5", true],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5:nitro", true],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5:floor", true],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5:exacto", true],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5:online", true],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5:free", false],
    [["anthropic/claude-sonnet-4.5"], "anthropic/claude-opus-4.5:nitro", false],
    [["ollama:qwen3:latest"], "ollama:qwen3", true],
    [["ollama:qwen3:latest"], "ollama:qwen3:latest", true],
    [["ollama:qwen3:8b"], "ollama:qwen3", false],
    [["gpt-4o-mini"], "ft:gpt-4o-mini:acme::abc123", true],
    [["gpt-4o-mini"], "ft:gpt-9:acme::abc123", false],
    [["claude-opus-4-1-20250805"], "claude-opus-4-1", true],
    [["claude-opus-4-1-20250805"], "claude-opus-4", false],
    [[], "gpt-5", false],
  ] satisfies [string[], string, boolean][])("an account listing %p offers %s: %p", (listed, model, expected) => {
    expect(offersModel(listed, model)).toBe(expected);
  });

  test.each(["--all", "--list", "-x", "two words", "ollama:missing", "gpt-not-a-model", "acme/coder"])("orca model %s is refused with exit 2 and the chat keeps its model", async refused => {
    await withOllama(INSTALLED, async () => {
      const chat = await createConversation(home.path(), "refused");
      const done = await orcaModel(chat.id, [refused]);
      expect({ code: done.code, model: done.model }).toEqual({ code: 2, model: null });
      expect(done.text).toStartWith(`orca: model not changed: ${JSON.stringify(refused)} `);
    });
  });

  test.each(["ollama:llama3.1:8b", "ollama:qwen3:latest", "ollama:qwen3"])("orca model %s is saved: the Ollama server lists it, or lists it as :latest", async accepted => {
    await withOllama(INSTALLED, async () => {
      const chat = await createConversation(home.path(), "accepted");
      const done = await orcaModel(chat.id, [accepted]);
      expect({ code: done.code, model: done.model }).toEqual({ code: 0, model: accepted });
    });
  });

  test("an account whose model list is empty cannot be checked against, so the id is saved", async () => {
    await withOllama(INSTALLED.filter(model => model.capabilities?.includes("embedding") === true), async () => {
      const chat = await createConversation(home.path(), "empty");
      const done = await orcaModel(chat.id, ["ollama:phi4"]);
      expect({ code: done.code, model: done.model }).toEqual({ code: 0, model: "ollama:phi4" });
    });
  });

  test("--help prints usage; list and no argument print the signed-in accounts' models, list <text> only the matching ids, and none of them changes the chat", async () => {
    await withOllama(INSTALLED, async () => {
      const chat = await createConversation(home.path(), "listing");
      const help = await orcaModel(chat.id, ["--help"]);
      expect({ code: help.code, model: help.model }).toEqual({ code: 0, model: null });
      expect(help.text).toStartWith("usage: model [model|list [text]]\n");
      const all = { code: 0, text: `ollama:home\n  ollama:llama3.1:8b\n  ollama:qwen3:latest\n${UNLISTED}`, model: null };
      expect(await orcaModel(chat.id, ["list"])).toEqual(all);
      expect(await orcaModel(chat.id, [])).toEqual(all);
      expect(await orcaModel(chat.id, ["list", "qwen"])).toEqual({ code: 0, text: `ollama:home\n  ollama:qwen3:latest\n${UNLISTED}`, model: null });
      expect(await orcaModel(chat.id, ["ollama:qwen3:latest"])).toEqual({ code: 0, text: "model ollama:qwen3:latest from the next request\n", model: "ollama:qwen3:latest" });
      expect((await orcaModel(chat.id, ["list"])).text).toBe("ollama:home\n  ollama:llama3.1:8b\n  ollama:qwen3:latest (current)\norca model <model> switches\n");
    });
  });

  test("a chat saved on something that is not a model is offered every signed-in account's models by the picker, and picking one recovers it", async () => {
    await withOllama(INSTALLED, async () => {
      const chat = await createConversation(home.path(), "broken");
      await savedOn(chat.id, "list");
      expect(await modelPicker(chat.id, home.path())).toEqual(ok({ title: "switch model   (\"list\" cannot be used)", choices: [
        { value: "ollama:llama3.1:8b", label: "ollama:llama3.1:8b", detail: "ollama:home", current: false },
        { value: "ollama:qwen3:latest", label: "ollama:qwen3:latest", detail: "ollama:home", current: false },
      ] }));
      expect(await orcaModel(chat.id, ["ollama:llama3.1:8b"])).toEqual({ code: 0, text: "model ollama:llama3.1:8b from the next request\n", model: "ollama:llama3.1:8b" });
    });
  });
});

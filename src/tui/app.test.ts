import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { main } from "../cli/main";
import { loadConfig, paths, saveConfig, type Result } from "../config";
import { drainEvents } from "../core/events";
import { createBubble, ensureBubble, joinBubble, joinMisc, readBubble, setBubblePlugin } from "../core/bubbles";
import { writeStored } from "../api/auth/api-keys";
import { saveClaudeTokens } from "../api/auth/claude";
import { missingAccount } from "../core/missing-account";
import { COMMANDS, type Run } from "../core/commands";
import { askUser, pendingConfirms } from "../core/confirm";
import { createConversation, markDeleting, readConversation } from "../core/conversations";
import { writeStatus } from "../core/daemon/channel";
import { reloadHost } from "../core/host/client";
import { pending } from "../core/inbox";
import { removeConversation, renameConversation } from "../core/lifecycle";
import { pluginHash } from "../core/plugins/loader";
import { say } from "../core/daemon/client";
import { refuse } from "../core/runner/refusal";
import { builtinPlugins, defineBackground, definePlugin, defineUi, noHooks, registerBuiltins, type BuiltinPlugin } from "../core/plugins";
import type { Row } from "../core/plugins/types";
import { newRun, updateRun, writeRun, type RunRecord } from "../core/runner/runs";
import { openTranscript } from "../core/transcript";
import { setTrust } from "../core/trust";
import { markSeen, readSeen } from "../core/viewer";
import { tempHome } from "../test/home";
import { fakeExternal, installExampleHost } from "../test/external";
import { EXAMPLE, runnerPlugin } from "../test/plugins";
import type { NewEntry } from "../core/types";
import { agentRows, type AgentRun, type Clock } from "./agents";
import { App, type AppDeps } from "./app";
import { groupHeading, isHeading } from "./archive";
import { toolLabel } from "../core/toolview";
import { keyLogRedacted, type Key, type screens, selectionMarks, tabTitle, directoryReport, type Terminal } from "./components";
import { pickFilter, pickHint, pickKey, pickMatches, pickRows, pickStart, searchHint, searchKey, type PickState } from "./pick";
import { renderWork, settleRow, stepRow, wheelWork, workTop } from "./work";
import { paletteSelected } from "./orcs";

const NO_TAB: Pick<AppDeps, "conversation" | "newTab" | "tab" | "missingAccount"> = { conversation: null, newTab: async () => ({ ok: false, error: "no tab here" }), tab: null, missingAccount: async () => null };

describe("the app", () => {
  const home = tempHome("tui");

  function googleFixture(directory: string) {
    const savedEnv = { PATH: process.env.PATH, SSH_CONNECTION: process.env.SSH_CONNECTION, SSH_TTY: process.env.SSH_TTY };
    const catalog = join(directory, "models");
    const approval = join(directory, "approval");
    writeFileSync(catalog, "test-high\tGemini High");
    writeFileSync(join(directory, "agy"), `#!${process.execPath}
const file = name => Bun.file(import.meta.dir + "/" + name);
if (process.argv[2] === "models") { console.log(await file("models").text()); process.exit(0); }
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (method === "authenticate") {
    while (!await file("approval").exists()) await Bun.sleep(10);
  }
  const result = method === "initialize" ? {
    protocolVersion: 1, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { auth: { logout: {} } },
  } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`, { mode: 0o700 });
    process.env.PATH = directory + ":" + (savedEnv.PATH ?? "");
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    return { catalog, approval, restore() {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    } };
  }

  function fakeTerminal() {
    const keys: ((key: Key) => void)[] = [];
    const acts: ((action: screens.ScreenAction) => void)[] = [];
    const handed: string[][] = [];
    const titles: string[] = [];
    const directories: string[] = [];
    const state: { screen: screens.Screen | null } = { screen: null };
    const terminal: Terminal = { cols: 100, rows: 30, write() {}, setTitle: (title, directory) => { titles.push(title); directories.push(directory); }, onKey: cb => { keys.push(cb); }, onResize() {}, open() {}, close() {}, eraseOnExit() {},
      show: screen => { state.screen = screen; }, scroll() {}, onAction: cb => { acts.push(cb); }, selection: () => "", signal: () => true, answersStatus: () => false, handOver: async argv => { handed.push(argv); return 0; } };
    const press = async (...list: Key[]): Promise<void> => { for (const key of list) { for (const cb of keys) cb(key); await Bun.sleep(20); } };
    const type = async (text: string): Promise<void> => { await press(...[...text].map(ch => ({ name: "char", text: ch }))); };
    const text = (): string => {
      const s = state.screen;
      if (s === null) return "";
      const plain = (rows: string[]): string => Bun.stripANSI(rows.join("\n"));
      return s.kind === "page" ? plain(s.rows) : plain([...s.items.flatMap(i => i.kind === "fold" ? [i.title, ...i.rows] : i.rows), ...s.tail, ...s.notices.flatMap(n => n.rows), ...s.footer, ...(s.overlay?.rows ?? [])]);
    };
    const shows = async (wanted: string, ms = 1000): Promise<string> => {
      for (let waited = 0; waited < ms && !text().includes(wanted); waited += 20) await Bun.sleep(20);
      return text();
    };
    const dismiss = async (): Promise<void> => { if ((await shows("bubble for this chat", 300)).includes("bubble for this chat")) await press({ name: "escape" }); };
    const act = async (action: screens.ScreenAction): Promise<void> => { for (const cb of acts) cb(action); await Bun.sleep(20); };
    const header = (): string => state.screen?.kind === "chat" ? state.screen.header?.account ?? "" : "";
    const command = (line: string) => press({ name: "paste", text: line }, { name: "enter" });
    return { terminal, press, type, text, shows, act, dismiss, header, command, titles, directories, screen: (): screens.Screen | null => state.screen };
  }

  function pickerOf(a: App): (t: { shows: (wanted: string, ms: number) => Promise<string>; press: (...keys: Key[]) => Promise<void> }) => Promise<void> {
    const offer = a["offerBubble"].bind(a);
    let offered: Promise<void> | null = null;
    a["offerBubble"] = () => { offered = offer(); return offered; };
    return async t => {
      if (offered === null) return;
      if ((await t.shows("bubble for this chat", 5000)).includes("bubble for this chat")) await t.press({ name: "escape" });
      await offered;
    };
  }

  async function eventually(ready: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
    for (let waited = 0; waited < ms && !await ready(); waited += 20) await Bun.sleep(20);
  }

  async function app(dir: string, now = 0, newTab: AppDeps["newTab"] = NO_TAB.newTab, tab: AppDeps["tab"] = null, missing: AppDeps["missingAccount"] = NO_TAB.missingAccount) {
    const t = fakeTerminal();
    const started: string[] = [];
    const stopped: string[] = [];
    const exits: number[] = [];
    const copied: string[] = [];
    const a = new App({ terminal: t.terminal, directory: dir, now: () => now, ensureDaemon: async c => { started.push(c); return { ok: true, data: 0 }; }, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async text => { copied.push(text); return { ok: true, data: null }; }, pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {},
      stopAgents: async c => { stopped.push(c); return []; }, exit: code => { exits.push(code); }, conversation: null, newTab, tab, missingAccount: missing });
    const leavePicker = pickerOf(a);
    await a.start();
    await leavePicker(t);
    return { ...t, app: a, started, stopped, exits, copied };
  }

  async function openOrc(t: { press: (...keys: Key[]) => Promise<void>; type: (text: string) => Promise<void> }, a: App, id: string): Promise<void> {
    await t.press({ name: "k", ctrl: true });
    await t.type(id);
    const selected = (): string | null => { const palette = a["palette"]; return palette === null ? null : paletteSelected(palette)?.id ?? null; };
    for (let waited = 0; waited < 3000 && selected() !== id; waited += 20) await Bun.sleep(20);
    await t.press({ name: "enter" });
  }

  const said = (text: string): NewEntry => ({ type: "message", inbox: [], message: { role: "assistant", content: text } });
  const reported = (from: string, text: string): NewEntry => ({ type: "replies", messages: [{ from, text }] });

  function writeHistory(conversation: string, entries: NewEntry[]): void {
    const file = paths.transcript(conversation, "orchestrator");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entries.map((entry, i) => JSON.stringify({ ...entry, uuid: `e-${i}`, parent: i === 0 ? null : `e-${i - 1}`, ts: new Date(i).toISOString() })).join("\n") + "\n");
  }

  const shownItems = (screen: screens.Screen | null): screens.ScreenItem[] => screen?.kind === "chat" ? screen.items : [];
  const itemLines = (list: screens.ScreenItem[]): string[] => list.map(item => Bun.stripANSI(item.kind === "fold" ? item.title : item.rows.join(" ")).trim());

  describe("tui", () => {
    afterEach(() => { delete process.env.ORCA_SELF; });

    test("Enter sends input to the orchestrator, shown at once in the chat while nothing runs; Tab queues it for after the work; Esc takes the newest back", async () => {
      await setTrust(home.path(), false);
      const t = await app(home.path());
      await t.type("hello");
      await t.press({ name: "enter" });
      await t.type("later");
      await t.press({ name: "tab" });
      const id = t.app.conversationId();
      const queued = (await pending(id, "orchestrator")).map(i => `${i.message.delivery}:${i.message.text}`);
      expect(queued).toEqual(["steer:hello", "steer:later"]);
      expect(t.started.length).toBeGreaterThan(0);
      await t.app.poll();
      expect(t.text()).not.toContain("queued");
      const screen = t.screen();
      expect(screen?.kind === "chat" ? screen.items.filter(item => item.kind === "user").map(item => item.rows.join(" ")) : []).toEqual(["hello", "later"]);
      await t.press({ name: "escape" });
      expect((await pending(id, "orchestrator")).map(i => i.message.text)).toEqual(["hello"]);
      expect(t.text()).toContain("› later");
      t.app.stop();
    });

    test("Ctrl+V attaches clipboard images, Ctrl+X removes the last one, and sending clears them; take back keeps both sides' images", async () => {
      const gif = (width: number): string => { const b = Buffer.alloc(14); b.write("GIF89a", 0, "latin1"); b.writeUInt16LE(width, 6); b.writeUInt16LE(1, 8); return b.toString("base64"); };
      let bytes = "";
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-images-")));
      t.app["deps"].clipboard = async () => bytes.length === 0 ? { ok: false, error: "clipboard is empty." } : { ok: true, data: Buffer.from(bytes, "base64") };
      await t.press({ name: "x", ctrl: true });
      expect(await t.shows("no image attached")).toContain("no image attached");
      bytes = gif(1);
      await t.press({ name: "v", ctrl: true });
      expect(await t.shows("image attached (1)")).toContain("image attached (1)");
      expect(t.text()).toContain("1 image attached · ctrl+x remove");
      bytes = gif(2);
      await t.press({ name: "v", ctrl: true });
      expect(await t.shows("image attached (2)")).toContain("image attached (2)");
      expect(t.text()).toContain("2 images attached · ctrl+x remove");
      await t.press({ name: "x", ctrl: true });
      expect(await t.shows("image removed (1 left)")).toContain("image removed (1 left)");
      const kept = t.app["images"];
      expect(kept.length).toBe(1);
      await t.type("hi");
      await t.press({ name: "enter" });
      const id = t.app.conversationId();
      const queued = await pending(id, "orchestrator");
      expect(queued.map(item => item.message.text)).toEqual(["hi"]);
      expect(queued.map(item => item.message.images)).toEqual([kept]);
      expect(t.app["images"]).toEqual([]);
      expect(t.text()).not.toContain("attached");
      await t.press({ name: "escape" });
      expect(t.app["images"]).toEqual(kept);
      expect(t.text()).toContain("› hi");
      expect((await pending(id, "orchestrator")).map(item => item.message.text)).toEqual([]);
      t.app.stop();
    });

    test("when the daemon's plugin set changes (orca reload after a plugin update), the open TUI reloads that plugin's commands and tabs by itself", async () => {
      registerBuiltins([]);
      const dir = join(paths.plugins, "glow");
      const install = async (version: string): Promise<string> => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "index.ts"), `import { definePlugin, noHooks } from "orca/plugin";
export default definePlugin({ name: "glow", description: "glow", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [],
  retention: [], provides: [], uses: [], emits: [], on: [], ui: "./ui.ts", background: null });
`);
        writeFileSync(join(dir, "ui.ts"), `import { defineUi } from "orca/plugin";
export default defineUi({ tabs: [], counts: [], toolLines: {}, folds: {}, commands: [{ name: "glow", description: "glow", run: async (_args, host) => { host.note("glow ${version}"); } }] });
`);
        const hash = await pluginHash(dir);
        await saveConfig({ plugins: ["glow"], approved: [`glow@${hash}`] });
        return hash;
      };
      const folder = mkdtempSync(join(tmpdir(), "orca-tui-reload-"));
      const first = await install("v1");
      const t = await app(folder);
      const id = t.app.conversationId();
      const status = { pid: process.pid, run: "r1", build: "test", antigravity: true, antigravityRevision: 2, state: "idle" as const, since: new Date().toISOString(), turns: 0, error: null, contextTokens: null, phase: null };
      await writeStatus(id, { ...status, plugins: { glow: first } });
      await t.app.poll();
      await t.type("/glow");
      await t.press({ name: "enter" });
      expect(await t.shows("glow v1")).toContain("glow v1");
      const second = await install("v2");
      expect((await reloadHost(id)).ok).toBe(true);
      await writeStatus(id, { ...status, run: "r2", plugins: { glow: second } });
      await t.app.poll();
      expect(await t.shows("plugins reloaded")).toContain("plugins reloaded");
      await t.type("/glow");
      await t.press({ name: "enter" });
      expect(await t.shows("glow v2")).toContain("glow v2");
      t.app.stop();
      await saveConfig({ plugins: [], approved: [] });
    });

    test("outside Rex the tab title is )\\ with the chat's name and its folder and follows a rename", async () => {
      const titles: [string, string, string][] = [
        ["my-chat", "/work/orca", ")\\ my-chat orca"],
        ["orca", "/work/orca", ")\\ orca"],
        ["", "/work/orca", ")\\ orca"],
        ["my-chat", "/", ")\\ my-chat"],
      ];
      for (const [name, directory, title] of titles) expect(tabTitle(name, directory)).toBe(title);
      expect(directoryReport("/work/my orca", "mac.lan")).toBe("\x1b]7;file://mac.lan/work/my%20orca\x07");
      expect(directoryReport("relative", "mac.lan")).toBe("");
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-title-"));
      const t = await app(dir);
      const id = t.app["conversation"].id;
      expect(t.titles.at(-1)).toBe(`)\\ ${t.app["conversation"].name} ${basename(dir)}`);
      expect(t.directories.at(-1)).toBe(dir);
      expect((await renameConversation(id, "my-chat")).ok).toBe(true);
      await t.app.refresh();
      expect(t.titles.at(-1)).toBe(`)\\ my-chat ${basename(dir)}`);
      expect(t.directories.at(-1)).toBe(dir);
      t.app.stop();
    });

    test("in Rex the tab is named )\\ <chat> in place, without a relaunch: at start, on a rename and on a switch; a stop (SIGTSTP) leaves the tab's group first; a failure falls back to the plain title for good", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-rex-"));
      const held: string[] = [];
      let answer: Result<null> = { ok: true, data: null };
      const steps: string[] = [];
      const tab: AppDeps["tab"] = {
        hold: async name => { held.push(name); return answer; },
        pause: async () => { steps.push("pause"); },
        resume: async () => { steps.push("resume"); return answer; },
      };
      const t = await app(dir, 0, NO_TAB.newTab, tab);
      const id = t.app["conversation"].id;
      expect(held).toEqual([`)\\ ${t.app["conversation"].name}`]);
      expect(t.titles.at(-1)).toBe("");
      expect(t.directories.at(-1)).toBe(dir);
      await t.type("half typed");
      expect((await renameConversation(id, "my-chat")).ok).toBe(true);
      await t.app.refresh();
      expect(held.at(-1)).toBe(")\\ my-chat");
      expect(t.titles.at(-1)).toBe("");
      const side = await createConversation(dir, "side");
      await openOrc(t, t.app, side.id);
      expect(held.at(-1)).toBe(")\\ side");
      expect(t.exits).toEqual([]);
      await openOrc(t, t.app, id);
      expect(t.text()).toContain("half typed");
      t.terminal.stopSelf = async () => { steps.push("stopped"); };
      await t.app.suspend();
      expect(steps).toEqual(["pause", "stopped", "resume"]);
      answer = { ok: false, error: "no tty" };
      expect((await renameConversation(id, "again")).ok).toBe(true);
      await t.app.refresh();
      expect(await t.shows("tab name: no tty")).toContain("tab name: no tty");
      expect(held.at(-1)).toBe(")\\ again");
      expect(t.titles.at(-1)).toBe(`)\\ again ${basename(dir)}`);
      const count = held.length;
      await openOrc(t, t.app, side.id);
      expect(held.length).toBe(count);
      expect(t.titles.at(-1)).toBe(`)\\ side ${basename(dir)}`);
      t.app.stop();
    });

    test("a new folder opens without a trust question; a plugin tab, its count and its command work", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-folder-"));
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      await a.start();
      await t.dismiss();
      expect(t.text()).not.toContain("Trust ");
      await t.type("/pin buy milk");
      await t.press({ name: "enter" });
      await a.refresh();
      expect(t.text()).toContain("1 pin");
      await t.press({ name: "a", ctrl: true });
      expect(t.text()).toContain("[Agents]");
      await t.press({ name: "char", text: "4" });
      expect(t.text()).toContain("[Pins]");
      expect(t.text()).toContain("buy milk");
      a.stop();
    });

    test("a plugin.json plugin: /<plugin> <command> asks its own dialog, its status count and tab show the result, and its tool line comes from its label template", async () => {
      registerBuiltins([]);
      const dest = join(paths.plugins, "example-host");
      mkdirSync(paths.plugins, { recursive: true });
      cpSync(join(import.meta.dir, "../test/plugins/example-host"), dest, { recursive: true });
      await saveConfig({ plugins: ["example-host"], approved: [`example-host@${await pluginHash(dest)}`] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-manifest-")));
      await t.type("/example-host add");
      await t.press({ name: "enter" });
      expect(await t.shows("note")).toContain("note");
      await t.type("buy milk");
      await t.press({ name: "enter" });
      expect(await t.shows("noted n1")).toContain("noted n1");
      await t.app.refresh();
      expect(t.text()).toContain("1 note");
      await t.press({ name: "a", ctrl: true });
      await t.press({ name: "char", text: "4" });
      expect(await t.shows("[Notes]")).toContain("buy milk");
      expect(toolLabel("note", { action: "add", text: "buy milk" })).toBe("note(add: buy milk)");
      expect(toolLabel("note", { action: "list" })).toBe("note(list)");
      t.app.stop();
      await saveConfig({ plugins: [], approved: [] });
    });

    test("a plugin tab action shows a block in the chat: it wakes the daemon, which appends it, and the chat draws it boxed", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-block-"));
      const t = fakeTerminal();
      const started: string[] = [];
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async c => { started.push(c); return { ok: true, data: 0 }; }, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      await a.start();
      await t.dismiss();
      await t.type("/pin buy milk");
      await t.press({ name: "enter" });
      await t.press({ name: "a", ctrl: true });
      await t.press({ name: "char", text: "4" });
      expect(await t.shows("buy milk")).toContain("[Pins]");
      const before = started.length;
      await t.press({ name: "char", text: "c" });
      expect(await t.shows("p1 shown in the chat")).toContain("p1 shown in the chat");
      expect(started.length).toBeGreaterThan(before);
      await drainEvents(a.conversationId(), openTranscript(paths.transcript(a.conversationId(), "orchestrator")));
      await t.press({ name: "escape" });
      await a.poll();
      const screen = t.screen();
      const blocks = screen?.kind === "chat" ? screen.items.flatMap(i => i.kind === "block" ? [[i.title, ...i.rows.map(r => Bun.stripANSI(r))]] : []) : [];
      expect(blocks).toEqual([["from plugin example · shown by the user", "◆ p1  buy milk", "by user · 1 pin in this conversation"]]);
      a.stop();
      registerBuiltins([]);
    });

    test("/effort and /fast open v1's menus: the current choice marked and selected, Enter saves it for the chat and the header shows it", async () => {
      await saveConfig({ model: "claude-opus-5-5" });
      const t = await app(home.path());
      await t.type("/effort");
      await t.press({ name: "enter" });
      const menu = await t.shows("effort for claude-opus-5-5");
      expect(menu).toContain("↑↓ enter   esc cancels");
      expect(menu).toMatch(/❯ ● default/);
      await t.press({ name: "down" }, { name: "down" }, { name: "enter" });
      await t.shows("effort for claude-opus-5-5: medium");
      const account = (): string => { const s = t.screen(); return s !== null && s.kind === "chat" ? s.header?.account ?? "" : ""; };
      expect(account()).toContain("claude-opus-5-5 · medium");
      const id = t.app["conversation"].id;
      expect((await readConversation(id))?.effort).toBe("medium");
      await t.type("/effort");
      await t.press({ name: "enter" });
      expect(await t.shows("❯ ● medium")).toContain("❯ ● medium");
      await t.press({ name: "escape" });
      await t.type("/fast");
      await t.press({ name: "enter" });
      expect(await t.shows("❯ ● off")).toContain("fast mode for claude-opus-5-5");
      await t.press({ name: "down" }, { name: "enter" });
      await t.shows("fast for claude-opus-5-5: on");
      expect(account()).toContain("claude-opus-5-5 · medium · fast");
      expect((await readConversation(id))?.fast).toBe(true);
      await t.type("/effort turbo");
      await t.press({ name: "enter" });
      expect(await t.shows("unsupported")).toContain("effort turbo is unsupported for claude-opus-5-5");
      await saveConfig({ model: "claude-sonnet-5-5" });
    });

    test("/login offers the providers and waits for the browser sign-in, Esc cancels it; with no accounts /accounts says so", async () => {
      const t = await app(home.path());
      await t.type("/login");
      await t.press({ name: "enter" });
      const choices = await t.shows("sign in   (/login");
      expect(choices).toMatch(/❯ anthropic/);
      expect(choices).toContain("openai");
      expect(choices).toContain("gemini");
      await t.press({ name: "enter" });
      expect(await t.shows("Account name for anthropic")).toContain("Account name for anthropic");
      await t.press({ name: "paste", text: "work" }, { name: "enter" });
      const waiting = await t.shows("waiting for login");
      expect(waiting).toContain("http://localhost:53692/login/");
      expect(waiting).toContain("esc cancels");
      await t.press({ name: "escape" });
      expect(await t.shows("login cancelled")).not.toContain("waiting for login");
      await t.type("/login unknown");
      await t.press({ name: "enter" });
      expect(await t.shows("/login: usage: login")).toContain("/login: usage: login");
      await t.type("/accounts");
      await t.press({ name: "enter" });
      expect(await t.shows("no accounts")).toContain("/accounts: no accounts; login signs in");
    });

    test("over ssh /login shows the steps with the command and the link on their own lines, and pasting into the input still works", async () => {
      process.env.SSH_CONNECTION = "192.168.1.5 50000 192.168.1.9 22";
      const t = await app(home.path());
      try {
        await t.command("/login anthropic work");
        await t.shows("waiting for login");
        const screen = t.screen();
        const lines = screen?.kind === "chat" ? screen.notices.find(n => n.key === "signing")?.rows.map(row => Bun.stripANSI(row)) ?? [] : [];
        expect(lines).toHaveLength(16);
        expect(lines[4]).toMatch(/^     ssh -NL 53692:localhost:53692 \S+@192\.168\.1\.9$/);
        expect(lines[8]).toMatch(/^     http:\/\/localhost:53692\/login\/[\w-]+$/);
        expect(lines.at(-1)).toBe("waiting for login…   esc cancels");
        await t.press({ name: "paste", text: "pasted while waiting" });
        await t.act({ kind: "copy", text: "abc" });
        const after = await t.shows("copied 3 characters");
        expect(after).toContain("pasted while waiting");
        expect(after).toContain("waiting for login…");
        expect(t.copied).toEqual(["abc"]);
        await t.press({ name: "escape" });
        await t.shows("login cancelled");
      } finally { delete process.env.SSH_CONNECTION; t.app.stop(); }
    });

    test("copying from a note leaves the note on the screen", async () => {
      const t = await app(home.path());
      await t.command("/nonsense");
      expect(await t.shows("unknown command /nonsense")).toContain("unknown command /nonsense");
      await t.act({ kind: "copy", text: "nonsense" });
      expect(await t.shows("copied 8 characters")).toContain("unknown command /nonsense");
      t.app.stop();
    });

    test("without any account the TUI says to run /login, keeps the message, and gives it back after signing in", async () => {
      const previous = process.env.ORCA_HOME;
      process.env.ORCA_HOME = mkdtempSync(join(home.path(), "no-account-"));
      const t = await app(home.path(), 0, NO_TAB.newTab, null, id => missingAccount(id, null));
      try {
        const id = t.app.conversationId();
        await eventually(async () => { await t.app.refresh(); return t.text().includes("no account is signed in yet"); });
        expect(t.text()).toContain("no account is signed in yet. run /login first.");
        await t.command("fix the build");
        const refused = await t.shows("was not sent");
        expect(refused).toContain("your message was not sent. it comes back here once that's done.");
        expect(refused).not.toContain("› fix the build");
        expect(await pending(id, "orchestrator")).toEqual([]);

        await saveClaudeTokens("default", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 });
        await t.app.refresh();
        expect(t.text()).toContain("› fix the build");
        expect(t.text()).not.toContain("no account");
        await t.press({ name: "enter" });
        await eventually(async () => (await pending(id, "orchestrator")).length > 0);
        expect((await pending(id, "orchestrator")).map(item => item.message.text)).toEqual(["fix the build"]);

        await saveConfig({ model: "gpt-5.5" });
        await t.app.refresh();
        expect(t.text()).toContain("gpt-5.5 runs on openai, and no openai account is signed in. run /login openai, or pick another model with /model (signed in: anthropic:default).");
        await saveConfig({ model: "claude-opus-5-5", account: "work" });
        await t.app.refresh();
        expect(t.text()).toContain("anthropic:work is not signed in. run /login anthropic work, or switch with /accounts (signed in: anthropic:default).");
      } finally { t.app.stop(); if (previous !== undefined) process.env.ORCA_HOME = previous; }
    });

    const accountGate = (blocked: { on: boolean }): AppDeps["missingAccount"] => async () => blocked.on ? { kind: "none" } : null;

    test("every message sent without an account comes back, joined with the draft typed meanwhile and with all images", async () => {
      const blocked = { on: true };
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-held-")), 0, NO_TAB.newTab, null, accountGate(blocked));
      const id = t.app.conversationId();
      t.app["images"] = ["/tmp/one.png"];
      await t.command("first");
      await t.shows("was not sent");
      t.app["images"] = ["/tmp/two.png"];
      await t.command("second");
      await t.press({ name: "paste", text: "still typing" });
      t.app["images"] = ["/tmp/three.png"];
      blocked.on = false;
      await t.app.refresh();
      expect(t.app["input"].value).toBe("first\n\nsecond\n\nstill typing");
      expect(t.text()).toContain("3 images attached");
      expect(await pending(id, "orchestrator")).toEqual([]);
      await t.press({ name: "enter" });
      await Bun.sleep(100);
      expect((await pending(id, "orchestrator")).map(item => [item.message.text, item.message.images]))
        .toEqual([["first\n\nsecond\n\nstill typing", ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"]]]);
      t.app.stop();
    });

    test("an account check that answers after a newer one changes nothing: the message goes out and no notice comes back", async () => {
      const older = Promise.withResolvers<{ kind: "none" }>();
      const checks = { slow: false };
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-older-")), 0, NO_TAB.newTab, null, async () => checks.slow ? older.promise : null);
      checks.slow = true;
      await t.command("send me");
      checks.slow = false;
      await t.app.refresh();
      older.resolve({ kind: "none" });
      await eventually(async () => (await pending(t.app.conversationId(), "orchestrator")).length > 0, 1000);
      expect((await pending(t.app.conversationId(), "orchestrator")).map(item => item.message.text)).toEqual(["send me"]);
      expect(t.text()).not.toContain("no account is signed in");
      expect(t.header()).toContain("anthropic:default");
      t.app.stop();
    });

    test("a held message stays with its chat", async () => {
      const blocked = { on: true };
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-held-chat-"));
      const other = await createConversation(dir, "other");
      await Bun.sleep(5);
      await createConversation(dir, "first");
      const t = await app(dir, 0, NO_TAB.newTab, null, accountGate(blocked));
      const first = t.app.conversationId();
      await t.command("for the first chat");
      await t.shows("was not sent");
      await openOrc(t, t.app, other.id);
      blocked.on = false;
      await t.app.refresh();
      expect(t.app["input"].value).toBe("");
      await openOrc(t, t.app, first);
      await t.app.refresh();
      expect(t.app["input"].value).toBe("for the first chat");
      t.app.stop();
    });

    test("a message that fails to send after a chat switch waits for its own chat, images included", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-switched-"));
      const other = await createConversation(dir, "other");
      await Bun.sleep(5);
      await createConversation(dir, "first");
      const gate = Promise.withResolvers<null>();
      const checks = { held: false };
      const t = await app(dir, 0, NO_TAB.newTab, null, async () => checks.held ? gate.promise : null);
      const first = t.app.conversationId();
      t.app["images"] = ["/tmp/first.png"];
      checks.held = true;
      await t.command("for the first chat");
      checks.held = false;
      await openOrc(t, t.app, other.id);
      gate.reject(new Error("could not send"));
      expect(await t.shows("could not send")).not.toContain("image attached");
      expect(t.app["images"]).toEqual([]);
      await openOrc(t, t.app, first);
      await t.app.refresh();
      expect(t.app["input"].value).toBe("for the first chat");
      expect(t.app["images"]).toEqual(["/tmp/first.png"]);
      t.app.stop();
    });

    test("a model from a plugin: no wrong claim about accounts, and a plugin host that hangs, fails or throws never stops a message", async () => {
      const previous = process.env.ORCA_HOME;
      process.env.ORCA_HOME = mkdtempSync(join(home.path(), "plugin-only-"));
      const hosts: [string, (() => Promise<string>)][] = [
        ["starting", () => new Promise<string>(() => {})],
        ["failed", async () => "none"],
        ["throwing", async () => { throw new Error("host is gone"); }],
      ];
      try {
        await writeStored("openrouter", "default", { apiKey: "sk-or-test" }, null);
        await saveConfig({ model: "vendor/model" });
        for (const [name, routeOf] of hosts) {
          const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-plugin-only-")), 0, NO_TAB.newTab, null, id => missingAccount(id, null, routeOf));
          expect(t.text()).not.toContain("signed in");
          await t.command(`hello ${name}`);
          for (let waited = 0; waited < 3000 && (await pending(t.app.conversationId(), "orchestrator")).length === 0; waited += 50) await Bun.sleep(50);
          expect((await pending(t.app.conversationId(), "orchestrator")).map(item => item.message.text)).toEqual([`hello ${name}`]);
          t.app.stop();
        }
        const chat = await createConversation(home.path(), "native");
        const missing = await missingAccount(chat.id, "claude-opus-5-5");
        expect(missing).toEqual({ kind: "provider", model: "claude-opus-5-5", provider: "anthropic", others: ["openrouter:default"] });
        expect(await missingAccount(chat.id, "vendor/model", async () => "openrouter")).toBeNull();
        expect(await missingAccount(chat.id, "vendor/model")).toBeNull();
      } finally { if (previous !== undefined) process.env.ORCA_HOME = previous; }
    });

    test("an API key is typed into a hidden field that the screen and the key log never show", async () => {
      const log = join(mkdtempSync(join(home.path(), "keylog-")), "keys.log");
      const before = process.env.ORCA_KEYLOG;
      process.env.ORCA_KEYLOG = log;
      const sent: string[] = [];
      const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
          sent.push(`${request.url} ${request.headers.get("authorization") ?? ""}`);
          return Response.json({}, { status: 401 });
        }, { preconnect: fetch.preconnect },
      ));
      try {
        const t = await app(home.path());
        await t.command("/login openai work --key");
        expect(await t.shows("API key for openai:work")).toContain("API key for openai:work");
        expect(keyLogRedacted()).toBe(true);
        await t.type("sk-typed");
        await t.press({ name: "paste", text: "-pasted" });
        const hidden = await t.shows("•".repeat(15));
        expect(hidden).toContain("•".repeat(15));
        expect(hidden).not.toContain("sk-typed");
        expect(hidden).not.toContain("pasted");
        await t.press({ name: "enter" });
        expect(await t.shows("rejected")).toContain("/login: OpenAI rejected this API key; nothing was saved.");
        expect(keyLogRedacted()).toBe(false);
        expect(sent).toEqual(["https://api.openai.com/v1/models Bearer sk-typed-pasted"]);
        const logged = readFileSync(log, "utf8");
        expect(logged).toContain("modal=input");
        expect(logged).not.toContain("sk-typed");
        expect(logged).not.toContain("pasted");
        t.app.stop();
      } finally {
        mock.mockRestore();
        if (before === undefined) delete process.env.ORCA_KEYLOG; else process.env.ORCA_KEYLOG = before;
      }
    });

    test("logging in to a plugin provider switches the chat to one of its models and the header to <provider>:<name>", async () => {
      await installExampleHost();
      const directory = mkdtempSync(join(home.path(), "echo-ui-"));
      const server = fakeExternal([{ id: "qwen3-coder", extra: { meta: { n_ctx: 200000 } } }], { key: "sk-ui", props: null, replies: [] });
      try {
        const t = await app(directory);
        expect(t.header()).toContain("anthropic:default · claude-sonnet-5-5");
        await t.command(`/login echo work --url ${server.url}/v1 --key`);
        expect(await t.shows("API key for echo:work")).toContain("API key for echo:work");
        await t.press({ name: "paste", text: "sk-ui" }, { name: "enter" });
        expect((await t.shows("the model changed")).replace(/\s+/g, " ")).toContain("using echo:work; the model changed from claude-sonnet-5-5 to echo:qwen3-coder");
        expect(t.header()).toContain("echo:work · echo:qwen3-coder");
        t.app.stop();
      } finally {
        await server.stop();
        rmSync(join(paths.runtime, "auth", "api-keys", "echo"), { recursive: true, force: true });
        await saveConfig({ providerAccounts: { echo: "" } });
      }
    });

    test("/login <provider> without a name saves <provider>:default; in the /login picker a blank account name means default too, and the address is asked", async () => {
      await installExampleHost();
      const directory = mkdtempSync(join(home.path(), "login-default-"));
      const server = fakeExternal([{ id: "qwen3-coder", extra: {} }], { key: null, props: null, replies: [] });
      try {
        const t = await app(directory);
        await t.command(`/login echo --url ${server.url}/v1 --key`);
        expect(await t.shows("API key for echo:default")).toContain("API key for echo:default");
        await t.press({ name: "paste", text: "sk-one" }, { name: "enter" });
        expect(await t.shows("the model changed")).toContain("using echo:default");
        expect(t.header()).toContain("echo:default · echo:qwen3-coder");
        expect(readFileSync(join(paths.runtime, "auth", "api-keys", "echo", "default.json"), "utf8")).toContain("sk-one");

        await t.command("/login");
        expect(await t.shows("sign in   (/login <provider> [name])")).toContain("❯ anthropic");
        await t.type("echo api");
        await t.press({ name: "enter" });
        expect(await t.shows("Account name for echo (API key) [default]:")).toContain("Account name for echo (API key) [default]:");
        await t.press({ name: "enter" });
        expect(await t.shows("echo server address for echo:default")).toContain("echo server address for echo:default (for example http://localhost:8080/v1):");
        await t.press({ name: "paste", text: `${server.url}/v1` }, { name: "enter" });
        expect(await t.shows("API key for echo:default")).toContain("API key for echo:default");
        await t.press({ name: "paste", text: "sk-two" }, { name: "enter" });
        expect(await t.shows("using echo:default")).toContain("using echo:default");
        expect(readFileSync(join(paths.runtime, "auth", "api-keys", "echo", "default.json"), "utf8")).toContain("sk-two");
        t.app.stop();
      } finally {
        await server.stop();
        rmSync(join(paths.runtime, "auth", "api-keys", "echo"), { recursive: true, force: true });
        await saveConfig({ providerAccounts: { echo: "" } });
      }
    });

    test("a chat picker turns the composer into a / search bar: typing filters the options live, arrows move through the matches, Enter picks the original option and the › prompt returns", async () => {
      await installExampleHost();
      const directory = mkdtempSync(join(home.path(), "picker-search-"));
      const models = ["anthropic/claude-sonnet-4.5", "anthropic/claude-opus-4.5", "openai/gpt-5", "openai/gpt-5-mini", "google/gemini-2.5-pro", "meta/llama-4", "jkl/kimi-k2", "qwen/qwen3-coder", "x/grok-4", "mistral/devstral"];
      const server = fakeExternal(models.map(id => ({ id, extra: { meta: { n_ctx: 200000 } } })), { key: null, props: null, replies: [] });
      const composer = (t: Awaited<ReturnType<typeof app>>): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.filter(line => line.includes("│")).join("\n")) : ""; };
      const options = (t: Awaited<ReturnType<typeof app>>): string[] => { const screen = t.screen(); return screen?.kind === "chat" ? screen.footer.map(line => Bun.stripANSI(line)).filter(line => /^(❯| ) /.test(line)).map(line => line.trimEnd()) : []; };
      try {
        const t = await app(directory);
        await t.command(`/login echo work --url ${server.url}/v1`);
        expect(await t.shows("the model changed")).toContain("echo:work");
        expect(composer(t)).toContain("› ");

        await t.command("/model");
        expect(await t.shows("echo:openai/gpt-5-mini")).toContain("↑↓ enter   esc cancels");
        expect(composer(t)).toContain("/ type to filter");
        expect(composer(t)).not.toContain("› ");
        await t.type("CLAUDE 4.5");
        expect(options(t)).toEqual(["❯ ● echo:anthropic/claude-sonnet-4.5  echo", "    echo:anthropic/claude-opus-4.5  echo"]);
        expect(composer(t)).toContain("/ CLAUDE 4.5");
        expect(t.text()).toContain("2 of 10 matches");
        await t.press({ name: "down" }, { name: "down" });
        expect(options(t)).toEqual(["  ● echo:anthropic/claude-sonnet-4.5  echo", "❯   echo:anthropic/claude-opus-4.5  echo"]);
        await t.press({ name: "u", ctrl: true });
        expect(options(t).length).toBeGreaterThan(2);
        expect(options(t)).toContain("❯   echo:anthropic/claude-opus-4.5  echo");
        await t.type("jk");
        expect(options(t)).toEqual(["❯   echo:jkl/kimi-k2  echo"]);
        await t.type("zz");
        expect(options(t)).toEqual(["  no matches"]);
        await t.press({ name: "enter" });
        expect(composer(t)).toContain("/ jkzz");
        await t.press({ name: "backspace" }, { name: "backspace" }, { name: "enter" });
        expect(await t.shows("model echo:jkl/kimi-k2")).toContain("model echo:jkl/kimi-k2");
        expect(composer(t)).toContain("› ");
        expect(composer(t)).not.toContain("/ jk");
        expect(t.header()).toContain("echo:work · echo:jkl/kimi-k2");
        t.app.stop();
      } finally {
        await server.stop();
        rmSync(join(paths.runtime, "auth", "api-keys", "echo"), { recursive: true, force: true });
        await saveConfig({ providerAccounts: { echo: "" } });
      }
    });

    test("searching a chat picker leaves the draft alone: Esc cancels it and the › prompt comes back with the draft", async () => {
      const t = await app(mkdtempSync(join(home.path(), "picker-draft-")));
      const composer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.filter(line => line.includes("│")).join("\n")) : ""; };
      await t.type("my draft");
      const cancelled = t.app["ask"]({ kind: "pick", title: "version", options: ["gpt-4.1", "gpt-5", "claude-4.5"], opts: undefined });
      await t.type("4.");
      expect(composer()).toContain("/ 4.");
      expect(composer()).not.toContain("my draft");
      expect(t.text()).toContain("❯ gpt-4.1");
      expect(t.text()).not.toContain("gpt-5");
      await t.press({ name: "escape" });
      expect(await cancelled).toBeNull();
      expect(composer()).toContain("› my draft");
      const picked = t.app["ask"]({ kind: "pick", title: "version", options: ["gpt-4.1", "gpt-5", "claude-4.5"], opts: { current: 1, digits: true } });
      await t.type("5");
      expect(t.text()).toContain("❯ ● gpt-5");
      await t.press({ name: "down" }, { name: "enter" });
      expect(await picked).toBe(2);
      expect(composer()).toContain("› my draft");
      t.app.stop();
    });

    test("Google sign-in updates the header after confirmation and restores the model across restarts", async () => {
      const directory = mkdtempSync(join(home.path(), "google-ui-"));
      const google = googleFixture(directory);
      let t = await app(directory);
      try {
        for (const invalid of ["/login gemini", "/login google work"]) {
          await t.command(invalid);
          expect(await t.shows("/login: usage: login")).toContain("<name>");
        }
        await t.command("/login gemini work");
        expect(await t.shows("Waiting for Google sign-in")).toContain("esc cancels");
        expect(t.header()).not.toContain("gemini:work");
        await t.press({ name: "escape" });
        expect(await t.shows("cancelled")).toContain("cancelled");

        await t.command("/login gemini work");
        writeFileSync(google.approval, "");
        expect(await t.shows("signed in to Google")).toContain("gemini:work");
        expect(t.header()).toContain("gemini:work · Gemini default");
        await t.command("/model");
        expect(await t.shows("Gemini High")).toContain("❯ ● Gemini default");
        await t.press({ name: "down" }, { name: "enter" });
        expect(await t.shows("model test-high")).toContain("model test-high");

        t.app.stop();
        t = await app(directory);
        expect(t.header()).toContain("gemini:work · test-high");
        await t.command("/accounts gemini:work");
        expect(await t.shows("using gemini:work")).toContain("using gemini:work");
        t.terminal.handOver = async (argv, cwd) => {
          expect(argv.slice(1)).toEqual(["--model", "test-high"]);
          expect(realpathSync(cwd)).toBe(realpathSync(directory));
          return 0;
        };
        await t.command("/gemini");
        expect(await t.shows("back from Gemini")).toContain("back from Gemini");
        await t.command("/accounts");
        expect(await t.shows("gemini:work")).toMatch(/❯ ● gemini:work/);
        writeFileSync(google.catalog, "new-model\tNew Model");
        await t.press({ name: "enter" });
        expect(await t.shows("Switched to Gemini default")).toContain("test-high");
        expect(t.header()).toContain("gemini:work · Gemini default");

        await t.command("/logout gemini work");
        expect(await t.shows("signed out")).toContain("gemini:work");
        expect(t.header()).toContain("(signed out)");
      } finally {
        t.app.stop();
        google.restore();
      }
    });

    test("every runnable slash command and its orca CLI command call the same table entry with the same arguments", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.run !== null) c.run = async (args, ctx) => { calls.push(`${c.name} ${args.join(",")} ${(await ctx.conversation()).ok ? "chat" : "none"}`); return { ok: true, data: `ran ${c.name}` }; };
      const write = process.stdout.write.bind(process.stdout);
      try {
        for (const c of COMMANDS.filter(x => x.run !== null && x.name !== "kill")) {
          process.stdout.write = (): boolean => true;
          const args = c.args.length > 0 ? ["arg"] : [];
          try { expect(await main([c.name, ...args, "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
          await t.type(["/" + c.name, ...args].join(" "));
          await t.press({ name: "enter" });
          await t.shows(`ran ${c.name}`);
        }
        process.stdout.write = (): boolean => true;
        try { expect(await main(["kill", "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
        await t.type("/kill");
        await t.press({ name: "enter" });
        await Bun.sleep(100);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
      const runnable = COMMANDS.filter(c => c.run !== null && c.name !== "kill").map(c => `${c.name} ${c.args.length > 0 ? "arg" : ""} chat`);
      expect(calls).toEqual([...runnable.flatMap(call => [call, call]), "kill  chat", "kill  chat"]);
      expect(t.app["quitting"]).toBe(true);
    });

    test("Ctrl+C runs the shared stop and keeps the app; a second Ctrl+C within the window runs kill and quits; after it, the next counts as a first", async () => {
      const t = await app(home.path());
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.name === "stop" || c.name === "kill") c.run = async () => { calls.push(c.name); return { ok: true, data: c.name === "stop" ? "nothing is running" : "stopped" }; };
      try {
        await t.press({ name: "c", ctrl: true });
        expect(await t.shows("Ctrl+C again")).toContain("nothing is running · Ctrl+C");
        expect(t.app["quitting"]).toBe(false);
        t.app["lastCtrlC"] = Number.NEGATIVE_INFINITY;
        await t.press({ name: "c", ctrl: true });
        expect(t.app["quitting"]).toBe(false);
        await t.press({ name: "c", ctrl: true });
        await Bun.sleep(100);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
      expect(calls).toEqual(["stop", "stop", "kill"]);
      expect(t.app["quitting"]).toBe(true);
      expect(t.exits).toEqual([0]);
    });

    test("a command that takes no arguments runs only alone in the composer; with more it keeps the draft and says so, in the TUI and the CLI", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.run !== null) c.run = async args => { calls.push(`${c.name} ${args.join(",")}`); return { ok: true, data: `ran ${c.name}` }; };
      const cases: { typed: string; ran: string | null }[] = [
        { typed: "/kill sdfsdfsdff", ran: null },
        { typed: "/stop now", ran: null },
        { typed: "/clear-chat please", ran: null },
        { typed: "/close later", ran: null },
        { typed: "/help me", ran: null },
        { typed: "/stop", ran: "stop " },
        { typed: "/rename new name", ran: "rename new,name" },
      ];
      try {
        for (const { typed, ran } of cases) {
          calls.length = 0;
          await t.type(typed);
          await t.press({ name: "enter" });
          await Bun.sleep(50);
          expect(calls).toEqual(ran === null ? [] : [ran]);
          expect(t.app["composer"].text).toBe(ran === null ? typed : "");
          if (ran === null) expect(t.text()).toContain(`${typed.split(" ")[0] ?? ""} takes no arguments`);
          t.app["input"].setValue("");
        }
        expect(t.app["quitting"]).toBe(false);
        const err = process.stderr.write.bind(process.stderr);
        process.stderr.write = (): boolean => true;
        try { expect(await main(["kill", "extra", "--conversation", id])).toBe(2); } finally { process.stderr.write = err; }
        expect(calls).toEqual([]);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
    });

    test("orca clear-chat clears the view of a running TUI; a TUI opened later shows the chat again", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      await t.app["transcript"].append({ type: "message", inbox: [], message: { role: "assistant", content: "before the clear" } });
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      expect(await t.shows("before the clear")).toContain("before the clear");
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try { expect(await main(["clear-chat", "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      await t.app.poll();
      expect(t.text()).not.toContain("before the clear");
      t.app.stop();
      await Bun.sleep(5);
      const later = await app(home.path());
      expect(await later.shows("before the clear")).toContain("before the clear");
      later.app.stop();
    });

    test("a model, effort or fast change made through the CLI shows in a running TUI's header on its next poll", async () => {
      await saveConfig({ model: "claude-opus-5-5" });
      const t = await app(home.path());
      const id = t.app.conversationId();
      const header = (): string => { const s = t.screen(); return s !== null && s.kind === "chat" ? s.header?.account ?? "" : ""; };
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try {
        expect(await main(["effort", "high", "--conversation", id])).toBe(0);
        expect(await main(["fast", "on", "--conversation", id])).toBe(0);
      } finally { process.stdout.write = write; }
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      expect(header()).toContain("claude-opus-5-5 · high · fast");
      expect(t.app["conversation"].effort).toBe("high");
      await saveConfig({ model: "claude-sonnet-5-5" });
      t.app.stop();
    });

    test("/mux is a core command: it offers plain and the enabled runner plugins and saves runner", async () => {
      registerBuiltins([runnerPlugin("tmux")]);
      await saveConfig({ plugins: ["tmux"], runner: "plain" });
      const t = await app(home.path());
      await t.type("/mux rex");
      await t.press({ name: "enter" });
      expect(await t.shows("unknown runner rex")).toContain("unknown runner rex; choose plain, tmux");
      await t.type("/mux tmux");
      await t.press({ name: "enter" });
      expect((await loadConfig()).runner).toBe("tmux");
      expect(await t.shows("new agents start in tmux")).toContain("new agents start in tmux");
      await t.type("/mux");
      await t.press({ name: "enter" });
      const menu = await t.shows("runner for new agents");
      expect(menu).toMatch(/❯ ● tmux/);
      expect(menu).toContain("  plain");
      await t.press({ name: "escape" });
      await saveConfig({ plugins: [], runner: "plain" });
      t.app.stop();
    });

    test("a plugin hook's question is shown and answered from the TUI", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const answer = askUser(id, "worker-x", "deploy to staging?", new AbortController().signal, 5000);
      await Bun.sleep(50);
      await t.app.poll();
      expect(t.text()).toContain("worker-x asks: deploy to staging?");
      await t.press({ name: "char", text: "y" });
      expect(await answer).toBe(true);
      expect(await pendingConfirms(id)).toEqual([]);
      t.app.stop();
    });

    test("Up/Down recall earlier input (messages and commands) only from an empty composer; over typed text they only move the cursor", async () => {
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-history-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      const composer = (): string => t.text().split("\n").filter(line => line.includes("› ")).join("\n");
      await t.type("one");
      await t.press({ name: "enter" });
      await t.type("/nope");
      await t.press({ name: "enter" });
      await t.press({ name: "up" });
      expect(composer()).toContain("› /nope");
      await t.press({ name: "up" });
      expect(composer()).toContain("› one");
      await t.press({ name: "down" });
      expect(composer()).toContain("› /nope");
      await t.press({ name: "down" });
      expect(composer()).not.toContain("/nope");
      expect(composer()).not.toContain("one");
      await t.type("draft");
      await t.press({ name: "up" });
      expect(composer()).toContain("› draft");
      await t.press({ name: "char", text: "!" });
      expect(composer()).toContain("› !draft");
      await t.press({ name: "end" }, { name: "enter", shift: true }, { name: "char", text: "x" }, { name: "up" }, { name: "char", text: "?" });
      expect(composer()).toContain("› !?draft");
      await t.press({ name: "down" }, { name: "down" });
      expect(composer()).not.toContain("/nope");
      t.app.stop();
    });

    test("Shift+Enter (or Alt+Enter) adds a new line in the composer instead of sending", async () => {
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-newline-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      const id = t.app.conversationId();
      await t.type("first");
      await t.press({ name: "enter", shift: true });
      await t.type("second");
      await t.press({ name: "enter", alt: true });
      await t.type("third");
      expect(await pending(id, "orchestrator")).toEqual([]);
      await t.press({ name: "enter" });
      expect((await pending(id, "orchestrator")).map(i => i.message.text)).toEqual(["first\nsecond\nthird"]);
      t.app.stop();
    });

    test("a tab action's pick shows every option on the work page with the selection highlighted; j moves it, Enter sends it, a digit picks at once, Esc cancels", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-pick-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.type("/pin first");
      await t.press({ name: "enter" });
      await t.press({ name: "a", ctrl: true }, { name: "char", text: "4" });
      expect(await t.shows("[Pins]")).toContain("first");
      await t.press({ name: "char", text: "b" });
      const shown = await t.shows("who pinned p1?");
      expect(shown).toContain("❯ 1 ● user");
      expect(shown).toContain("  2   agent");
      expect(shown).toContain("1-2 picks   esc cancels");
      const screen = t.screen();
      expect(screen?.kind === "page" ? screen.rows.filter(r => r.includes(selectionMarks().on)).map(r => Bun.stripANSI(r)) : []).toEqual(["❯ 1 ● user"]);
      await t.press({ name: "char", text: "j" });
      expect(await t.shows("❯ 2   agent")).toContain("  1 ● user");
      await t.press({ name: "enter" });
      expect(await t.shows("p1 pinned by agent")).not.toContain("who pinned p1?");
      await t.press({ name: "char", text: "b" });
      expect(await t.shows("❯ 2 ● agent")).toContain("who pinned p1?");
      await t.press({ name: "escape" });
      expect(t.text()).not.toContain("who pinned p1?");
      await t.press({ name: "char", text: "b" });
      await t.shows("who pinned p1?");
      await t.press({ name: "char", text: "1" });
      expect(await t.shows("p1 pinned by user")).toContain("user");
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    test("a plugin tab archives with a (rows move under a closed Archived heading), Enter opens it, u restores, A archives all after y", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-archive-")));
      for (const text of ["/pin first", "/pin second"]) { await t.type(text); await t.press({ name: "enter" }); }
      await t.press({ name: "a", ctrl: true }, { name: "char", text: "4" });
      expect(await t.shows("[Pins]")).toContain("second");
      await t.press({ name: "char", text: "a" });
      expect(await t.shows("Archived (1)")).toContain("▸ Archived (1)");
      expect(t.text()).toContain("archived first");
      expect(t.text().split("\n").filter(line => line.includes("first") && !line.includes("archived first") && !line.startsWith("──"))).toEqual([]);
      await t.press({ name: "down" }, { name: "enter" });
      expect(await t.shows("▾ Archived (1)")).toContain("▾ Archived (1)");
      await t.press({ name: "down" }, { name: "char", text: "u" });
      expect(await t.shows("restored first")).not.toContain("Archived (");
      await t.press({ name: "char", text: "A" });
      expect(t.text()).toContain("archive all 2 on this tab?");
      await t.press({ name: "char", text: "y" });
      expect(await t.shows("Archived (2)")).toContain("▾ Archived (2)");
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    test("the Agents page lists running agents under Active, then the rest by last use under date headings; keys and the wheel pass over the headings, the wheel moves the list or the details and never the chat, and the selection follows its agent", async () => {
      const now = Date.parse("2026-12-09T12:30:00.000Z"), ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
      const t = fakeTerminal();
      const scrolled: string[] = [];
      const sleeper = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-agents-")), now: () => now, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      await a.start();
      await t.dismiss();
      const id = a.conversationId();
      const add = async (agent: string, patch: Partial<RunRecord>): Promise<RunRecord> => {
        const record: RunRecord = { ...newRun({ conversation: id, agent, role: "worker", bundle: "worker", branch: agent, runner: "plain" }), state: "exited", ...patch };
        await writeRun(record);
        return record;
      };
      await add("worker-old", { startedAt: ago(3 * 24 * 60 + 60), endedAt: ago(3 * 24 * 60) });
      const early = await add("worker-early", { startedAt: ago(120), endedAt: ago(60) });
      await add("worker-live", { state: "running", pid: sleeper.pid, startedAt: ago(2 * 24 * 60) });
      await add("worker-late", { state: "failed", startedAt: ago(180), endedAt: ago(10) });
      await add("worker-yesterday", { state: "reported", startedAt: ago(25 * 60), endedAt: ago(24 * 60) });
      mkdirSync(dirname(early.log), { recursive: true });
      writeFileSync(early.log, Array.from({ length: 40 }, (_, i) => `log line ${i}`).join("\n"));
      const listed = (count: number): string[] => t.text().split("\n").slice(3, 3 + count).map(line => line.slice(0, 30).trim());
      const table = { x: 10, y: 5 }, details = { x: 10, y: 20 };

      try {
        t.terminal.scroll = by => { scrolled.push(by); };
        await t.press({ name: "a", ctrl: true });
        await t.shows("› worker-live");
        expect(listed(7)).toEqual(["Active", "› worker-live", "Today", "worker-late", "worker-early", "Yesterday", "worker-yesterday"]);
        expect(listed(9).slice(7).join(" · ")).toMatch(/^\w{3} \d Dec · worker-old$/);
        expect(t.text()).toContain("1 of 5");
        await t.press({ name: "up" });
        expect(listed(2)).toEqual(["Active", "› worker-live"]);
        await t.press({ name: "char", text: "j" });
        await t.shows("› worker-late");
        expect(listed(4)).toEqual(["Active", "worker-live", "Today", "› worker-late"]);
        await t.press({ name: "enter" });
        expect(await t.shows("worker-late is not running")).toContain("› worker-late");

        await t.press({ name: "wheeldown", ...table });
        await t.shows("› worker-early");
        await t.press({ name: "wheeldown", ...table });
        await t.shows("› worker-yesterday");
        expect(listed(7).slice(4)).toEqual(["worker-early", "Yesterday", "› worker-yesterday"]);
        await t.press({ name: "wheelup", ...table });
        await t.shows("› worker-early");
        expect(await t.shows("log line 18")).not.toContain("log line 19");
        expect(t.text()).toContain("3 of 5");
        await t.press({ name: "wheeldown", ...details });
        expect(await t.shows("log line 19")).toContain("› worker-early");
        await t.press({ name: "wheelup", ...details }, { name: "wheelup", ...details });
        expect(t.text()).not.toContain("log line 19");
        await t.press({ name: "wheeldown", ...details }, { name: "wheeldown", ...table });
        await t.shows("› worker-yesterday");
        await t.press({ name: "wheelup", ...table });
        await t.shows("› worker-early");
        expect(await t.shows("log line 18")).not.toContain("log line 19");
        expect(scrolled).toEqual([]);

        await updateRun(id, "worker-old", { endedAt: ago(1) });
        await t.press({ name: "char", text: "r" });
        await t.shows("4 of 5");
        expect(listed(8)).toEqual(["Active", "worker-live", "Today", "worker-old", "worker-late", "› worker-early", "Yesterday", "worker-yesterday"]);
      } finally {
        sleeper.kill();
        a.stop();
      }
    });

    test("an agent still marked running whose process is gone is listed on the Agents page by when its log was last written", async () => {
      const now = Date.parse("2026-12-09T12:30:00.000Z"), ago = (minutes: number): Date => new Date(now - minutes * 60_000);
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-agents-log-")), now);
      const id = t.app.conversationId();
      const died: RunRecord = { ...newRun({ conversation: id, agent: "worker-died", role: "worker", bundle: "worker", branch: "died", runner: "plain" }), state: "running", startedAt: ago(3 * 24 * 60).toISOString() };
      const ended: RunRecord = { ...newRun({ conversation: id, agent: "worker-ended", role: "worker", bundle: "worker", branch: "ended", runner: "plain" }), state: "exited", startedAt: ago(120).toISOString(), endedAt: ago(60).toISOString() };
      await writeRun(died);
      await writeRun(ended);
      mkdirSync(dirname(died.log), { recursive: true });
      writeFileSync(died.log, "last words\n");
      utimesSync(died.log, ago(30), ago(30));
      await t.press({ name: "a", ctrl: true });
      await t.shows("› worker-died");
      expect(t.text().split("\n").slice(3, 6).map(line => line.slice(0, 30).trim())).toEqual(["Today", "› worker-died", "worker-ended"]);
      expect(t.text()).toMatch(/worker-died\s+exited/);
      t.app.stop();
    });

    test("a finished selection is copied to the clipboard and a clicked link opens in the browser; only web and mail links open", async () => {
      const copied: string[] = [], opened: string[] = [];
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-copy-")), now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async text => { copied.push(text); return { ok: true, data: null }; },
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async url => { opened.push(url); return { ok: true, data: null }; }, open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      await a.start();
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.act({ kind: "copy", text: "hello there" });
      expect(copied).toEqual(["hello there"]);
      expect(await t.shows("copied 11 characters")).toContain("copied 11 characters");
      await t.act({ kind: "link", url: "https://github.com/wabarurse/orca/pull/1" });
      expect(opened).toEqual(["https://github.com/wabarurse/orca/pull/1"]);
      await t.act({ kind: "link", url: "file:///etc/passwd" });
      expect(opened.length).toBe(1);
      expect(await t.shows("not opened")).toContain("not opened: file:///etc/passwd");
      a.stop();
    });

    test("Ctrl+O and /copy copy the chat's last code block exactly, through the clipboard and OSC 52, and say so", async () => {
      const copied: string[] = [], osc: string[] = [];
      const t = fakeTerminal();
      t.terminal.copyOsc52 = text => { osc.push(text); return true; };
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-code-")), now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async text => { copied.push(text); return { ok: true, data: null }; },
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      const leavePicker = pickerOf(a);
      await a.start();
      await leavePicker(t);
      await t.press({ name: "o", ctrl: true });
      expect(await t.shows("no code block")).toContain("no code block in this chat to copy");
      const long = "rm -rf /Applications/Tourbillon.app && cp -R ~/Documents/github/tourbillon/build/Tourbillon.app /Applications/ && open /Applications/Tourbillon.app";
      await a["transcript"].append({ type: "message", inbox: [], message: { role: "assistant", content: "first:\n\n```sh\necho old\n```" } });
      await a["transcript"].append({ type: "message", inbox: [], message: { role: "assistant", content: `run:\n\n\`\`\`sh\n${long}\n\tindented\n\`\`\`\n\nthen check.` } });
      a["lastSlow"] = Number.NEGATIVE_INFINITY;
      await a.poll();
      await t.press({ name: "o", ctrl: true });
      expect(copied).toEqual([`${long}\n\tindented`]);
      expect(osc).toEqual([`${long}\n\tindented`]);
      expect(await t.shows("copied the last code block")).toContain("copied the last code block (2 lines)");
      await t.type("/copy");
      await t.press({ name: "enter" });
      expect(copied.length).toBe(2);
      a.stop();
    });

    test("a new chat offers misc first and selected (Enter takes it, one misc bubble for every such chat), then New bubble (created at once, named after the folder, shown in the top bar) and this folder's bubbles", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-newbubble-"));
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "clipboard is empty." }),
        copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      const offer = a["offerBubble"].bind(a);
      const offered = Promise.withResolvers<void>();
      a["offerBubble"] = async () => { await offer(); offered.resolve(); };
      await a.start();
      expect(await t.shows("bubble for this chat")).toContain("misc (no project)");
      await t.press({ name: "down" }, { name: "enter" });
      expect(t.text()).toContain(`name the new bubble: ${basename(dir)}`);
      await t.press({ name: "enter" });
      await offered.promise;
      const first = await readConversation(a.conversationId());
      const made = first === null || first.bubble === null ? null : await readBubble(first.bubble);
      expect(made?.name).toBe(basename(dir));
      expect(made?.directory).toBe(dir);
      await a.refresh();
      const header = (): string => { const screen = t.screen(); return screen?.kind === "chat" && screen.header !== null ? screen.header.bubble ?? "" : ""; };
      expect(header()).toBe(`bubble ${basename(dir)}`);

      await t.press({ name: "n", ctrl: true });
      expect(await t.shows("bubble for the new chat")).toContain(basename(dir));
      const beforeNone = a.conversationId();
      await t.press({ name: "enter" });
      await eventually(() => a.conversationId() !== beforeNone);
      const none = await readConversation(a.conversationId());
      expect(none?.noBubble).toBe(false);
      const misc = none === null || none.bubble === null ? null : await readBubble(none.bubble);
      expect(misc?.name).toBe("misc");
      await a.refresh();
      expect(header()).toBe("bubble misc");
      const ensured = await ensureBubble(a.conversationId());
      expect(ensured.ok ? ensured.data.id : ensured.error).toBe(misc?.id ?? "");

      await t.press({ name: "n", ctrl: true });
      expect(await t.shows("bubble for the new chat")).not.toContain("misc ·");
      const beforeAgain = a.conversationId();
      await t.press({ name: "enter" });
      await eventually(() => a.conversationId() !== beforeAgain);
      const again = await readConversation(a.conversationId());
      expect(again?.id).not.toBe(none?.id);
      expect(again?.bubble).toBe(misc?.id ?? "");
      a.stop();
    });

    test("each orc keeps its own draft: switching with Ctrl+K saves the one and restores the other, a new one starts empty", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-drafts-"));
      const one = await createConversation(dir, null);
      const two = await createConversation(dir, null);
      const t = await app(dir);
      const first = t.app.conversationId(), second = first === one.id ? two.id : one.id;
      const composer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : ""; };
      await t.type("first draft");
      await t.press({ name: "left" });
      await openOrc(t, t.app, second);
      expect(t.app.conversationId()).toBe(second);
      expect(composer()).not.toContain("first draft");
      await t.type("second");
      await openOrc(t, t.app, first);
      expect(composer()).toContain("› first draft");
      await t.type("!");
      expect(composer()).toContain("› first draf!t");
      await openOrc(t, t.app, second);
      expect(composer()).toContain("› second");
      t.app.stop();
    });

    test("Ctrl+K lists this folder's orcs recent first, typing searches every folder, Enter opens the selected one here and Esc closes the list", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-palette-"));
      const elsewhere = mkdtempSync(join(tmpdir(), "orca-tui-palette-other-"));
      const older = await createConversation(dir, "older");
      await Bun.sleep(5);
      const newer = await createConversation(dir, "newer");
      const other = await createConversation(elsewhere, "faraway");
      writeHistory(older.id, [said("about the migration")]);
      writeHistory(other.id, [said("the migration is done")]);
      utimesSync(paths.transcript(older.id, "orchestrator"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(newer.id);
      const overlay = (): string[] => { const screen = t.screen(); return screen?.kind === "chat" ? (screen.overlay?.rows ?? []).map(row => Bun.stripANSI(row)) : []; };
      const listed = (): string[] => overlay().flatMap(row => /│[▌ ] [○●◆] (\S+)/.exec(row)?.slice(1) ?? []);
      expect(overlay()).toEqual([]);

      await t.press({ name: "k", ctrl: true });
      expect(await until(() => listed().length === 2)).toBe(true);
      expect(overlay()[1]).toContain("orcs · ");
      expect(listed()).toEqual(["older", "newer"]);
      expect(overlay().find(row => row.includes(" newer "))).toContain("this tab");
      expect(t.text()).not.toContain("faraway");

      await t.type("migration");
      expect(await until(() => listed().length === 2 && listed()[1] === "faraway")).toBe(true);
      expect(overlay().some(row => row.includes("── other folders"))).toBe(true);
      await t.press({ name: "down" }, { name: "enter" });
      expect(await until(() => t.app.conversationId() === other.id)).toBe(true);
      expect(overlay()).toEqual([]);

      await t.press({ name: "k", ctrl: true }, { name: "escape" });
      expect(overlay()).toEqual([]);
      expect(t.app.conversationId()).toBe(other.id);
      t.app.stop();
    });

    test("in the palette Ctrl+R renames the selected orc, Ctrl+D deletes it after a y, and Ctrl+N starts a new one in the folder", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-palette-keys-"));
      const kept = await createConversation(dir, "kept");
      await Bun.sleep(5);
      const open = await createConversation(dir, "open");
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(open.id);
      await openOrc(t, t.app, kept.id);
      expect(t.app.conversationId()).toBe(kept.id);

      await t.press({ name: "k", ctrl: true });
      await t.type(open.id);
      const selected = (): string | null => { const palette = t.app["palette"]; return palette === null ? null : paletteSelected(palette)?.id ?? null; };
      expect(await until(() => selected() === open.id)).toBe(true);
      await t.press({ name: "r", ctrl: true });
      expect(await t.shows("rename the orc: open")).toContain("rename the orc: open");
      await t.press({ name: "paste", text: "-renamed" }, { name: "enter" });
      expect(await until(async () => (await readConversation(open.id))?.name === "open-renamed")).toBe(true);

      await t.press({ name: "d", ctrl: true });
      expect(await t.shows("delete chat open-renamed?")).toContain("delete chat open-renamed?");
      await t.press({ name: "char", text: "y" });
      expect(await t.shows("deleted open-renamed", 5000)).toContain("deleted open-renamed");
      expect(existsSync(paths.conversation(open.id))).toBe(false);
      expect(t.app.conversationId()).toBe(kept.id);

      await t.press({ name: "escape" }, { name: "k", ctrl: true }, { name: "n", ctrl: true });
      expect(await t.shows("bubble for the new chat")).toContain("bubble for the new chat");
      await t.press({ name: "escape" });
      t.app.stop();
    });

    test("Ctrl+O in the palette opens the selected orc in a new terminal tab; where none can be opened it copies the orca open command; outside the palette Ctrl+O still copies code", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-palette-tab-"));
      const target = await createConversation(dir, "target");
      await Bun.sleep(5);
      await createConversation(dir, "here");
      process.env.ORCA_SELF = JSON.stringify(["orca"]);
      const tabs: { argv: string[]; directory: string }[] = [];
      let opens = true;
      const t = await app(dir, 0, async (argv, directory) => { tabs.push({ argv, directory }); return opens ? { ok: true, data: "opened in a new tmux window" } : { ok: false, error: "no tabs here" }; });
      const here = t.app.conversationId();
      await t.press({ name: "o", ctrl: true });
      expect(await t.shows("no code block")).toContain("no code block in this chat to copy");
      expect(tabs).toEqual([]);

      await t.press({ name: "k", ctrl: true });
      await t.type(target.id);
      await Bun.sleep(100);
      await t.press({ name: "o", ctrl: true });
      expect(await t.shows("target: opened in a new tmux window")).toContain("target: opened in a new tmux window");
      expect(tabs.map(tab => [tab.argv.slice(-2), tab.directory])).toEqual([[["open", target.id], dir]]);
      expect(t.app.conversationId()).toBe(here);

      opens = false;
      await t.press({ name: "k", ctrl: true });
      await t.type(target.id);
      await Bun.sleep(100);
      await t.press({ name: "o", ctrl: true });
      expect(await t.shows("copied")).toContain(`no tabs here; copied \`orca open ${target.id}\``);
      expect(t.copied).toContain(`orca open ${target.id}`);
      t.app.stop();
    });

    test("the line above the composer names the other orcs waiting on you, and the footer counts the folder's orcs", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-waiting-"));
      const waiting = await createConversation(dir, "asks-a-question");
      const quiet = await createConversation(dir, "quiet");
      await Bun.sleep(5);
      const open = await createConversation(dir, "open");
      writeHistory(waiting.id, [said("which database?")]);
      writeHistory(quiet.id, [said("done")]);
      await markSeen(waiting.id, 0);
      await markSeen(quiet.id, Date.now() + 60_000);
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(open.id);
      await t.app.refresh();
      const footer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI([...screen.notices.flatMap(n => n.rows), ...screen.footer].join("\n")) : ""; };
      expect(footer()).toContain("◆ asks-a-question is waiting on you · Ctrl+K");
      expect(footer()).not.toContain("quiet");
      expect(footer()).toContain("3 orcs · Ctrl+K");

      await openOrc(t, t.app, waiting.id);
      await t.app.refresh();
      expect(footer()).not.toContain("waiting on you");
      expect((await readSeen(waiting.id) ?? 0) > 0).toBe(true);
      t.app.stop();
    });

    test("Ctrl+H and Ctrl+L no longer switch chats: there is no tab bar, only the open orc's name in the header", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-no-tabs-"));
      await createConversation(dir, "older");
      await Bun.sleep(5);
      await createConversation(dir, "newer");
      const t = await app(dir);
      const opened = t.app.conversationId();
      await t.press({ name: "l", ctrl: true }, { name: "h", ctrl: true }, { name: "l", ctrl: true });
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(opened);
      const screen = t.screen();
      expect(screen?.kind === "chat" ? screen.header : null).toMatchObject({ name: "newer", directory: dir });
      await t.command("/close-tab");
      expect(await t.shows("unknown command /close-tab")).toContain("unknown command /close-tab");
      t.app.stop();
    });

    test("the footer counts plugins at its right; Ctrl+P lists them with their pages, Enter opens one, t turns it off for the bubble", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-plugins-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.app.refresh();
      const screen = t.screen();
      const footer = screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : "";
      expect(footer).toMatch(/0 agents.* 1 plugin · Ctrl\+P │/);
      await t.press({ name: "p", ctrl: true });
      expect(await t.shows("[Plugins]")).toContain("example");
      expect(t.text()).toMatch(/example\s+on\s+Pins/);
      await t.press({ name: "enter" });
      expect(await t.shows("[Pins]")).toContain("[Pins]");
      await t.press({ name: "escape" }, { name: "p", ctrl: true });
      await t.press({ name: "char", text: "t" });
      expect(await t.shows("example off for this bubble")).toMatch(/example\s+off/);
      await t.press({ name: "escape" });
      const after = t.screen();
      expect(after?.kind === "chat" ? Bun.stripANSI(after.footer.join("\n")) : "").toContain("0 plugins · Ctrl+P");
      const shared = (await readConversation(t.app.conversationId()))?.bubble ?? null;
      if (shared !== null) await setBubblePlugin(shared, "example", null);
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    function removalPlugin(name: string, remove: () => Promise<void>): BuiltinPlugin {
      return { name, dir: join(import.meta.dir, name), ui: null,
        index: async () => ({ default: definePlugin({ name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
          provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
        background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner: null, stop: null, remove }) }) };
    }

    async function until(check: () => boolean | Promise<boolean>): Promise<boolean> {
      for (let waited = 0; waited < 5000 && !await check(); waited += 20) await Bun.sleep(20);
      return check();
    }

    async function selectInBubbles(t: Awaited<ReturnType<typeof app>>, chat: { id: string }): Promise<void> {
      const row = (): number => t.app["page"]?.rows.findIndex(shown => shown.id === `conversation:${chat.id}`) ?? -1;
      await t.press({ name: "b", ctrl: true });
      expect(await until(() => t.text().includes("[Bubbles]") && row() !== -1)).toBe(true);
      await t.press(...Array.from({ length: row() }, (): Key => ({ name: "char", text: "j" })));
      expect(await until(() => t.text().includes(`id ${chat.id}`))).toBe(true);
    }

    async function deleteFromBubbles(t: Awaited<ReturnType<typeof app>>, chat: { id: string; name: string }): Promise<void> {
      await selectInBubbles(t, chat);
      await t.press({ name: "char", text: "d" });
      expect(await t.shows(`delete chat ${chat.name}?`, 5000)).toContain(`delete chat ${chat.name}?`);
      await t.press({ name: "char", text: "y" });
    }

    test("d on the open chat drops its row at once, opens the folder's next orc and says deleting; keys keep working during a slow cleanup, the chat is never restarted, and deleted is shown with the plugins' notes when it ends", async () => {
      const cleanup = Promise.withResolvers<null>();
      const builtins = builtinPlugins();
      registerBuiltins([removalPlugin("closer", async () => { await cleanup.promise; throw new Error("its window stayed open"); })]);
      await saveConfig({ plugins: ["closer"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-delete-"));
      const kept = await createConversation(dir, "kept");
      await Bun.sleep(5);
      const doomed = await createConversation(dir, "doomed");
      const t = await app(dir);
      try {
        expect(t.app.conversationId()).toBe(doomed.id);
        const startsOf = (id: string): number => t.started.filter(c => c === id).length;
        expect(await until(() => startsOf(doomed.id) === 1)).toBe(true);

        await deleteFromBubbles(t, doomed);
        expect(await t.shows("deleting doomed…", 5000)).toContain("deleting doomed…");
        expect(t.text()).toMatch(/─ kept/);
        expect(t.text()).not.toMatch(/─ doomed/);
        expect(await until(() => t.app.conversationId() === kept.id)).toBe(true);
        expect(existsSync(paths.meta(doomed.id))).toBe(true);

        await t.app.refresh();
        expect(t.text()).toContain("deleting doomed…");
        await t.press({ name: "escape" });
        const screen = t.screen();
        expect(screen?.kind === "chat" ? screen.header?.name : null).toBe("kept");
        await t.type("still here");
        await t.press({ name: "enter" });
        expect(await until(async () => (await pending(kept.id, "orchestrator")).some(i => i.message.text === "still here"))).toBe(true);
        await t.app.refresh();
        expect(startsOf(doomed.id)).toBe(1);
        expect(existsSync(paths.meta(doomed.id))).toBe(true);

        cleanup.resolve(null);
        expect(await t.shows("deleted doomed", 5000)).toContain("deleted doomed (closer remove: its window stayed open)");
        expect(existsSync(paths.conversation(doomed.id))).toBe(false);
        t.app["switchTo"](doomed, "close");
        await t.app.refresh();
        expect(t.app.conversationId()).toBe(kept.id);
        expect(existsSync(paths.conversation(doomed.id))).toBe(false);
        expect(startsOf(doomed.id)).toBe(1);
      } finally {
        cleanup.resolve(null);
        await saveConfig({ plugins: [] });
        registerBuiltins(builtins);
        t.app.stop();
      }
    }, 30_000);

    test("a chat that another process is deleting is not opened from its stale Bubbles row or its tab and its daemon is not started; once it is gone, a late switch does not bring its folder back", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-elsewhere-"));
      const leaving = await createConversation(dir, "leaving");
      await Bun.sleep(5);
      const kept = await createConversation(dir, "kept");
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(kept.id);
      await selectInBubbles(t, leaving);
      expect(await markDeleting(leaving.id)).toEqual({ ok: true, data: null });

      await t.press({ name: "enter" });
      expect(await t.shows("leaving is being deleted", 5000)).toContain("leaving is being deleted");
      await t.press({ name: "escape" }, { name: "k", ctrl: true });
      await t.app.refresh();
      expect(t.text()).not.toMatch(/[○●◆] leaving/);
      await t.press({ name: "enter" });
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(leaving.id);

      expect(await removeConversation(leaving.id, () => {})).toEqual({ ok: true, data: null });
      t.app["switchTo"](leaving, "close");
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(leaving.id);
      expect(existsSync(paths.conversation(leaving.id))).toBe(false);
      t.app.stop();
    }, 30_000);

    test("a delete that cannot finish says what is left and how to finish it; the chat stays off the list instead of coming back half deleted", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-stuck-"));
      const stuck = await createConversation(dir, "stuck");
      await Bun.sleep(5);
      const kept = await createConversation(dir, "kept");
      const own = await createBubble(stuck.id, "stuck-bubble");
      if (own.ok) await joinBubble(kept.id, own.data.id);
      const locked = join(paths.logs(stuck.id), "locked");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "agent.log"), "still open");
      chmodSync(locked, 0o500);
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(kept.id);

      let said = "";
      try {
        await deleteFromBubbles(t, stuck);
        said = await t.shows("delete stuck failed", 10_000);
      } finally { chmodSync(locked, 0o700); }
      expect(said).toContain(`delete stuck failed: chat folder left; finish with: orca delete --conversation ${stuck.id}`);
      expect(t.text()).toMatch(/─ kept/);
      expect(t.text()).not.toMatch(/─ stuck/);
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(stuck.id);

      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try { expect(await main(["delete", "--conversation", stuck.id])).toBe(0); } finally { process.stdout.write = write; }
      expect(existsSync(paths.conversation(stuck.id))).toBe(false);
      t.app.stop();
    }, 30_000);

    async function askInBubbles(t: Awaited<ReturnType<typeof app>>, chat: { id: string }, bubble: { id: string; name: string }): Promise<void> {
      await selectInBubbles(t, chat);
      const row = (): number => t.app["page"]?.rows.findIndex(shown => shown.id === `bubble:${bubble.id}`) ?? -1;
      for (let steps = 0; steps < 50 && t.app["page"]?.index !== row(); steps++) await t.press({ name: "up" });
      await t.press({ name: "char", text: "d" });
      expect(await t.shows(`Delete bubble ${bubble.name}?`, 5000)).toContain(`Delete bubble ${bubble.name}?`);
    }

    async function sharedBubble(name: string, chats: { id: string }[]): Promise<{ id: string; name: string }> {
      const [first, ...rest] = chats;
      const made = await createBubble(first?.id ?? "", name);
      if (!made.ok) throw new Error(made.error);
      for (const chat of rest) expect((await joinBubble(chat.id, made.data.id)).ok).toBe(true);
      return made.data;
    }

    test("d on a bubble asks first: d again, Enter, Escape and n delete nothing; y deletes it with the open chat and lands on the folder's next orc, also for a second TUI showing one of its chats", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-bubble-"));
      const outside = await createConversation(dir, "outside");
      await sharedBubble("other-bubble", [outside]);
      const second = await createConversation(dir, "second");
      const elsewhere = await app(dir);
      expect(elsewhere.app.conversationId()).toBe(second.id);
      await Bun.sleep(5);
      const open = await createConversation(dir, "open-one");
      const bubble = await sharedBubble("doomed-bubble", [open, second]);
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(open.id);
      const all = (): boolean[] => [paths.bubble(bubble.id), paths.conversation(open.id), paths.conversation(second.id)].map(path => existsSync(path));

      for (const key of [{ name: "enter" }, { name: "escape" }, { name: "char", text: "n" }]) {
        await askInBubbles(t, open, bubble);
        expect(t.text()).toMatch(/2 chats with transcripts and data: (open-one, second|second, open-one)/);
        await t.press({ name: "char", text: "d" }, { name: "char", text: "d" });
        expect(t.text()).toContain("Delete bubble doomed-bubble?");
        await t.press(key);
        expect(await until(() => !t.text().includes("Delete bubble doomed-bubble?"))).toBe(true);
        await t.press({ name: "escape" });
        expect(all()).toEqual([true, true, true]);
      }

      await askInBubbles(t, open, bubble);
      await t.press({ name: "char", text: "y" });
      expect(await t.shows("deleted bubble doomed-bubble and 2 chats", 10_000)).toContain("deleted bubble doomed-bubble and 2 chats");
      expect(all()).toEqual([false, false, false]);
      expect(await until(() => t.app.conversationId() === outside.id)).toBe(true);
      expect(await until(() => t.text().includes("other-bubble") && !/─ (open-one|second)/.test(t.text()))).toBe(true);
      expect((await readConversation(outside.id))?.bubble).not.toBeNull();

      await elsewhere.type("anyone");
      await elsewhere.press({ name: "enter" });
      await elsewhere.app.refresh();
      expect(all()).toEqual([false, false, false]);
      elsewhere.app.stop();
      t.app.stop();
    }, 60_000);

    test("a chat that joins the bubble while the question is open is not deleted by the y: the question comes back with it listed; misc is refused", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-joined-"));
      const loose = await createConversation(dir, "in-misc");
      const misc = await joinMisc(loose.id);
      const late = await createConversation(dir, "latecomer");
      await Bun.sleep(5);
      const first = await createConversation(dir, "first-one");
      const bubble = await sharedBubble("joined-bubble", [first]);
      const t = await app(dir);
      await askInBubbles(t, first, bubble);
      expect((await joinBubble(late.id, bubble.id)).ok).toBe(true);
      await t.press({ name: "char", text: "y" });
      expect(await t.shows("its chats changed since you were asked", 5000)).toMatch(/2 chats with transcripts and data: .*latecomer/);
      await t.press({ name: "enter" });
      expect([first.id, late.id].map(id => existsSync(paths.meta(id)))).toEqual([true, true]);
      expect((await readConversation(late.id))?.bubble).toBe(bubble.id);

      await t.press({ name: "escape" });
      await selectInBubbles(t, loose);
      const row = t.app["page"]?.rows.findIndex(shown => shown.id === `bubble:${misc.ok ? misc.data.id : ""}`) ?? -1;
      for (let steps = 0; steps < 50 && t.app["page"]?.index !== row; steps++) await t.press({ name: "up" });
      await t.press({ name: "char", text: "d" });
      expect(await t.shows("misc can't be deleted", 5000)).toContain("misc can't be deleted: chats without a project live there");
      expect(existsSync(paths.meta(loose.id))).toBe(true);
      t.app.stop();
    }, 60_000);

    test("the built-in pages come first, then a | and the plugins' pages; keys, digits, chords and opening by id follow that order and never stop on the |", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-order-")));
      const head = (): string => (t.text().split("\n")[0] ?? "").replace(/\s+\d+ of \d+$/, "").trimEnd();
      const shown = async (tab: string): Promise<string> => { await t.shows(`[${tab}]`); return head(); };
      await t.press({ name: "p", ctrl: true });
      expect(await shown("Plugins")).toBe("Agents   Bubbles   [Plugins]  |  Pins");
      const steps: [Key, string][] = [[{ name: "tab" }, "Pins"], [{ name: "tab" }, "Agents"], [{ name: "right" }, "Bubbles"], [{ name: "left" }, "Agents"], [{ name: "left" }, "Pins"],
        [{ name: "char", text: "2" }, "Bubbles"], [{ name: "char", text: "4" }, "Pins"], [{ name: "char", text: "5" }, "Pins"], [{ name: "char", text: "3" }, "Plugins"]];
      for (const [key, tab] of steps) {
        await t.press(key);
        expect(await shown(tab)).toContain(`[${tab}]`);
      }
      await t.press({ name: "escape" });
      for (const [tab, title] of [["bubbles", "Bubbles"], [t.app["tabs"]().find(x => x.plugin !== null)?.id ?? "", "Pins"]] as const) {
        await t.act({ kind: "open", tab, index: 0 });
        expect(await shown(title)).toContain(`[${title}]`);
      }
      await saveConfig({ plugins: [] });
      registerBuiltins([]);
      t.app.stop();
    }, 30_000);

    test("a long chat opens showing only its last messages; scrolling up loads the earlier ones in chunks under the same keys, and all of them and their folds stay reachable", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-long-"));
      const chat = await createConversation(dir, null);
      writeHistory(chat.id, Array.from({ length: 200 }, (_, i) => i === 3 ? reported("worker-a", "early report") : said(`message ${i}`)));
      const t = await app(dir);
      const items = (): screens.ScreenItem[] => shownItems(t.screen());
      const tail = items();
      expect(itemLines(tail).slice(0, 2)).toEqual(["↑ 140 earlier items · scroll up to load them", "message 140"]);
      expect(itemLines(tail).at(-1)).toBe("message 199");
      expect(tail.length).toBe(61);

      await t.act({ kind: "earlier", all: false });
      expect(itemLines(items()).slice(0, 2)).toEqual(["↑ 80 earlier items · scroll up to load them", "message 80"]);
      expect(items().slice(-60).map((item, i) => item === tail[i + 1])).toEqual(tail.slice(1).map(() => true));

      await t.act({ kind: "earlier", all: true });
      expect(itemLines(items()).slice(0, 4)).toEqual(["message 0", "message 1", "message 2", "✉ from agent worker-a"]);
      expect(items().map(item => item.key)).toEqual(Array.from({ length: 200 }, (_, i) => `p-${i}`));
      await t.act({ kind: "toggle", key: "p-3" });
      const report = items()[3];
      expect(report?.kind === "fold" ? [report.open, report.rows.map(row => Bun.stripANSI(row).trim())] : null).toEqual([true, ["early report"]]);
      await t.act({ kind: "earlier", all: false });
      expect(items().length).toBe(200);
      t.app.stop();
    });

    test("what is rendered is kept: a new entry, a fold toggle and switching away and back re-render only what changed; a new width re-renders it all", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-kept-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [reported("worker-a", "a report"), ...Array.from({ length: 20 }, (_, i) => said(`one ${i}`))]);
      writeHistory(two.id, [said("two 0")]);
      const t = await app(dir);
      if (t.app.conversationId() !== one.id) await openOrc(t, t.app, one.id);
      await t.app.refresh();
      const items = (): screens.ScreenItem[] => shownItems(t.screen());
      const same = (now: screens.ScreenItem[], before: screens.ScreenItem[]): boolean[] => before.map((item, i) => now[i] === item);
      const transcript = t.app["transcript"];
      const first = items();
      expect(itemLines(first).at(-1)).toBe("one 19");

      await transcript.append(said("one more"));
      await t.app.poll();
      const grown = items();
      expect(itemLines(grown).at(-1)).toBe("one more");
      expect(grown.length).toBe(first.length + 1);
      expect(same(grown, first)).toEqual(first.map(() => true));

      await t.act({ kind: "toggle", key: "p-0" });
      const opened = items();
      expect(opened[0]?.kind === "fold" ? opened[0].open : null).toBe(true);
      expect(same(opened, grown)).toEqual(grown.map((_, i) => i > 0));

      await openOrc(t, t.app, two.id);
      expect(t.app.conversationId()).toBe(two.id);
      expect(itemLines(items())).toEqual(["two 0"]);
      await openOrc(t, t.app, one.id);
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(one.id);
      expect(t.app["transcript"]).toBe(transcript);
      expect(same(items(), opened)).toEqual(opened.map(() => true));

      t.terminal.cols = 60;
      await t.app.poll();
      expect(itemLines(items())).toEqual(itemLines(opened));
      expect(same(items(), opened)).toEqual(opened.map(() => false));
      t.app.stop();
    });

    test("a chat is painted before its daemon has started; a failed start still flashes, but not for a chat the user has already left", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-paint-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [said(`${one.id} says hi`)]);
      writeHistory(two.id, [said(`${two.id} says hi`)]);
      const starts = new Map<string, PromiseWithResolvers<Result<number>>[]>();
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB,
        ensureDaemon: conversation => {
          const start = Promise.withResolvers<Result<number>>();
          starts.set(conversation, [...(starts.get(conversation) ?? []), start]);
          return start.promise;
        } });
      const asked = async (conversation: string, times: number): Promise<number> => {
        for (let waited = 0; waited < 2000 && (starts.get(conversation)?.length ?? 0) < times; waited += 10) await Bun.sleep(10);
        return starts.get(conversation)?.length ?? 0;
      };
      await a.start();
      const first = a.conversationId(), second = first === one.id ? two.id : one.id;
      const shown = (): string | null => { const screen = t.screen(); return screen?.kind === "chat" && screen.header !== null ? screen.header.name : null; };
      expect(await asked(first, 1)).toBe(1);
      expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
      expect(shown()).toBe(first);

      await openOrc(t, a, second);
      expect(itemLines(shownItems(t.screen()))).toEqual([`${second} says hi`]);
      expect(shown()).toBe(second);
      expect(await asked(second, 1)).toBe(1);
      await t.type("draft");
      expect(t.text()).toContain("› draft");

      await openOrc(t, a, first);
      expect(await asked(first, 2)).toBe(2);
      for (const start of starts.get(second) ?? []) start.resolve({ ok: false, error: "the second is broken" });
      await Bun.sleep(40);
      expect(t.text()).not.toContain("the second is broken");
      expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
      for (const start of starts.get(first) ?? []) start.resolve({ ok: false, error: "the first is broken" });
      expect(await t.shows("daemon: the first is broken")).toContain("daemon: the first is broken");
      a.stop();
    });

    test("a message waiting for a daemon whose start is slow asks for that start once, not again every slow poll; after the start fails the next slow poll asks again", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-wake-"));
      const c = await createConversation(dir, null);
      const starts: PromiseWithResolvers<Result<number>>[] = [];
      const clock = { now: 0 };
      const asked = { next: Promise.withResolvers<null>() };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => clock.now, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB,
        ensureDaemon: () => {
          const start = Promise.withResolvers<Result<number>>();
          starts.push(start);
          asked.next.resolve(null);
          return start.promise;
        } });
      const slowPolls = async (periods: number): Promise<void> => {
        for (let period = 0; period < periods; period++) {
          clock.now += 2001;
          asked.next = Promise.withResolvers<null>();
          await Promise.race([a.poll(), asked.next.promise]);
        }
      };
      await a.start();
      await asked.next.promise;
      starts[0]?.resolve({ ok: true, data: 0 });
      const called = async (times: number): Promise<void> => { while (starts.length < times) await Bun.sleep(5); };
      await say(c.id, "anyone there", [], "steer");
      await slowPolls(4);
      await called(2);
      expect(starts.length - 1).toBe(1);
      starts[1]?.resolve({ ok: false, error: "the runner is broken" });
      await slowPolls(3);
      await called(3);
      expect(starts.length - 1).toBe(2);
      expect(t.text()).not.toContain("the runner is broken");
      for (const start of starts) start.resolve({ ok: true, data: 0 });
      a.stop();
    });

    test("a refused daemon start is shown once and tried again after 30 s, not every slow poll", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-refused-"));
      const c = await createConversation(dir, null);
      const clock = { now: 0 }, asked = { times: 0, refused: false };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => clock.now, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB,
        ensureDaemon: async () => { asked.times++; return asked.refused ? refuse("8 deep") : { ok: true, data: 0 }; } });
      const slowPolls = async (periods: number): Promise<void> => { for (let n = 0; n < periods; n++) { clock.now += 2001; await a.poll(); await Bun.sleep(5); } };
      await a.start();
      for (let waited = 0; waited < 2000 && asked.times === 0; waited += 10) await Bun.sleep(10);
      asked.times = 0;
      asked.refused = true;
      await say(c.id, "anyone there", [], "steer");
      await slowPolls(10);
      expect(asked.times).toBe(1);
      expect(t.text()).toContain("8 deep");
      await t.press({ name: "o", ctrl: true });
      expect(await t.shows("no code block")).not.toContain("8 deep");
      await slowPolls(10);
      expect(asked.times).toBe(2);
      expect(t.text()).not.toContain("8 deep");
      a.stop();
    });

    test("a poll that is still running is not overlapped by the next one, which runs once it ends", async () => {
      const before = builtinPlugins();
      const gates: PromiseWithResolvers<null>[] = [];
      const counting = { running: 0, most: 0, held: true };
      const release = (): void => { counting.held = false; for (const gate of gates) gate.resolve(null); };
      registerBuiltins([{ ...EXAMPLE, ui: async () => ({ default: defineUi({ tabs: [], commands: [], toolLines: {}, folds: {}, counts: [{ id: "slow", label: n => `${n} slow`,
        count: async () => {
          if (!counting.held) return 0;
          const gate = Promise.withResolvers<null>();
          counting.running++;
          counting.most = Math.max(counting.most, counting.running);
          gates.push(gate);
          await gate.promise;
          counting.running--;
          return 0;
        } }] }) }) }]);
      await saveConfig({ plugins: ["example"] });
      const clock = { now: 0 };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-overlap-")), now: () => clock.now, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      const counted = async (calls: number, ms: number): Promise<number> => {
        for (let waited = 0; waited < ms && gates.length < calls; waited += 10) await Bun.sleep(10);
        return gates.length;
      };
      try {
        const starting = a.start();
        expect(await counted(1, 5000)).toBe(1);
        clock.now += 2001;
        const next = a.poll();
        const overlapping = await counted(2, 500);
        gates[0]?.resolve(null);
        const afterwards = await counted(2, 5000);
        release();
        await next;
        await starting;
        expect({ overlapping, afterwards, most: counting.most }).toEqual({ overlapping: 1, afterwards: 2, most: 1 });
      } finally {
        release();
        a.stop();
        registerBuiltins(before);
        await saveConfig({ plugins: [] });
      }
    });

    test("a plugin count that does not come back holds neither the start nor the next poll and is not asked again meanwhile; the footer shows it once it answers", async () => {
      const before = builtinPlugins();
      const gate = Promise.withResolvers<null>();
      const asked = { times: 0 };
      registerBuiltins([{ ...EXAMPLE, ui: async () => ({ default: defineUi({ tabs: [], commands: [], toolLines: {}, folds: {}, counts: [{ id: "slow", label: n => `${n} slow`,
        count: async () => { asked.times++; await gate.promise; return 2; } }] }) }) }]);
      await saveConfig({ plugins: ["example"] });
      const clock = { now: 0 };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-silent-")), now: () => clock.now, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      const within = (work: Promise<void>, ms: number): Promise<string> => Promise.race([work.then(() => "done"), Bun.sleep(ms).then(() => "held")]);
      try {
        expect(await within(a.start(), 8000)).toBe("done");
        await t.dismiss();
        for (let waited = 0; waited < 5000 && asked.times === 0; waited += 10) await Bun.sleep(10);
        clock.now += 2001;
        expect(await within(a.poll(), 4000)).toBe("done");
        clock.now += 2001;
        expect(await within(a.poll(), 4000)).toBe("done");
        expect(asked.times).toBe(1);
        expect(t.text()).not.toContain("2 slow");
        gate.resolve(null);
        expect(await t.shows("2 slow", 8000)).toContain("2 slow");
      } finally {
        gate.resolve(null);
        a.stop();
        registerBuiltins(before);
        await saveConfig({ plugins: [] });
      }
    });

    test("plugin pages and commands load after the paint: keys work meanwhile, a command waits for its plugin, and what loaded for a chat the user left is dropped", async () => {
      const before = builtinPlugins();
      const gates: PromiseWithResolvers<void>[] = [];
      const loadUi = EXAMPLE.ui;
      registerBuiltins([{ ...EXAMPLE, ui: async () => {
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
        if (loadUi === null) throw new Error("the example plugin has a ui");
        return loadUi();
      } }]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-plugged-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [said(`${one.id} says hi`)]);
      writeHistory(two.id, [said(`${two.id} says hi`)]);
      const t = fakeTerminal();
      const started: string[] = [];
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async conversation => { started.push(conversation); return { ok: true, data: 0 }; },
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {}, ...NO_TAB });
      const loading = async (count: number): Promise<number> => {
        for (let waited = 0; waited < 2000 && gates.length < count; waited += 10) await Bun.sleep(10);
        return gates.length;
      };
      const footer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : ""; };
      const bound = (): string[] => a["uis"].map(ui => ui.ctx.conversation);
      try {
        const starting = a.start();
        expect(await loading(1)).toBe(1);
        const first = a.conversationId(), second = first === one.id ? two.id : one.id;
        expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
        expect(footer()).toContain(" plugins · Ctrl+P");
        expect(footer()).not.toContain("0 plugins");
        gates[0]?.resolve();
        await starting;
        expect(footer()).toContain("1 plugin · Ctrl+P");
        expect(bound()).toEqual([first]);
        expect(started).toEqual([first]);

        await openOrc(t, a, second);
        expect(await loading(2)).toBe(2);
        expect(itemLines(shownItems(t.screen()))).toEqual([`${second} says hi`]);
        expect(bound()).toEqual([]);
        const waiting = t.command("/pin buy milk");
        await Bun.sleep(40);
        expect(t.text()).not.toContain("unknown command");
        expect(t.text()).not.toContain("pinned");
        await openOrc(t, a, first);
        await a.refresh();
        expect(gates.length).toBe(2);
        expect(bound()).toEqual([first]);
        gates[1]?.resolve();
        await waiting;
        expect(await t.shows("was not run: the chat changed")).not.toContain("unknown command");
        await Bun.sleep(40);
        expect(bound()).toEqual([first]);
        expect(started.toSorted()).toEqual([first, first, second].toSorted());

        await openOrc(t, a, second);
        await a.refresh();
        expect(gates.length).toBe(2);
        await t.command("/pin buy milk");
        expect(await t.shows("pinned")).not.toContain("unknown command");
        expect(bound()).toEqual([second]);
        await a.refresh();
        expect(await t.shows("1 pin")).toContain("1 pin");
      } finally {
        for (const gate of gates) gate.resolve();
        a.stop();
        await saveConfig({ plugins: [] });
        registerBuiltins(before);
      }
    });
  });
});

describe("the picker", () => {
  const plain = (rows: string[]): string[] => rows.map(r => Bun.stripANSI(r));
  const char = (text: string) => ({ name: "char", text });
  const moved = (state: PickState, ...keys: { name: string; text?: string }[]): PickState => keys.reduce((s, key) => {
    const step = pickKey(s, key);
    return step.kind === "move" ? step.state : s;
  }, state);

  describe("pick", () => {
    test("every option is drawn; the highlighted one carries ❯ and the selection colour, the current one ●, digits number them", () => {
      const state = pickStart("which db?", ["postgres", "sqlite", "Other…", "skip"], { current: 1, digits: true });
      expect(state.index).toBe(1);
      const rows = pickRows(state, 60, 10);
      expect(plain(rows)).toEqual(["  1   postgres", "❯ 2 ● sqlite", "  3   Other…", "  4   skip"]);
      const on = selectionMarks().on;
      expect(rows[1]).toContain(on);
      expect(rows.filter(r => r.includes(on)).length).toBe(1);
      expect(pickHint(state)).toBe("which db?   ↑↓ enter · 1-4 picks   esc cancels");
    });

    test("without options it starts on the first, with no ● and no digits; an out-of-range current is ignored", () => {
      expect(plain(pickRows(pickStart("t", ["a", "b"], undefined), 40, 10))).toEqual(["❯ a", "  b"]);
      expect(pickStart("t", ["a", "b"], { current: 5 }).current).toBeNull();
    });

    test("j/k and arrows move within bounds; Enter sends the highlighted index, Esc null, a digit picks at once only when allowed", () => {
      const start = pickStart("t", ["a", "b", "c"], { current: 0, digits: true });
      expect(moved(start, char("j"), { name: "down" }, char("j")).index).toBe(2);
      expect(moved(start, char("j"), char("k"), { name: "up" }).index).toBe(0);
      expect(pickKey(moved(start, char("j")), { name: "enter" })).toEqual({ kind: "done", index: 1 });
      expect(pickKey(start, { name: "escape" })).toEqual({ kind: "done", index: null });
      expect(pickKey(start, char("3"))).toEqual({ kind: "done", index: 2 });
      expect(pickKey(start, char("4"))).toEqual({ kind: "ignored" });
      expect(pickKey({ ...start, digits: false }, char("2"))).toEqual({ kind: "ignored" });
    });

    test("a long list scrolls to keep the highlighted row and says where it is", () => {
      const state = moved(pickStart("t", Array.from({ length: 12 }, (_, i) => `o${i}`), undefined), ...Array.from({ length: 9 }, () => char("j")));
      const rows = plain(pickRows(state, 40, 5));
      expect(rows).toEqual(["  o6", "  o7", "  o8", "❯ o9", "10 of 12"]);
    });

    test("search filters by every word of the query, case-insensitively, against the plain text of each option", () => {
      const options = ["anthropic/claude-sonnet-5.5", "\x1b[1mopenai/gpt-5\x1b[0m", "google/gemini-3"];
      const cases: [string, number[]][] = [["", [0, 1, 2]], ["  ", [0, 1, 2]], ["claude 5", [0]], ["SONNET", [0]], ["5", [0, 1]], ["gpt-5", [1]], ["[1m", []], ["o g", [1, 2]], ["nope", []]];
      for (const [query, expected] of cases) expect(pickMatches(options, query)).toEqual(expected);
    });

    test("filtering keeps the highlighted option while it matches, else the first match; Enter sends the original index and does nothing with no matches; clearing shows every option", () => {
      const start = pickStart("model", ["alpha", "beta", "gamma", "delta"], { current: 2, digits: false });
      const typed = pickFilter(start, "ta");
      expect(typed.index).toBe(1);
      expect(plain(pickRows(typed, 40, 10))).toEqual(["❯   beta", "    delta"]);
      const down = searchKey(typed, { name: "down" });
      const moved = down.kind === "move" ? down.state : typed;
      expect(moved.index).toBe(3);
      expect(searchKey(moved, { name: "down" })).toEqual({ kind: "move", state: moved });
      expect(searchKey(moved, { name: "enter" })).toEqual({ kind: "done", index: 3 });
      expect(searchKey(moved, { name: "escape" })).toEqual({ kind: "done", index: null });
      expect(searchKey(moved, { name: "char", text: "j" })).toEqual({ kind: "ignored" });
      expect(pickFilter(moved, "delt").index).toBe(3);
      const none = pickFilter(moved, "zzz");
      expect(plain(pickRows(none, 40, 10))).toEqual(["  no matches"]);
      expect(searchKey(none, { name: "enter" })).toEqual({ kind: "move", state: none });
      expect(searchHint(none)).toBe("model   0 of 4 matches   ↑↓ enter   esc cancels");
      const cleared = pickFilter(moved, "");
      expect(cleared.index).toBe(3);
      expect(plain(pickRows(cleared, 40, 10)).length).toBe(4);
      expect(searchHint(cleared)).toBe("model   ↑↓ enter   esc cancels");
    });

    test("a filtered list longer than the room scrolls through the matches and counts them", () => {
      const state = pickFilter(pickStart("t", Array.from({ length: 30 }, (_, i) => `o${i}`), undefined), "o1");
      const end = searchKey(state, { name: "pagedown" });
      const rows = plain(pickRows(end.kind === "move" ? end.state : state, 40, 5));
      expect(rows).toEqual(["  o14", "  o15", "  o16", "❯ o17", "9 of 11"]);
    });

    test("the work page shows the picker in its detail pane in place of the details", () => {
      const pick = pickStart("answer q-1: which db?", ["postgres", "sqlite"], { current: 1, digits: true });
      const rows = plain(renderWork({ tabs: [{ id: "questions", title: "Questions", count: 1, native: false }], active: 0, rows: [{ id: "q-1", name: "which db?", status: "open", info: "", tone: "normal" }],
        index: 0, top: 0, pick, details: [{ title: "Question", lines: ["hidden while picking"] }], detailTop: 0, status: pickHint(pick), error: null }, 70, 16));
      const at = rows.findIndex(r => r === "answer q-1: which db?");
      expect(at).toBeGreaterThan(0);
      expect(rows.slice(at + 1, at + 3)).toEqual(["  1   postgres", "❯ 2 ● sqlite"]);
      expect(rows.join("\n")).not.toContain("hidden while picking");
      expect(rows.at(-1)).toBe("answer q-1: which db?   ↑↓ enter · 1-2 picks   esc cancels");
    });

    test("a long title wraps over up to three rows above the options, which stay visible", () => {
      const pick = pickStart(`${"word ".repeat(40)}end?`, ["yes", "no"], undefined);
      const rows = plain(renderWork({ tabs: [], active: 0, rows: [], index: 0, top: 0, pick, details: [], detailTop: 0, status: "", error: null }, 40, 16));
      const at = rows.findIndex(r => r.startsWith("❯ yes"));
      expect(rows.slice(at - 3, at).every(r => r.startsWith("word"))).toBe(true);
      expect(rows[at + 1]).toBe("  no");
    });
  });
});

describe("the pages' tab line", () => {
  const line = (titles: string[], cols: number): string => Bun.stripANSI(renderWork({ tabs: titles.map(title => ({ id: title, title, count: null, native: ["Agents", "Bubbles", "Plugins"].includes(title) })), active: 1,
    rows: [], index: 0, top: 0, pick: null, details: [], detailTop: 0, status: "", error: null }, cols, 24)[0] ?? "").trimEnd();
  test("a | parts built-in pages from plugin pages only when there are some, and a narrow line is cut", () => {
    const native = ["Agents", "Bubbles", "Plugins"], cases: [string[], number, string][] = [
      [native, 80, "Agents   [Bubbles]   Plugins"],
      [[...native, "PRs", "Processes"], 80, "Agents   [Bubbles]   Plugins  |  PRs   Processes"],
      [[...native, "PRs", "Processes"], 38, "Agents   [Bubbles]   Plugins  |  PRs …"],
    ];
    for (const [titles, cols, wanted] of cases) expect(line(titles, cols)).toBe(wanted);
  });
});

describe("the agents list", () => {
  const run = (agent: string, patch: Partial<RunRecord>): RunRecord => ({ ...newRun({ conversation: "c", agent, role: "worker", bundle: "worker", branch: agent, runner: "plain" }), state: "exited", ...patch });
  const clock = (now: string, minutes: number): Clock => ({ now: Date.parse(now), offset: () => minutes });
  const names = (rows: Row[]): string[] => rows.map(row => row.name);
  const listed = (runs: RunRecord[], logs: Record<string, number> = {}): AgentRun[] => runs.map(record => ({ run: record, running: record.agent.startsWith("live"), logAt: logs[record.agent] ?? null }));
  const row = (name: string): Row => ({ id: name, name, status: "exited", info: "", tone: "dim" });
  const table = (rows: Row[], index: number, top: number, cols = 80, height = 24): string[] => renderWork({ tabs: [{ id: "agents", title: "Agents", count: null, native: true }], active: 0, rows, index, top, pick: null,
    details: [{ title: "Log", lines: Array.from({ length: 40 }, (_, i) => `line ${i}`) }], detailTop: 0, status: "status", error: null }, cols, height).map(line => Bun.stripANSI(line).slice(0, 16).trim());
  const info = (rows: Row[], id: string): string => rows.find(row => row.id === id)?.info ?? "";

  test("running agents come first under Active whatever their start date, then the rest by last use, newest first", () => {
    const rows = agentRows(listed([
      run("ended-early", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T09:30:00.000Z" }),
      run("live-old", { state: "running", startedAt: "2026-12-01T08:00:00.000Z" }),
      run("ended-late", { startedAt: "2026-12-09T08:00:00.000Z", endedAt: "2026-12-09T11:45:00.000Z", lastTool: "bash", model: "claude-x", effort: "high" }),
      run("never-ended", { state: "failed", startedAt: "2026-12-09T10:00:00.000Z", pidSince: "2026-12-09T10:05:00.000Z" }),
      run("live-new", { state: "reported", startedAt: "2026-12-09T12:00:00.000Z" }),
      run("gone", { state: "running", startedAt: "2026-12-09T07:00:00.000Z" }),
    ]), clock("2026-12-09T12:30:00.000Z", 0));
    expect(names(rows)).toEqual(["Active", "live-new", "live-old", "Today", "ended-late", "never-ended", "ended-early", "gone"]);
    expect(rows.filter(row => !isHeading(row)).map(row => `${row.status} ${row.tone}`)).toEqual(["reported good", "running good", "exited dim", "failed bad", "exited dim", "exited dim"]);
    expect(info(rows, "live-new")).toBe("12:00 · worker · -");
    expect(info(rows, "live-old")).toBe("Tue 1 Dec 08:00 · worker · -");
    expect(info(rows, "ended-late")).toBe("11:45 · worker · claude-x high · bash");
    expect(info(rows, "never-ended")).toBe("10:05 · worker · -");
  });

  test("the groups follow the local date of the last use: Today, Yesterday, then the date, across midnight and in the local time zone", () => {
    const runs = [
      run("a", { startedAt: "2026-12-09T00:00:00.000Z", endedAt: "2026-12-09T00:10:00.000Z" }),
      run("b", { startedAt: "2026-12-08T23:00:00.000Z", endedAt: "2026-12-08T23:50:00.000Z" }),
      run("c", { startedAt: "2026-12-07T23:00:00.000Z", endedAt: "2026-12-07T23:50:00.000Z" }),
      run("d", { startedAt: "2026-12-07T00:00:00.000Z", endedAt: "2026-12-07T00:10:00.000Z" }),
      run("e", { startedAt: "2025-12-31T11:00:00.000Z", endedAt: "2025-12-31T12:00:00.000Z" }),
    ];
    const at = "2026-12-09T00:30:00.000Z";
    const utc = agentRows(listed(runs), clock(at, 0)), newYork = agentRows(listed(runs), clock(at, -300)), kolkata = agentRows(listed(runs), clock(at, 330));
    expect(names(utc)).toEqual(["Today", "a", "Yesterday", "b", "Mon 7 Dec", "c", "d", "Wed 31 Dec 2025", "e"]);
    expect(names(newYork)).toEqual(["Today", "a", "b", "Yesterday", "c", "Sun 6 Dec", "d", "Wed 31 Dec 2025", "e"]);
    expect(names(kolkata)).toEqual(["Today", "a", "b", "Yesterday", "c", "Mon 7 Dec", "d", "Wed 31 Dec 2025", "e"]);
    expect([utc, newYork, kolkata].map(rows => info(rows, "a"))).toEqual(["00:10 · worker · -", "19:10 · worker · -", "05:40 · worker · -"]);
  });

  test("a date heading is never selected: keys and the wheel pass over it, the selection settles on an agent and the count leaves headings out", () => {
    const rows = agentRows(listed([run("live-one", { state: "running", startedAt: "2026-12-09T12:00:00.000Z" }), run("first", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T11:00:00.000Z" }),
      run("second", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T10:00:00.000Z" })]), clock("2026-12-09T12:30:00.000Z", 0));
    expect(rows.map(row => isHeading(row) ? `[${row.name}]` : row.name)).toEqual(["[Active]", "live-one", "[Today]", "first", "second"]);
    expect([stepRow(rows, 1, 1), stepRow(rows, 3, -1), stepRow(rows, 1, -1), stepRow(rows, 4, 1)]).toEqual([3, 1, 1, 4]);
    expect([settleRow(rows, 0), settleRow(rows, 2), settleRow(rows, 9), settleRow(rows.slice(0, 1), 0), settleRow([], 0)]).toEqual([1, 3, 4, 0, 0]);
    const shown = renderWork({ tabs: [{ id: "agents", title: "Agents", count: null, native: true }], active: 0, rows, index: 3, top: 0, pick: null, details: [], detailTop: 0, status: "", error: null }, 80, 30).map(row => Bun.stripANSI(row));
    expect(shown[0]).toContain("2 of 3");
    expect(shown.slice(3, 8).map(row => row.slice(0, 12).trim())).toEqual(["Active", "live-one", "Today", "› first", "second"]);
  });

  test("the wheel over the table moves the selection, over the details it scrolls them, and both stop at their ends", () => {
    const rows = agentRows(listed([run("live-one", { state: "running", startedAt: "2026-12-09T12:00:00.000Z" }), run("first", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T11:00:00.000Z" }),
      run("second", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T10:00:00.000Z" })]), clock("2026-12-09T12:30:00.000Z", 0));
    const view = { rows, index: 1, top: 0, details: [{ title: "Log", lines: Array.from({ length: 40 }, (_, i) => `line ${i}`) }], detailTop: 0, error: null };
    expect([4, 0, null].map(row => wheelWork(view, 1, row, 30))).toEqual([{ index: 3, detailTop: 0 }, { index: 3, detailTop: 0 }, { index: 3, detailTop: 0 }]);
    expect(wheelWork(view, -1, 7, 30)).toEqual({ index: 1, detailTop: 0 });
    expect(wheelWork({ ...view, index: 4 }, 1, 7, 30)).toEqual({ index: 4, detailTop: 0 });
    expect(wheelWork(view, 1, 8, 30)).toEqual({ index: 1, detailTop: 1 });
    expect(wheelWork(view, -1, 20, 30)).toEqual({ index: 1, detailTop: 0 });
    expect(wheelWork({ ...view, detailTop: 21 }, 1, 20, 30)).toEqual({ index: 1, detailTop: 21 });
    expect(wheelWork({ ...view, detailTop: 60 }, -1, 20, 30)).toEqual({ index: 1, detailTop: 21 });
  });

  test("an agent marked running whose process is gone counts as last used when its log was last written; without a log, when it started", () => {
    const rows = agentRows(listed([
      run("died", { state: "running", startedAt: "2026-12-06T08:00:00.000Z" }),
      run("ended", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "2026-12-09T10:00:00.000Z" }),
      run("no-log", { state: "running", startedAt: "2026-12-08T09:00:00.000Z" }),
      run("live-one", { state: "running", startedAt: "2026-12-07T13:30:00.000Z" }),
    ], { died: Date.parse("2026-12-09T11:00:00.000Z"), "live-one": Date.parse("2026-12-09T12:00:00.000Z") }), clock("2026-12-09T12:30:00.000Z", 0));
    expect(names(rows)).toEqual(["Active", "live-one", "Today", "died", "ended", "Yesterday", "no-log"]);
    expect(["live-one", "died", "no-log"].map(id => info(rows, id))).toEqual(["Mon 7 Dec 13:30 · worker · -", "11:00 · worker · -", "09:00 · worker · -"]);
  });

  test("a date that cannot be read never makes a 1970 heading: the row goes under its start date, or last under Earlier when that cannot be read either", () => {
    const rows = agentRows(listed([
      run("bad-all", { startedAt: "", endedAt: "garbage" }),
      run("ok", { startedAt: "2026-12-08T09:00:00.000Z", endedAt: "2026-12-08T10:00:00.000Z" }),
      run("bad-end", { startedAt: "2026-12-09T09:00:00.000Z", endedAt: "not a date" }),
      run("live-bad", { state: "running", startedAt: "soon" }),
    ]), clock("2026-12-09T12:30:00.000Z", 0));
    expect(names(rows)).toEqual(["Active", "live-bad", "Today", "bad-end", "Yesterday", "ok", "Earlier", "bad-all"]);
    expect(["live-bad", "bad-end", "bad-all"].map(id => info(rows, id))).toEqual(["worker · -", "09:00 · worker · -", "worker · -"]);
    expect(rows.map(shown => `${shown.name} ${shown.info}`).join("\n")).not.toContain("1970");
  });

  test("at 80 columns the time still shows, with its day for an active agent started earlier, whatever the model note", () => {
    const model = { model: "claude-opus-5-5", effort: "high", lastTool: "bash" };
    const rows = agentRows(listed([
      run("live-a", { state: "running", startedAt: "2026-12-09T15:30:00.000Z", ...model }),
      run("live-b", { state: "running", startedAt: "2026-12-08T14:30:00.000Z", ...model }),
      run("live-c", { state: "running", startedAt: "2026-12-07T13:30:00.000Z", ...model }),
      run("done", { startedAt: "2026-12-09T11:00:00.000Z", endedAt: "2026-12-09T12:00:00.000Z", ...model }),
    ]), clock("2026-12-09T16:00:00.000Z", 0));
    const shown = renderWork({ tabs: [], active: 0, rows, index: 1, top: 0, pick: null, details: [], detailTop: 0, status: "", error: null }, 80, 24).map(line => Bun.stripANSI(line));
    expect(shown.slice(3, 9).map(line => line.slice(56, 73).trim())).toEqual(["", "15:30 · worker ·", "Yesterday 14:30 ·", "Mon 7 Dec 13:30 ·", "", "12:00 · worker ·"]);
    expect(shown.slice(3, 9).every(line => line.length <= 80)).toBe(true);
  });

  test("a long list takes up to half the screen and leaves the details nine lines, a short one takes only its rows; the window leaves two rows of context below and above the selection and moves only when it must", () => {
    const plainRows = Array.from({ length: 30 }, (_, i) => row(`p${i}`));
    const few = table(plainRows.slice(0, 4), 0, 0);
    expect(few.length).toBe(24);
    expect(few.slice(3, 8)).toEqual(["› p0", "p1", "p2", "p3", "── p0 ──────────"]);
    expect(few.at(-1)).toBe("status");
    const first = table(plainRows, 0, 0);
    expect(first.slice(3, 14)).toEqual(["› p0", ...Array.from({ length: 9 }, (_, i) => `p${i + 1}`), "── p0 ──────────"]);
    expect(first.slice(14)).toEqual(["Log", ...Array.from({ length: 8 }, (_, i) => `line ${i}`), "status"]);
    const wide = table(plainRows, 0, 0, 100, 30);
    expect(wide.slice(3, 19)).toEqual(["› p0", ...Array.from({ length: 14 }, (_, i) => `p${i + 1}`), "── p0 ──────────"]);
    expect(wide.slice(19)).toEqual(["Log", ...Array.from({ length: 9 }, (_, i) => `line ${i}`), "status"]);
    const split = (height: number): number[] => {
      const shown = table(plainRows, 0, 0, 80, height), rule = shown.findIndex(line => line.startsWith("── "));
      return [rule - 3, shown.length - rule - 2];
    };
    expect([16, 24, 30, 50].map(split)).toEqual([[5, 6], [10, 9], [15, 10], [25, 20]]);

    const walk = (from: number, path: number[]): number[] => path.reduce<number[]>((tops, index) => [...tops, workTop({ rows: plainRows, index, top: tops.at(-1) ?? from }, 24)], []);
    expect(walk(0, [1, 5, 7, 8, 9, 15])).toEqual([0, 0, 0, 1, 2, 8]);
    expect(table(plainRows, 15, 8).slice(3, 13)).toEqual(["p8", "p9", "p10", "p11", "p12", "p13", "p14", "› p15", "p16", "p17"]);
    expect(walk(8, [14, 11, 10, 9, 1, 0])).toEqual([8, 8, 8, 7, 0, 0]);
    expect(walk(8, [27, 28, 29])).toEqual([20, 20, 20]);
    expect(table(plainRows, 29, 20).slice(11, 13)).toEqual(["p28", "› p29"]);
    expect(workTop({ rows: plainRows.slice(0, 4), index: 3, top: 9 }, 24)).toBe(0);
  });

  test("the heading of the group at the top of the window stays as the first table line once its own row has scrolled out, until the next heading reaches it", () => {
    const group = (name: string, short: string, count: number): Row[] => [groupHeading(name), ...Array.from({ length: count }, (_, i) => row(`${short}${i + 1}`))];
    const rows = [...group("Active", "a", 3), ...group("Today", "t", 6), ...group("Yesterday", "y", 6), ...group("Mon 7 Dec", "m", 6)];
    expect(table(rows, 1, 0).slice(3, 13)).toEqual(["Active", "› a1", "a2", "a3", "Today", "t1", "t2", "t3", "t4", "t5"]);
    expect(workTop({ rows, index: 8, top: 0 }, 24)).toBe(1);
    expect(table(rows, 8, 1).slice(3, 13)).toEqual(["Active", "a2", "a3", "Today", "t1", "t2", "t3", "› t4", "t5", "t6"]);
    expect(workTop({ rows, index: 17, top: 1 }, 24)).toBe(10);
    expect(table(rows, 17, 10).slice(3, 13)).toEqual(["t6", "Yesterday", "y1", "y2", "y3", "y4", "y5", "› y6", "Mon 7 Dec", "m1"]);
    expect(workTop({ rows, index: 21, top: 10 }, 24)).toBe(14);
    expect(table(rows, 21, 14).slice(3, 13)).toEqual(["Yesterday", "y4", "y5", "y6", "Mon 7 Dec", "m1", "m2", "› m3", "m4", "m5"]);
    expect(workTop({ rows, index: 13, top: 14 }, 24)).toBe(11);
    expect(table(rows, 13, 11).slice(3, 6)).toEqual(["Yesterday", "y1", "› y2"]);
    expect(workTop({ rows, index: 24, top: 14 }, 24)).toBe(15);
    expect(table(rows, 24, 15).slice(3, 13)).toEqual(["Yesterday", "y5", "y6", "Mon 7 Dec", "m1", "m2", "m3", "m4", "m5", "› m6"]);
    expect(workTop({ rows, index: 21, top: 0 }, 30)).toBe(9);
    expect(table(rows, 21, 9, 100, 30).slice(3, 20)).toEqual(["Today", "t6", "Yesterday", "y1", "y2", "y3", "y4", "y5", "y6", "Mon 7 Dec", "m1", "m2", "› m3", "m4", "m5", "── m3 ──────────", "Log"]);
  });
});

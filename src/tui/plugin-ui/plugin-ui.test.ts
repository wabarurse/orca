import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { BUILD_ID, loadConfig, paths, saveConfig, type Result } from "../../config";
import type { RegistryPlugin } from "../../core/host/plugin";
import { createConversation, type Conversation } from "../../core/conversations";
import { drainEvents } from "../../core/events";
import { stopHost } from "../../core/host/client";
import { hostRegistry, runPluginCommand, tabRows } from "../../core/host/remote";
import { assemble } from "../../core/plugins/assemble";
import { pluginHash, registerBuiltins } from "../../core/plugins/loader";
import { openTranscript } from "../../core/transcript";
import { setBubblePlugin, ensureBubble } from "../../core/bubbles";
import { tempHome } from "../../test/home";
import { App } from "../app";
import type { Key, screens, Terminal } from "../components";
import { Display } from "../otui/display";
import { BoxRenderable, TextAttributes, TextRenderable } from "@opentui/core";
import { parseManifest } from "../../core/host/manifest";
import { z } from "zod";
import { userTool } from "../../core/host/user-tool";
import type { BoxComponent, TabComponent, TabProps } from "./api";
import { faultPlugin, watchUiFolder } from "./faults";
import { approvedUi, bundleUi, UI_KEEP_MS } from "./load";
import { MountedTab, uiTheme } from "./mount";
import { ChatComponents, keepNewest, MEMO_LINKS } from "./components";
import { Strikes } from "./inline";
import type { BlockEntry } from "../../core/types";
import { drawBoxForTest, fakeActions, openTabForTest, type TabProbe } from "./testing";

const FIXTURE = resolve(import.meta.dir, "../../test/plugins/example-host");

async function install(ui: string | null, manifest: (json: string) => string = json => json): Promise<string> {
  const dest = join(paths.plugins, "example-host");
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(paths.plugins, { recursive: true });
  cpSync(FIXTURE, dest, { recursive: true });
  if (ui !== null) writeFileSync(join(dest, "ui.ts"), ui);
  writeFileSync(join(dest, "plugin.json"), manifest(readFileSync(join(dest, "plugin.json"), "utf8")));
  await saveConfig({ plugins: ["example-host"], approved: [`example-host@${await pluginHash(dest)}`] });
  return dest;
}

async function screen(cols: number, rows: number) {
  const setup = await createTestRenderer({ width: cols, height: rows });
  const keys: ((key: Key) => void)[] = [];
  const resized: (() => void)[] = [];
  const acted: ((action: screens.ScreenAction) => void)[] = [];
  const display = new Display(setup.renderer, action => { for (const cb of acted) cb(action); }, key => { for (const cb of keys) cb(key); }, () => 0);
  const terminal: Terminal = { cols, rows, write() {}, onKey: cb => { keys.push(cb); }, onResize: cb => { resized.push(cb); }, open() {}, close() {}, eraseOnExit() {},
    show: shown => { display.show(shown); }, scroll: by => { display.scroll(by); }, onAction: cb => { acted.push(cb); }, selection: () => "", signal: () => true, answersStatus: () => false, handOver: async () => 0 };
  const frame = async (): Promise<string> => { await setup.renderOnce(); return setup.captureCharFrame().split("\n").map(line => line.trimEnd()).join("\n"); };
  const until = async (wanted: string, ms = 4000): Promise<string> => {
    let shown = await frame();
    for (let waited = 0; waited < ms && !shown.includes(wanted); waited += 25) { await Bun.sleep(25); shown = await frame(); }
    return shown;
  };
  const press = async (...list: Key[]): Promise<void> => { for (const key of list) { for (const cb of keys) cb(key); await Bun.sleep(30); } };
  const resize = (width: number, height: number): void => { setup.resize(width, height); terminal.cols = width; terminal.rows = height; for (const cb of resized) cb(); };
  return { setup, terminal, frame, until, press, resize, mouse: setup.mockMouse };
}

async function chat(existing: Conversation | null = null, cols = 70, rows = 26) {
  const conversation = existing ?? await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-chat-")), "ui");
  const dir = conversation.directory;
  const s = await screen(cols, rows);
  const opened: string[] = [];
  const app = new App({ terminal: s.terminal, directory: dir, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "none" }),
    copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "none" }), openUrl: async url => { opened.push(url); return { ok: true, data: null }; }, open: async () => {},
    stopAgents: async () => [], exit: () => {}, conversation: conversation.id, newTab: async () => ({ ok: false, error: "no" }), tab: null, missingAccount: async () => null });
  await app.start();
  const note = async (text: string): Promise<void> => {
    expect((await runPluginCommand(conversation.id, "example-host", "add", text, async () => null)).ok).toBe(true);
    await drainEvents(conversation.id, openTranscript(paths.transcript(conversation.id, "orchestrator")));
    await app.refresh();
  };
  const close = async (): Promise<void> => { app.stop(); await stopHost(conversation.id); await s.setup.dispose(); };
  return { ...s, app, conversation, note, close, opened };
}

type Poke = "key throws" | "key slow" | "resize throws" | "refresh slow";

const spin = (ms: number): void => { const end = performance.now() + ms; while (performance.now() < end) Math.sqrt(end); };

function faultyTab(what: Poke): TabComponent {
  const act = (on: string): void => {
    if (!what.startsWith(on)) return;
    if (what.endsWith("throws")) throw new Error(`${what} boom`);
    spin(300);
  };
  return ({ ctx, width, height }) => ({ node: new BoxRenderable(ctx, { width, height }), hint: "", key: () => { act("key"); return true; },
    resize: () => { act("resize"); }, refresh: () => { act("refresh"); }, dispose: null });
}

async function poke(probe: TabProbe, what: Poke): Promise<void> {
  switch (what) {
    case "key throws": case "key slow": expect(await probe.press("char", "x")).toBe(false); return;
    case "resize throws": await probe.resize(40, 6).catch(() => ""); return;
    case "refresh slow": probe.refresh(); return;
  }
}

function guard(name: string, text: string, answer: string): void {
  const dir = join(paths.plugins, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name, description: name, main: "main.ts", contributes: { hooks: [{ event: "core/tool.before", tools: ["note"], roles: null }] } }));
  writeFileSync(join(dir, "main.ts"), `export const activate = async host => { host.on("core/tool.before", async ({ input }) => input.text === ${JSON.stringify(text)} ? ${answer} : { action: "allow" }); };\n`);
}

class Board {
  node: BoxRenderable;
  hint = "";
  resize = null;
  refresh = null;
  disposed = 0;
  constructor(ctx: TabProps["ctx"], readonly fails: boolean) { this.node = new BoxRenderable(ctx, { width: 30, height: 6 }); }
  key(): boolean { return false; }
  dispose(): void { this.disposed += 1; if (this.fails) throw new Error("dispose boom"); }
}

async function examplePlugin(conversation: string): Promise<RegistryPlugin> {
  const registry = await hostRegistry(conversation);
  if (!registry.ok) throw new Error(registry.error);
  const found = registry.data.plugins.find(p => p.name === "example-host");
  if (found === undefined) throw new Error("no example-host");
  return found;
}

async function bundleOf(conversation: string): Promise<Result<string>> {
  const plugin = await examplePlugin(conversation);
  const path = await approvedUi(plugin);
  return path.ok ? bundleUi(plugin, path.data) : path;
}

const noteAs = async (conversation: Conversation, text: string, signal: AbortSignal): Promise<Result<string>> =>
  userTool({ conversation: conversation.id, plugin: await examplePlugin(conversation.id), tool: "note", input: { action: "add", text }, cwd: conversation.directory, confirm: async () => true, signal });

const entry = (uuid: string): BlockEntry => ({ type: "block", uuid, parent: null, ts: "", id: uuid, plugin: "example-host", kind: "example-host/noted", title: null, data: { id: "n1", text: "t", by: "user", total: 1 }, model: null, parts: null });

async function mountOnce(components: ChatComponents, signals: AbortSignal[], ctx: TabProps["ctx"], block: BlockEntry, width: number): Promise<AbortSignal> {
  for (let waited = 0; waited < 4000 && components.custom(block, width) === null; waited += 25) await Bun.sleep(25);
  const node = components.custom(block, width)?.mount(ctx) ?? null;
  if (node === null) throw new Error("the box did not mount");
  node.destroyRecursively();
  const signal = signals.at(-1);
  if (signal === undefined) throw new Error("no signal");
  return signal;
}

async function slowGuard(): Promise<void> {
  const slow = join(paths.plugins, "guard-slow");
  mkdirSync(slow, { recursive: true });
  writeFileSync(join(slow, "plugin.json"), JSON.stringify({ name: "guard-slow", description: "slow", main: "main.ts", contributes: { hooks: [{ event: "core/tool.before", tools: ["note"], roles: null }] } }));
  writeFileSync(join(slow, "main.ts"), `export const activate = async host => { host.on("core/tool.before", async () => { await Bun.sleep(1500); return { action: "allow" }; }); };\n`);
  const config = await loadConfig();
  await saveConfig({ plugins: [...config.plugins, "guard-slow"], approved: [...config.approved, `guard-slow@${await pluginHash(slow)}`] });
}

const uiLog = (conversation: string): string => { try { return readFileSync(join(paths.logs(conversation), "ui.log"), "utf8"); } catch { return ""; } };

tempHome("plugin-ui");
afterAll(() => { registerBuiltins([]); });

describe("plugin ui boxes", () => {
  test("a box is drawn by the plugin's own component in the chat: a table and a progress bar inside the from-plugin frame, redrawn at a new width", async () => {
    registerBuiltins([]);
    await install(null);
    const c = await chat();
    await c.note("ship on friday");
    const frame = await c.until("goal");
    expect(frame).toContain("from plugin example-host · noted by user");
    expect(frame).toContain("◆ ship on friday");
    expect(frame).toMatch(/id\s+by\s+total/);
    expect(frame).toMatch(/n1\s+user\s+1/);
    expect(frame).toMatch(/goal █+░+ 1\/10/);
    expect(frame).not.toContain("notes  1");
    c.resize(36, 26);
    expect(await c.until("goal ██░")).toMatch(/goal █{2}░{16} 1\/10/);
    await c.close();
  }, 30_000);

  const broken: [string, string, string][] = [
    ["it throws", `export const components = { boxes: { "example-host/noted": () => { throw new Error("boom"); } }, tabs: {} };\n`, "threw: boom"],
    ["it is slow", `import { BoxRenderable } from "orca/ui";\nexport const components = { boxes: { "example-host/noted": ({ ctx }) => { const end = performance.now() + 120; while (performance.now() < end) { Math.sqrt(end); } return new BoxRenderable(ctx, {}); } }, tabs: {} };\n`, "took"],
    ["it returns no renderable", `export const components = { boxes: { "example-host/noted": () => "text" }, tabs: {} };\n`, "did not return an OpenTUI renderable"],
    ["ui.ts does not load", `export const components = 7;\n`, "must export components"],
  ];
  for (const [name, source, logged] of broken) {
    test(`the box falls back to its saved parts when ${name}, and the reason is logged`, async () => {
      registerBuiltins([]);
      await install(source);
      const c = await chat();
      await c.note("buy milk");
      const frame = await c.until("◆ n1  buy milk");
      expect(frame).toContain("◆ n1  buy milk");
      expect(frame).toContain("notes  1");
      for (let waited = 0; waited < 2000 && !uiLog(c.conversation.id).includes(logged); waited += 25) await Bun.sleep(25);
      expect(uiLog(c.conversation.id)).toContain(logged);
      await c.close();
    }, 30_000);
  }

  test("the saved parts show when ui.ts changed after approval or the plugin is off, and ui.ts is never imported then", async () => {
    registerBuiltins([]);
    const marker = join(mkdtempSync(join(tmpdir(), "orca-ui-marker-")), "imported");
    const dest = await install(null);
    const c = await chat();
    await hostRegistry(c.conversation.id);
    writeFileSync(join(dest, "ui.ts"), `await Bun.write(${JSON.stringify(marker)}, "x");\n${readFileSync(join(dest, "ui.ts"), "utf8")}`);
    await c.note("changed");
    expect(await c.until("◆ n1  changed")).toContain("notes  1");
    for (let waited = 0; waited < 2000 && !uiLog(c.conversation.id).includes("changed since"); waited += 25) await Bun.sleep(25);
    expect(uiLog(c.conversation.id)).toContain("changed since the plugin host loaded it");
    expect(existsSync(marker)).toBe(false);
    await c.close();

    await saveConfig({ approved: [`example-host@${await pluginHash(dest)}`] });
    const on = await chat();
    const bubble = await ensureBubble(on.conversation.id);
    if (!bubble.ok) throw new Error(bubble.error);
    await on.note("while on");
    expect(await on.until("goal")).toContain("goal");
    await on.close();
    expect((await setBubblePlugin(bubble.data.id, "example-host", "off")).ok).toBe(true);
    rmSync(marker, { force: true });
    const off = await chat(on.conversation);
    const shown = await off.until("◆ n1  while on");
    expect(shown).toContain("notes  1");
    expect(shown).not.toContain("goal");
    await off.close();
    expect(existsSync(marker)).toBe(false);
    expect((await setBubblePlugin(bubble.data.id, "example-host", "on")).ok).toBe(true);
  }, 60_000);

});

describe("plugin ui tabs", () => {
  test("a component tab is a page: it draws below the tab line, takes clicks and keys first, runs the plugin's command through the host with its confirm dialog, and is gone when the tab turns", async () => {
    registerBuiltins([]);
    await install(null);
    const c = await chat();
    await c.note("buy milk");
    await c.note("ship on friday");
    await c.press({ name: "a", ctrl: true }, { name: "char", text: "4" }, { name: "tab" });
    const page = await c.until("notes board");
    expect(page).toContain("[Board]");
    expect(page).toContain("notes board · 2 of 10");
    expect(page).toMatch(/▶ n1\s+buy milk/);
    expect(page).toContain("j/k or click move · d drop");
    const row = page.split("\n").findIndex(line => line.includes("n2   ship on friday"));
    await c.mouse.click(10, row);
    expect(await c.until("▶ n2")).toMatch(/▶ n2\s+ship on friday/);
    await c.press({ name: "char", text: "k" });
    expect(await c.until("▶ n1")).toMatch(/▶ n1\s+buy milk/);
    await c.press({ name: "char", text: "j" });
    expect(await c.until("▶ n2")).toMatch(/▶ n2\s+ship on friday/);
    await c.press({ name: "char", text: "d" });
    expect(await c.until("drop note n2?")).toContain("drop note n2?  y yes");
    await c.press({ name: "char", text: "y" });
    expect(await c.until("1 of 10")).not.toContain("ship on friday");
    expect((await tabRows(c.conversation.id, "example-host", "notes")).map(row => row.name)).toEqual(["buy milk"]);
    await c.press({ name: "tab" });
    const next = await c.until("[Agents]");
    expect(next).not.toContain("notes board");
    await c.close();
  }, 30_000);

  test("a tab's dispose runs with its view as this, and a dispose that throws is reported", async () => {
    const setup = await createTestRenderer({ width: 30, height: 6 });
    const cases: [boolean, string[]][] = [[false, []], [true, ["dispose threw: dispose boom"]]];
    for (const [fails, expected] of cases) {
      const reported: string[] = [];
      const views: Board[] = [];
      const tab = new MountedTab("t", "test", ({ ctx }) => { const view = new Board(ctx, fails); views.push(view); return view; }, { theme: uiTheme(), actions: fakeActions().actions, plugin: { name: "test", conversation: "c", directory: "/tmp" } }, error => { reported.push(error); }, new AbortController());
      expect(tab.mount(setup.renderer, 30, 6)).not.toBeNull();
      tab.dispose();
      expect([views.map(view => view.disposed), reported]).toEqual([[1], expected]);
    }
    await setup.dispose();
  });

  test("a tab whose key, refresh or resize throws or is slow falls back, and a box's dispose runs when the box goes", async () => {
    const cases: [Poke, string][] = [["key throws", "key threw: key throws boom"], ["key slow", "key took"], ["resize throws", "resize threw"], ["refresh slow", "refresh took"]];
    for (const [what, failed] of cases) {
      const probe = await openTabForTest(faultyTab(what), 30, 6, fakeActions().actions);
      await poke(probe, what);
      expect(probe.failed() ?? "").toContain(failed);
      await probe.close();
    }
    let disposed = 0;
    const box: BoxComponent<null> = ({ ctx }) => ({ node: new TextRenderable(ctx, { content: "live" }), dispose: () => { disposed += 1; } });
    expect(await drawBoxForTest(box, null, 20, fakeActions().actions)).toContain("live");
    expect(disposed).toBe(1);
  });

  test("boxes share one time budget per frame: past it the rest show their saved parts and the reason is logged once", async () => {
    registerBuiltins([]);
    await install(`import { TextRenderable } from "orca/ui";\nexport const components = { boxes: { "example-host/noted": ({ ctx, data }) => { const end = performance.now() + 40; while (performance.now() < end) Math.sqrt(end); return new TextRenderable(ctx, { content: "drawn " + data.id }); } }, tabs: {} };\n`);
    const seeded = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-budget-")), "budget");
    for (const text of ["a", "b", "c", "d", "e"]) await runPluginCommand(seeded.id, "example-host", "add", text, async () => null);
    await drainEvents(seeded.id, openTranscript(paths.transcript(seeded.id, "orchestrator")));
    await stopHost(seeded.id);
    const c = await chat(seeded, 70, 60);
    await c.app.refresh();
    const frame = await c.until("drawn n1");
    expect(frame).toContain("drawn n1");
    expect(frame).toContain("drawn n3");
    expect(frame).toContain("notes  5");
    for (let waited = 0; waited < 2000 && !uiLog(c.conversation.id).includes("boxes took over"); waited += 25) await Bun.sleep(25);
    expect(uiLog(c.conversation.id).match(/boxes took over 100 ms/g)?.length).toBe(1);
    await c.close();
  }, 30_000);

});

const REPLY = "see [n1](note:n1) now\n\n- also [the first note](note:n1)\n\n`[n9](note:n9)` stays code, [elsewhere](zz:far) is no plugin's";

type Chat = Awaited<ReturnType<typeof chat>>;

async function replied(c: Chat, noted = true): Promise<(wanted: string) => Promise<string>> {
  if (noted) await c.note("buy milk");
  await openTranscript(paths.transcript(c.conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: REPLY } });
  await c.app.refresh();
  return async wanted => {
    let shown = "";
    for (let waited = 0; waited < 4000 && !shown.includes(wanted); waited += 25) { shown = (await c.frame()).replaceAll("\u00a0", " "); await Bun.sleep(25); }
    return shown;
  };
}

const underlined = (c: Chat): string[] => c.setup.captureSpans().lines.flatMap(line => line.spans)
  .filter(span => (span.attributes & TextAttributes.UNDERLINE) !== 0).map(span => span.text.replaceAll("\u00a0", " ").trim()).filter(text => text !== "");

const notUnderlined = (c: Chat, texts: string[]): string[] => { const shown = underlined(c); return texts.filter(text => !shown.includes(text)); };

async function fallsBack(source: string, logged: string): Promise<void> {
  registerBuiltins([]);
  await install(source);
  const c = await chat();
  const until = await replied(c);
  for (let waited = 0; waited < 2000 && !uiLog(c.conversation.id).includes(logged); waited += 25) await Bun.sleep(25);
  expect(uiLog(c.conversation.id)).toContain(logged);
  const frame = await until("see n1 now");
  expect(frame).toContain("- also the first note");
  expect(frame).not.toMatch(/◆ (n1 now|the first)/);
  expect(notUnderlined(c, ["n1", "the first note"])).toEqual([]);
  const lines = frame.split("\n");
  const y = lines.findIndex(line => line.includes("see n1"));
  await c.mouse.click((lines[y] ?? "").indexOf("n1 now"), y);
  expect(await c.frame()).not.toContain("n1: buy milk");
  await c.close();
}

const outAfter = (adds: number[], at: number): boolean => {
  const clock = { now: 0 };
  const strikes = new Strikes(() => clock.now);
  for (const time of adds) { clock.now = time; strikes.add("slot"); }
  clock.now = at;
  return strikes.out("slot");
};

const answers = (schemes: string[], problem: string | null): boolean => {
  const parsed = parseManifest({ name: "p", description: "d", ui: "ui.ts", contributes: { schemes } }, "p");
  return parsed.ok ? problem === null : problem !== null && parsed.error.includes(problem);
};

const savedReplies = (id: string): unknown[] => openTranscript(paths.transcript(id, "orchestrator")).all()
  .flatMap(entry => entry.type === "message" && entry.message.role === "assistant" ? [entry.message.content] : []);

async function strikesAgeOut(): Promise<void> {
  registerBuiltins([]);
  await install(`import { fg } from "orca/ui";\nexport const components = { boxes: {}, tabs: {}, inline: { note: ({ label, theme }) => { const end = performance.now() + 15; while (performance.now() < end) { Math.sqrt(end); } return { spans: [fg(theme.accent)("◆"), label], onClick: null, onHover: null }; } } };\n`);
  const c = await chat(null, 70, 60);
  const reply = Array.from({ length: 40 }, (_, i) => `- [l${String(i)}](note:${String(i)})`).join("\n");
  await openTranscript(paths.transcript(c.conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: reply } });
  await c.app.refresh();
  const drawn = (frame: string): number => Array.from({ length: 40 }, (_, i) => frame.includes(`◆l${String(i)}`)).filter(Boolean).length;
  for (let waited = 0; waited < 1000 && !uiLog(c.conversation.id).includes("times within a minute"); waited += 25) { await c.frame(); await Bun.sleep(25); }
  for (let poll = 0; poll < 3; poll++) { await c.app.refresh(); await c.frame(); }
  expect(drawn(await c.frame())).toBeLessThan(40);
  setSystemTime(new Date(Date.now() + 61_000));
  try {
    let frame = "";
    for (let waited = 0; waited < 4000 && drawn(frame) < 40; waited += 50) { await c.app.refresh(); frame = await c.frame(); await Bun.sleep(50); }
    expect(drawn(frame)).toBe(40);
  } finally { setSystemTime(); }
  await c.close();
}

describe("plugin inline links", () => {
  test("a reply's markdown link whose scheme a plugin claims is drawn by its ui.ts inline component, in a list too; a click runs its action; code and unclaimed schemes show text; the saved reply never changes", async () => {
    registerBuiltins([]);
    await install(null);
    const c = await chat();
    const until = await replied(c);
    const frame = await until("see ◆ n1 now");
    expect(frame).toContain("- also ◆ the first note");
    expect(frame).toContain("[n9](note:n9) stays code, elsewhere (zz:far) is no plugin's");
    expect(notUnderlined(c, ["n1", "the first note"])).toEqual([]);
    const lines = frame.split("\n");
    const y = lines.findIndex(line => line.includes("see ◆ n1"));
    await c.mouse.moveTo((lines[y] ?? "").indexOf("n1 now"), y);
    expect(await until("example-host: click to show note n1")).toContain("example-host: click to show note n1");
    await c.mouse.click((lines[y] ?? "").indexOf("n1 now"), y);
    expect(await until("example-host: n1: buy milk")).toContain("example-host: n1: buy milk");
    const far = lines.findIndex(line => line.includes("elsewhere"));
    await c.mouse.click((lines[far] ?? "").indexOf("elsewhere"), far);
    expect(await c.frame()).not.toContain("not opened");
    expect(c.opened).toEqual([]);
    expect(savedReplies(c.conversation.id)).toContain(REPLY);
    await c.close();
  }, 30_000);

  const broken: [string, string, string][] = [
    ["it throws", `export const components = { boxes: {}, tabs: {}, inline: { note: () => { throw new Error("boom"); } } };\n`, "inline note threw: boom"],
    ["it is slow", `export const components = { boxes: {}, tabs: {}, inline: { note: ({ label }) => { const end = performance.now() + 60; while (performance.now() < end) { Math.sqrt(end); } return { spans: [label], onClick: null, onHover: null }; } } };\n`, "inline note took"],
    ["it returns no view", `export const components = { boxes: {}, tabs: {}, inline: { note: () => "text" } };\n`, "did not return an inline view"],
    ["ui.ts has no inline component for the scheme", `export const components = { boxes: {}, tabs: {}, inline: { other: () => ({ spans: ["x"], onClick: null, onHover: null }) } };\n`, "scheme note has no components.inline.note"],
  ];
  for (const [name, source, logged] of broken) {
    test(`the link shows its label, dim and underlined with no action, when ${name}, and the reason is logged`, () => fallsBack(source, logged), 30_000);
  }

  test("a link of a plugin whose ui.ts changed since approval shows its label; once the plugin is off it is a plain link with its destination; ui.ts is never imported", async () => {
    registerBuiltins([]);
    const marker = join(mkdtempSync(join(tmpdir(), "orca-inline-marker-")), "imported");
    const dest = await install(null);
    const c = await chat();
    await hostRegistry(c.conversation.id);
    writeFileSync(join(dest, "ui.ts"), `await Bun.write(${JSON.stringify(marker)}, "x");\n${readFileSync(join(dest, "ui.ts"), "utf8")}`);
    expect(await (await replied(c))("see n1 now")).not.toContain("see ◆");
    await c.close();
    await saveConfig({ approved: [`example-host@${await pluginHash(dest)}`] });
    const bubble = await ensureBubble(c.conversation.id);
    if (!bubble.ok) throw new Error(bubble.error);
    expect((await setBubblePlugin(bubble.data.id, "example-host", "off")).ok).toBe(true);
    const off = await chat(c.conversation);
    expect(await (await replied(off, false))("see n1 (note:n1) now")).toContain("- also the first note (note:n1)");
    await off.close();
    expect(existsSync(marker)).toBe(false);
    expect((await setBubblePlugin(bubble.data.id, "example-host", "on")).ok).toBe(true);
  }, 30_000);

  test("with no plugins at all, links of any other scheme render as before: the label and its destination", async () => {
    registerBuiltins([]);
    await saveConfig({ plugins: [], approved: [] });
    rmSync(join(paths.plugins, "example-host"), { recursive: true, force: true });
    const c = await chat(null, 140, 20);
    const reply = "a [the server](localhost:3000) b [ftp](ftp://host/x) c [call](tel:+123) d [app](app.ts:42) e [n1](note:n1) f";
    await openTranscript(paths.transcript(c.conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: reply } });
    await c.app.refresh();
    expect(await c.until("e n1 (note:n1) f")).toContain("a the server (localhost:3000) b ftp (ftp://host/x) c call (tel:+123) d app (app.ts:42) e n1 (note:n1) f");
    await c.close();
  }, 30_000);

  test("one slow render shows the label once, and the link is drawn again on a later frame without a resize", async () => {
    registerBuiltins([]);
    await install(`import { fg } from "orca/ui";\nlet calls = 0;\nexport const components = { boxes: {}, tabs: {}, inline: { note: ({ label, theme }) => { calls += 1; if (calls === 1) { const end = performance.now() + 60; while (performance.now() < end) { Math.sqrt(end); } } return { spans: [fg(theme.accent)("◆ "), label], onClick: null, onHover: null }; } } };\n`);
    const c = await chat();
    const until = await replied(c);
    const started = performance.now();
    expect(await until("see ◆ n1 now")).toContain("- also ◆ the first note");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(uiLog(c.conversation.id)).not.toContain("times within a minute");
    await c.close();
  }, 30_000);

  test("links cheap one by one but over the frame budget together draw over a few frames, then stop calling the component; boxes are not remounted", async () => {
    registerBuiltins([]);
    await install(`import { fg, TextRenderable } from "orca/ui";\nconst count = (key) => { globalThis[key] = (globalThis[key] ?? 0) + 1; };\nexport const components = { boxes: { "example-host/noted": ({ ctx, data }) => { count("__boxCalls"); return new TextRenderable(ctx, { content: "box " + data.id }); } }, tabs: {}, inline: { note: ({ label, theme }) => { count("__inlineCalls"); const end = performance.now() + 15; while (performance.now() < end) { Math.sqrt(end); } return { spans: [fg(theme.accent)("◆"), label], onClick: null, onHover: null }; } } };\n`);
    const c = await chat(null, 70, 40);
    await c.note("buy milk");
    const reply = Array.from({ length: 12 }, (_, i) => `- [l${String(i)}](note:${String(i)})`).join("\n");
    await openTranscript(paths.transcript(c.conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: reply } });
    await c.app.refresh();
    const calls = (key: string): number => { const n: unknown = Reflect.get(globalThis, key); return typeof n === "number" ? n : 0; };
    let frame = "";
    for (let waited = 0; waited < 4000 && !frame.includes("◆l11"); waited += 25) { frame = await c.frame(); await Bun.sleep(25); }
    expect(Array.from({ length: 12 }, (_, i) => frame.includes(`◆l${String(i)}`))).toEqual(Array.from({ length: 12 }, () => true));
    const [inline, boxes] = [calls("__inlineCalls"), calls("__boxCalls")];
    expect(inline).toBeLessThanOrEqual(24);
    for (let poll = 0; poll < 4; poll++) { await c.app.refresh(); await c.frame(); await Bun.sleep(100); }
    expect([calls("__inlineCalls"), calls("__boxCalls")]).toEqual([inline, boxes]);
    await c.close();
  }, 30_000);

  test("links still labels after their scheme struck out are drawn once the strikes age out", strikesAgeOut, 30_000);

  test("the drawn-link and click-handler maps keep the newest entries up to their cap", () => {
    const map = new Map<string, number>();
    for (let i = 0; i < MEMO_LINKS + 5; i++) keepNewest(map, `k${String(i)}`, i);
    keepNewest(map, "k10", -1);
    expect([map.size, map.has("k4"), map.has("k5"), map.get("k10"), [...map.keys()].at(-1)]).toEqual([MEMO_LINKS, false, true, -1, "k10"]);
  });

  test("a scheme goes to labels only after 3 overruns within a minute, and comes back as they age out", () => {
    const cases: [number[], number, boolean][] = [
      [[0], 1, false],
      [[0, 1_000], 2_000, false],
      [[0, 1_000, 2_000], 3_000, true],
      [[0, 1_000, 2_000], 59_000, true],
      [[0, 1_000, 2_000], 60_500, false],
      [[0, 30_000, 70_000], 71_000, false],
      [[0, 30_000, 70_000, 80_000], 81_000, true],
    ];
    expect(cases.map(([adds, at]) => outAfter(adds, at))).toEqual(cases.map(([, , out]) => out));
  });

  test("plugin.json schemes: a built-in or repeated scheme is refused, a valid one is kept", () => {
    const cases: [string[], string | null][] = [
      [["note", "crsr"], null],
      [["https"], "scheme https is built in and cannot be claimed"],
      [["mailto"], "scheme mailto is built in and cannot be claimed"],
      [["note", "note"], "scheme note is declared twice"],
      [["n"], "schemes.0"],
      [["Note"], "schemes.0"],
    ];
    expect(cases.filter(([schemes, problem]) => !answers(schemes, problem))).toEqual([]);
  });
});

describe("what plugin ui never breaks", () => {
  test("headless paths never import ui.ts, and a ui entry leaves the prompt and the tool descriptions as they were", async () => {
    registerBuiltins([]);
    const marker = join(mkdtempSync(join(tmpdir(), "orca-ui-headless-")), "imported");
    const shape = async (ui: boolean): Promise<string> => {
      await install(`await Bun.write(${JSON.stringify(marker)}, "x");\n${readFileSync(join(FIXTURE, "ui.ts"), "utf8")}`, json => ui ? json : json.replace(`"ui": "ui.ts",\n`, ""));
      const dir = mkdtempSync(join(tmpdir(), "orca-ui-headless-dir-"));
      const conversation = await createConversation(dir, "headless");
      const shaped = await assemble({ conversation: conversation.id, agent: "orchestrator", bundle: "orchestrator", branch: null, cwd: dir, directory: dir, trusted: false });
      if (!shaped.ok) throw new Error(shaped.error);
      expect((await runPluginCommand(conversation.id, "example-host", "add", "hi", async () => null)).ok).toBe(true);
      await drainEvents(conversation.id, openTranscript(paths.transcript(conversation.id, "orchestrator")));
      expect(await tabRows(conversation.id, "example-host", "board")).toMatchObject([{ name: "hi" }]);
      await stopHost(conversation.id);
      return JSON.stringify([shaped.data.system, shaped.data.tools.map(tool => tool.spec)]);
    };
    const withUi = await shape(true);
    const without = await shape(false);
    expect(withUi).toBe(without);
    expect(existsSync(marker)).toBe(false);
    expect((await loadConfig()).plugins).toEqual(["example-host"]);
  }, 60_000);

  test("a tool run from ui.ts goes through every plugin's tool.before like an agent's call: a block refuses it, an ask needs the user's yes, and a span is recorded", async () => {
    registerBuiltins([]);
    await install(null);
    guard("guard-block", "secret", `{ action: "block", reason: "no secrets" }`);
    guard("guard-ask", "ask me", `{ action: "ask", question: "note it?" }`);
    const config = await loadConfig();
    await saveConfig({ plugins: [...config.plugins, "guard-block", "guard-ask"], approved: [...config.approved, `guard-block@${await pluginHash(join(paths.plugins, "guard-block"))}`, `guard-ask@${await pluginHash(join(paths.plugins, "guard-ask"))}`] });
    const conversation = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-tool-")), "tool");
    const registry = await hostRegistry(conversation.id);
    if (!registry.ok) throw new Error(registry.error);
    const plugin = registry.data.plugins.find(p => p.name === "example-host");
    if (plugin === undefined) throw new Error("no example-host");
    const asked: string[] = [];
    const run = (text: string, yes: boolean) => userTool({ conversation: conversation.id, plugin, tool: "note", input: { action: "add", text }, cwd: conversation.directory, confirm: async question => { asked.push(question); return yes; }, signal: new AbortController().signal });
    expect(await run("secret", true)).toEqual({ ok: false, error: "blocked by plugin guard-block: no secrets" });
    const declined = await run("ask me", false);
    expect(declined.ok ? "" : declined.error).toContain("the user declined (plugin guard-ask asked: note it?)");
    expect(await run("ask me", true)).toEqual({ ok: true, data: "noted n1" });
    expect(await run("plain", false)).toEqual({ ok: true, data: "noted n2" });
    expect(asked).toEqual(["guard-ask: note it?", "guard-ask: note it?"]);
    expect((await tabRows(conversation.id, "example-host", "notes")).map(row => row.name)).toEqual(["ask me", "plain"]);
    const spans = readFileSync(paths.spans(conversation.id), "utf8").trim().split("\n").map(line => z.object({ agent: z.string(), kind: z.string(), label: z.string() }).parse(JSON.parse(line)));
    expect(spans.filter(span => span.kind === "tool").map(span => [span.agent, span.label])).toEqual(Array.from({ length: 4 }, () => ["user", "note: add"]));
    await stopHost(conversation.id);
    await saveConfig({ plugins: ["example-host"] });
  }, 60_000);

});

describe("what a ui's tools and bundles may do", () => {
  test("a tool run from ui.ts is refused when its roles leave out the user's or its plugin was turned off, and is cancelled by its signal", async () => {
    registerBuiltins([]);
    await install(null, json => json.replace(`"roles": ["orchestrator", "worker"]`, `"roles": ["worker"]`));
    const conversation = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-tool-limits-")), "limits");
    expect(await noteAs(conversation, "x", new AbortController().signal)).toEqual({ ok: false, error: "note was not run: plugin example-host offers it to worker only, and the user acts as orchestrator" });
    await stopHost(conversation.id);
    await install(null);
    await slowGuard();
    expect(await noteAs(conversation, "late", AbortSignal.timeout(300))).toEqual({ ok: false, error: "note was cancelled" });
    const bubble = await ensureBubble(conversation.id);
    if (!bubble.ok) throw new Error(bubble.error);
    expect((await setBubblePlugin(bubble.data.id, "example-host", "off")).ok).toBe(true);
    expect(await noteAs(conversation, "off", new AbortController().signal)).toEqual({ ok: false, error: "note was not run: plugin example-host is not enabled in this chat" });
    expect((await setBubblePlugin(bubble.data.id, "example-host", "on")).ok).toBe(true);
    await Bun.sleep(1600);
    expect((await tabRows(conversation.id, "example-host", "notes")).map(row => row.name)).toEqual([]);
    await stopHost(conversation.id);
    await saveConfig({ plugins: ["example-host"] });
  }, 60_000);

  test("Esc in the chat stops a tool a box started, and the box hears it was cancelled", async () => {
    registerBuiltins([]);
    await install(`import { TextRenderable } from "orca/ui";\nlet asked = false;\nexport const components = { boxes: { "example-host/noted": ({ ctx, actions }) => {\n  if (!asked) { asked = true; void actions.tool("note", { action: "add", text: "from box" }).then(r => { actions.note(r.ok ? r.data : r.error); }); }\n  return new TextRenderable(ctx, { content: "box drawn" });\n} }, tabs: {} };\n`);
    await slowGuard();
    const c = await chat();
    await c.note("first");
    expect(await c.until("box drawn")).toContain("box drawn");
    await c.press({ name: "escape" });
    expect(await c.until("example-host: note was cancelled")).toContain("example-host: note was cancelled");
    await Bun.sleep(1600);
    expect((await tabRows(c.conversation.id, "example-host", "notes")).map(row => row.name)).toEqual(["first"]);
    await c.close();
    await saveConfig({ plugins: ["example-host"] });
  }, 60_000);

  test("a resize while a box's tool runs leaves the tool running", async () => {
    registerBuiltins([]);
    await install(`import { TextRenderable } from "orca/ui";\nlet asked = false;\nexport const components = { boxes: { "example-host/noted": ({ ctx, actions }) => {\n  if (!asked) { asked = true; void actions.tool("note", { action: "add", text: "from box" }).then(r => { actions.note(r.ok ? "TOOL OK " + r.data : "TOOL " + r.error); }); }\n  return new TextRenderable(ctx, { content: "box drawn" });\n} }, tabs: {} };\n`);
    await slowGuard();
    const c = await chat();
    await c.note("first");
    expect(await c.until("box drawn")).toContain("box drawn");
    c.resize(60, 26);
    expect(await c.until("TOOL", 6000)).toContain("example-host: TOOL OK noted n2");
    await c.close();
    await saveConfig({ plugins: ["example-host"] });
  }, 60_000);

});

async function clickedLink(): Promise<Chat> {
  registerBuiltins([]);
  await install(`export const components = { boxes: {}, tabs: {}, inline: { note: ({ label }) => ({ spans: ["◆", label], onHover: null, onClick: actions => {\n  actions.note("asked");\n  void actions.tool("note", { action: "add", text: "from link" }).then(r => { actions.note(r.ok ? "TOOL OK " + r.data : "TOOL " + r.error); });\n} }) } };\n`);
  await slowGuard();
  const c = await chat();
  await openTranscript(paths.transcript(c.conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: "see [press](note:n1) now" } });
  await c.app.refresh();
  const lines = (await c.until("see ◆press now")).split("\n");
  const y = lines.findIndex(line => line.includes("see ◆press"));
  await c.mouse.click((lines[y] ?? "").indexOf("press"), y);
  expect(await c.until("example-host: asked")).toContain("example-host: asked");
  return c;
}

describe("a tool started from an inline link", () => {
  const cases: [string, (c: Chat) => Promise<void> | void, string, string[]][] = [
    ["survives a resize", c => { c.resize(60, 26); }, "example-host: TOOL OK noted n1", ["from link"]],
    ["is cancelled by Esc", c => c.press({ name: "escape" }), "example-host: TOOL note was cancelled", []],
    ["is cancelled by /clear-chat", async c => { for (const text of "/clear-chat") await c.press({ name: "char", text }); await c.press({ name: "enter" }); }, "example-host: TOOL note was cancelled", []],
  ];
  for (const [name, act, said, notes] of cases) {
    test(name, async () => {
      const c = await clickedLink();
      await act(c);
      expect(await c.until("TOOL", 6000)).toContain(said);
      await Bun.sleep(1600);
      expect((await tabRows(c.conversation.id, "example-host", "notes")).map(row => row.name)).toEqual(notes);
      await c.close();
      await saveConfig({ plugins: ["example-host"] });
    }, 60_000);
  }
});

describe("what a ui's boxes keep and how it is bundled", () => {
  test("a box keeps one tool signal per block across a resize and an evict-and-remount, aborted only when the block leaves, the plugin faults or goes, or the chat closes", async () => {
    registerBuiltins([]);
    await install(`import { TextRenderable } from "orca/ui";\nexport const components = { boxes: { "example-host/noted": ({ ctx }) => new TextRenderable(ctx, { content: "box" }) }, tabs: {} };\n`);
    const conversation = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-signals-")), "signals");
    const plugin = await examplePlugin(conversation.id);
    const signals: AbortSignal[] = [];
    const components = new ChatComponents({ conversation: conversation.id, directory: () => conversation.directory, actions: (_plugin, signal) => { signals.push(signal); return fakeActions().actions; }, changed: () => undefined, problem: () => undefined });
    components.use([plugin]);
    const setup = await createTestRenderer({ width: 80, height: 20 });
    const mounted = (block: BlockEntry, width: number): Promise<AbortSignal> => mountOnce(components, signals, setup.renderer, block, width);
    const kept = entry("b1");
    const first = await mounted(kept, 40);
    expect([await mounted(kept, 60), await mounted(kept, 60)].map(signal => signal === first)).toEqual([true, true]);
    components.keep([{ kind: "piece", key: "b1", piece: { kind: "block", block: kept } }]);
    expect(first.aborted).toBe(false);
    components.keep([]);
    expect(first.aborted).toBe(true);
    const ends: [string, () => void][] = [["plugin gone", () => { components.use([]); }], ["chat closed", () => { components.close(); }], ["fault", () => { components.fault("example-host"); }]];
    const aborted: string[] = [];
    for (const [what, end] of ends) {
      components.use([plugin]);
      const signal = await mounted(entry(what), 40);
      end();
      if (signal.aborted) aborted.push(what);
    }
    expect(aborted).toEqual(ends.map(([what]) => what));
    await setup.dispose();
    await stopHost(conversation.id);
  }, 60_000);

  test("a ui bundle is keyed by the plugin hash and the orca build, rebuilt when its bytes no longer match its digest, bundles unused for a week are swept, and imports from outside the plugin folder are refused", async () => {
    registerBuiltins([]);
    const dest = await install(null);
    const conversation = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-bundle-")), "bundle");
    const folder = join(paths.runtime, "ui");
    const first = await bundleOf(conversation.id);
    if (!first.ok) throw new Error(first.error);
    const plugin = await examplePlugin(conversation.id);
    expect(first.data).toBe(join(folder, `example-host-${plugin.hash}-${createHash("sha256").update(BUILD_ID).digest("hex").slice(0, 12)}.js`));
    const built = readFileSync(first.data, "utf8");
    expect(readFileSync(`${first.data}.sha256`, "utf8")).toBe(createHash("sha256").update(built).digest("hex"));
    const week = Date.now() / 1000 - UI_KEEP_MS / 1000 - 3600;
    writeFileSync(join(folder, "gone-0000-old.js"), "old");
    utimesSync(join(folder, "gone-0000-old.js"), week, week);
    writeFileSync(join(folder, "kept-1111-new.js"), "new");
    writeFileSync(first.data, "export const components = { boxes: {}, tabs: {} };\n");
    expect(await bundleOf(conversation.id)).toEqual(first);
    expect(readFileSync(first.data, "utf8")).toBe(built);
    expect([existsSync(join(folder, "gone-0000-old.js")), existsSync(join(folder, "kept-1111-new.js"))]).toEqual([false, true]);
    await stopHost(conversation.id);
    const outside = join(realpathSync(mkdtempSync(join(tmpdir(), "orca-ui-outside-"))), "shared.ts");
    writeFileSync(outside, "export const shared = 1;\n");
    writeFileSync(join(dest, "ui.ts"), `import { shared } from ${JSON.stringify(outside)};\n${readFileSync(join(FIXTURE, "ui.ts"), "utf8")}\nexport const used = shared;\n`);
    await saveConfig({ approved: [`example-host@${await pluginHash(dest)}`] });
    const refused = await bundleOf(conversation.id);
    expect(refused.ok ? "" : refused.error).toContain(`ui.ts imports ${outside}, which the plugin hash leaves out; a ui may import only orca/*, node: modules and files of its own folder (no node_modules or dotfiles)`);
    await stopHost(conversation.id);
  }, 60_000);
});

describe("a throw that escapes ui.ts", () => {
  const Shown = z.object({ board: z.boolean(), fallback: z.boolean(), log: z.string(), global: z.string(), flash: z.boolean() });
  const faulty = async (mode: string): Promise<z.infer<typeof Shown>> => {
    const home = mkdtempSync(join(tmpdir(), "orca-ui-faults-home-"));
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../test/ui-faults.ts"), mode], { env: { ...process.env, ORCA_HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    rmSync(home, { recursive: true, force: true });
    expect(code).toBe(0);
    return Shown.parse(JSON.parse(out.trim().split("\n").at(-1) ?? "{}"));
  };
  const faults: [string, string][] = [["async", "async boom"], ["timer", "timer boom"], ["mouse", "mouse boom"], ["timer-string", "timer boom string"], ["reject-number", "7"], ["mouse-string", "mouse boom string"]];
  for (const [mode, error] of faults) {
    test(`a ${mode} throw from ui.ts is logged and the tab falls back to its rows; the TUI keeps running`, async () => {
      const shown = await faulty(mode);
      expect([shown.board, shown.fallback]).toEqual([true, true]);
      expect(shown.log).toContain(`example-host: uncaught error: ${error}\n`);
    }, 60_000);
  }

  const links: [string, string, boolean][] = [["link-sync", "inline click threw: link sync boom", false], ["link-async", "uncaught error: link async boom", true], ["link-timer", "uncaught error: link timer boom", true]];
  for (const [mode, logged, label] of links) {
    test(`a ${mode} throw from an inline link's onClick is blamed on its plugin and the TUI keeps running`, async () => {
      const shown = await faulty(mode);
      expect([shown.board, shown.fallback, shown.flash]).toEqual([true, label, true]);
      expect(shown.log).toContain(`example-host: ${logged}`);
      expect(shown.global).toBe("");
    }, 60_000);
  }

  test("a rejection of orca's own code is labelled orca, its stack goes to the global tui.log and not the chat's ui.log, and the TUI keeps running", async () => {
    const shown = await faulty("orca");
    expect([shown.board, shown.flash]).toEqual([true, true]);
    expect(shown.log).toBe("");
    expect(shown.global).toMatch(/ orca: uncaught: Error: core boom\n\s+at /);
  }, 60_000);
});

describe("blaming a stack", () => {
  test("a frame in the bundle file is blamed on its plugin without a sourcemap, and a deep stack keeps the plugin's frame", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-ui-blame-")));
    const foreign = join(root, "foreign.js"), bundle = join(root, "ui", "blamed-abc.js");
    mkdirSync(join(root, "ui"));
    writeFileSync(foreign, "export const deep = n => { if (n === 0) throw new Error(\"deep boom\"); return deep(n - 1) + 1; };\n");
    writeFileSync(bundle, `import { deep } from ${JSON.stringify(foreign)};\nexport const boom = () => { const depth = deep(40); return depth; };\n`);
    watchUiFolder("blamed", join(root, "plugin"), bundle);
    const module: unknown = await import(bundle);
    const boom = typeof module === "object" && module !== null && "boom" in module && typeof module.boom === "function" ? module.boom : null;
    if (boom === null) throw new Error("no boom");
    let thrown: unknown = null;
    try { Reflect.apply(boom, null, []); } catch (error) { thrown = error; }
    expect(faultPlugin(thrown, null)).toBe("blamed");
    expect(faultPlugin(new Error("elsewhere"), null)).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });
});

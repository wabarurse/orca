import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { loadConfig, paths, saveConfig } from "../../config";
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
import type { Key, Terminal } from "../components";
import { Display } from "../otui/display";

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
  const display = new Display(setup.renderer, () => {}, key => { for (const cb of keys) cb(key); }, () => 0);
  const terminal: Terminal = { cols, rows, write() {}, onKey: cb => { keys.push(cb); }, onResize: cb => { resized.push(cb); }, open() {}, close() {}, eraseOnExit() {},
    show: shown => { display.show(shown); }, scroll: by => { display.scroll(by); }, onAction() {}, selection: () => "", signal: () => true, answersStatus: () => false, handOver: async () => 0 };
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
    stopAgents: async () => [], exit: () => {}, conversation: conversation.id, newTab: async () => ({ ok: false, error: "no" }), tab: null });
  await app.start();
  const note = async (text: string): Promise<void> => {
    expect((await runPluginCommand(conversation.id, "example-host", "add", text, async () => null)).ok).toBe(true);
    await drainEvents(conversation.id, openTranscript(paths.transcript(conversation.id, "orchestrator")));
    await app.refresh();
  };
  const close = async (): Promise<void> => { app.stop(); await stopHost(conversation.id); await s.setup.dispose(); };
  return { ...s, app, conversation, note, close, opened };
}

const uiLog = (conversation: string): string => { try { return readFileSync(join(paths.logs(conversation), "ui.log"), "utf8"); } catch { return ""; } };

describe("plugin ui components", () => {
  tempHome("plugin-ui");
  afterAll(() => { registerBuiltins([]); });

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

  test("a component tab is a page: it draws below the tab line, takes clicks and keys first, runs the plugin's command through the host with its confirm dialog, and is gone when the tab turns", async () => {
    registerBuiltins([]);
    await install(null);
    const c = await chat();
    await c.note("buy milk");
    await c.note("ship on friday");
    await c.press({ name: "a", ctrl: true }, { name: "tab" }, { name: "tab" });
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
    const next = await c.until("[Bubbles]");
    expect(next).not.toContain("notes board");
    await c.close();
  }, 30_000);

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
});

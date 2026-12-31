import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { paths, saveConfig } from "../config";
import { createConversation } from "../core/conversations";
import { openTranscript } from "../core/transcript";
import { stopHost } from "../core/host/client";
import { runPluginCommand } from "../core/host/remote";
import { pluginHash } from "../core/plugins/loader";
import { App } from "../tui/app";
import { lostTerminal, openTuiTerminal, type Proc } from "../tui/otui/terminal";

const mode = process.argv[2] ?? "async";
Reflect.set(globalThis, "ORCA_UI_FAULT", mode);
const KEYS: Record<string, string> = { async: "x", timer: "t", "timer-string": "s", "reject-number": "n" };
process.env.ORCA_HOST = "inprocess";

const UI = `import { BoxRenderable, TextRenderable } from "orca/ui";
export const components = { boxes: {}, tabs: { board: ({ ctx, width, height }) => {
  const root = new BoxRenderable(ctx, { width, height, flexDirection: "column" });
  const text = new TextRenderable(ctx, { content: "faulty board: click me", height: 3 });
  text.onMouseDown = () => { if (globalThis.ORCA_UI_FAULT === "mouse-string") throw "mouse boom string"; throw new Error("mouse boom"); };
  root.add(text);
  return { node: root, hint: "x throws later", resize: null, refresh: null, dispose: null,
    key: key => {
      if (key.text === "x") { void Promise.reject(new Error("async boom")); return true; }
      if (key.text === "t") { setTimeout(() => { throw new Error("timer boom"); }, 1); return true; }
      if (key.text === "s") { setTimeout(() => { throw "timer boom string"; }, 1); return true; }
      if (key.text === "n") { void Promise.reject(7); return true; }
      return false;
    } };
} }, inline: { note: ({ label }) => ({ spans: ["◆", label], onHover: null, onClick: () => {
  if (globalThis.ORCA_UI_FAULT === "link-sync") throw new Error("link sync boom");
  if (globalThis.ORCA_UI_FAULT === "link-timer") { setTimeout(() => { throw new Error("link timer boom"); }, 1); return; }
  return Promise.reject("link async boom");
} }) } };
`;

const dest = join(paths.plugins, "example-host");
mkdirSync(paths.plugins, { recursive: true });
cpSync(resolve(import.meta.dir, "plugins/example-host"), dest, { recursive: true });
writeFileSync(join(dest, "ui.ts"), UI);
await saveConfig({ plugins: ["example-host"], approved: [`example-host@${await pluginHash(dest)}`] });
const conversation = await createConversation(mkdtempSync(join(tmpdir(), "orca-ui-faults-")), "faults");
await runPluginCommand(conversation.id, "example-host", "add", "buy milk", async () => null);
if (mode.startsWith("link")) await openTranscript(paths.transcript(conversation.id, "orchestrator")).append({ type: "message", inbox: [], message: { role: "assistant", content: "see [press](note:n1) now" } });

const piped: Proc = {
  on: (event, listener) => process.on(event, reason => { if (lostTerminal(reason)) { if (process.env.DEBUG_UI === "1") process.stderr.write(`IGNORED ${String(reason)}\n`); } else listener(reason); }),
  off: () => undefined,
  exit: code => { process.exit(code); },
  stderr: process.stderr,
  quiet: () => undefined,
  stop: () => undefined,
};

const holder: { setup: TestRendererSetup | null } = { setup: null };
const opened = openTuiTerminal(async () => {
  const setup = await createTestRenderer({ width: 70, height: 20 });
  holder.setup = setup;
  setup.renderer.setTerminalTitle = (): void => undefined;
  return { renderer: setup.renderer, raw: () => true };
}, { isTTY: true }, { write: () => true, columns: 70, rows: 20, isTTY: true }, piped);
if (!opened.ok) throw new Error(opened.error);
const terminal = opened.data;
const app = new App({ terminal, directory: conversation.directory, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "none" }),
  copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "none" }), openUrl: async () => ({ ok: true, data: null }), open: async () => {},
  stopAgents: async () => [], exit: () => {}, conversation: conversation.id, newTab: async () => ({ ok: false, error: "no" }), tab: null, missingAccount: async () => null });
await app.start();
const launched = await terminal.launched;
if (!launched.ok) throw new Error(launched.error);
const setup = holder.setup;
if (setup === null) throw new Error("no renderer");
const frame = async (): Promise<string> => { await setup.renderOnce(); return setup.captureCharFrame(); };
const until = async (wanted: string): Promise<string> => {
  let shown = await frame();
  for (let i = 0; i < 200 && !shown.includes(wanted); i++) { await Bun.sleep(20); shown = await frame(); }
  return shown;
};
const press = async (name: string, ctrl: boolean): Promise<void> => { setup.mockInput.pressKey(name, { ctrl }); await Bun.sleep(40); };
const read = (file: string): string => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const uiLog = (): string => read(join(paths.logs(conversation.id), "ui.log"));
if (mode.startsWith("link")) {
  const drawn = await until("see ◆press now");
  const lines = drawn.split("\n"), row = lines.findIndex(line => line.includes("see ◆press"));
  await setup.mockMouse.click((lines[row] ?? "").indexOf("press"), row);
  for (let i = 0; i < 200 && !uiLog().includes("boom"); i++) await Bun.sleep(20);
  await app.refresh();
  const label = (await until(mode === "link-sync" ? "see ◆press now" : "see press now")).includes("see press now");
  await setup.mockInput.typeText("still here");
  const alive = await until("still here");
  process.stdout.write(`${JSON.stringify({ board: drawn.includes("see ◆press now"), fallback: label, log: uiLog(), global: read(paths.tuiLog), flash: alive.includes("still here") })}\n`);
  app.stop();
  await stopHost(conversation.id);
  process.exit(0);
}
await press("a", true);
await until("[Agents]");
await press("4", false);
await until("[Notes]");
await press("TAB", false);
const board = await until("faulty board");
if (mode === "mouse" || mode === "mouse-string") {
  const row = board.split("\n").findIndex(line => line.includes("faulty board"));
  await setup.mockMouse.click(5, row);
} else if (mode === "orca") void Promise.reject(new Error("core boom"));
else await press(KEYS[mode] ?? "x", false);
const after = await until(mode === "orca" ? "orca: core boom" : "buy milk");
await Bun.sleep(100);
const log = uiLog();
const global = read(paths.tuiLog);
process.stdout.write(`${JSON.stringify({ shown: process.env.DEBUG_UI === "1" ? [board, after] : [], board: board.includes("faulty board"), fallback: after.includes("buy milk") && !after.includes("faulty board"), log, global, flash: after.includes("orca: core boom") })}\n`);
app.stop();
await stopHost(conversation.id);
process.exit(0);

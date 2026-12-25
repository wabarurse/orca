import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { lostTerminal, openTuiTerminal, type Proc } from "./otui/terminal";
import { holderFile, pruneHolders, tabHolder, tabName, type HolderFile } from "./tab-holder";
import { nativeGroups, type Groups } from "./tab-native";

const DAY = 86_400_000;

type Seen = { spawned: string[]; entered: number[]; ended: number[]; left: number; dead: Set<number> };

function fakeGroups(refuse: Set<number> = new Set()): { groups: Groups; seen: Seen } {
  const seen: Seen = { spawned: [], entered: [], ended: [], left: 0, dead: new Set() };
  let next = 100;
  const groups: Groups = {
    spawn: path => { seen.spawned.push(path); next += 1; return { ok: true, data: next }; },
    enter: pid => { seen.entered.push(pid); return refuse.has(pid) ? { ok: false, error: "not in front" } : { ok: true, data: null }; },
    leave: () => { seen.left += 1; },
    alive: pid => !seen.dead.has(pid),
    end: pid => { seen.ended.push(pid); seen.dead.add(pid); },
  };
  return { groups, seen };
}

const files: HolderFile = async (name, folder) => ({ ok: true, data: join(folder, name) });

describe("the Rex tab name", () => {
  test("is )\\ <name>: the folder for an unnamed chat, / swapped, at most 80 code points and 255 bytes", () => {
    const names: [string, string, string][] = [
      ["my-chat", "/work/orca", ")\\ my-chat"],
      ["orca", "/work/orca", ")\\ orca"],
      ["", "/work/orca", ")\\ orca"],
      ["a/b", "/work/orca", ")\\ a∕b"],
      ["", "/", ")\\"],
      ["x".repeat(100), "/work/orca", `)\\ ${"x".repeat(80)}`],
      ["🐋".repeat(81), "/work/orca", `)\\ ${"🐋".repeat(63)}`],
    ];
    for (const [name, directory, shown] of names) expect(tabName(name, directory)).toBe(shown);
    expect(Buffer.byteLength(tabName("🐋".repeat(81), "/work"))).toBeLessThanOrEqual(255);
  });

  test("an empty title set before the renderer starts is still sent, so Rex drops the shell's title and shows its own name and folder", async () => {
    const titles: string[] = [];
    const raws: string[] = [];
    const proc: Proc = { on: () => undefined, off: () => undefined, exit: () => undefined, stderr: { write: () => true }, quiet: () => undefined };
    const opened = openTuiTerminal(async () => {
      const setup = await createTestRenderer({ width: 40, height: 10 });
      setup.renderer.setTerminalTitle = (title: string): void => { titles.push(title); };
      return { renderer: setup.renderer, raw: bytes => { raws.push(new TextDecoder().decode(bytes)); return true; } };
    }, { isTTY: true }, { write: () => true, columns: 40, rows: 10, isTTY: true }, proc);
    if (!opened.ok) throw new Error(opened.error);
    opened.data.setTitle?.("", "/work/orca");
    opened.data.open();
    expect(await opened.data.launched).toEqual({ ok: true, data: null });
    expect(titles).toEqual([""]);
    expect(raws.join("")).toContain("/work/orca");
    opened.data.close();
  });

  test("a lost terminal (EIO) is told apart from a real crash", () => {
    const eio = Object.assign(new Error("read EIO"), { code: "EIO" });
    const cases: [unknown, boolean][] = [[eio, true], [new Error("Error disabling raw mode: errno 5"), true], [new Error("boom"), false], ["EIO", false]];
    for (const [reason, lost] of cases) expect(lostTerminal(reason)).toBe(lost);
  });

  test("the holder takes the terminal for each new name, keeps a live one, skips names already replaced, ends the old one and gives the terminal back on release", async () => {
    const { groups, seen } = fakeGroups(new Set([104]));
    const prunes: number[] = [];
    const holder = tabHolder({ folder: "/names", groups: () => ({ ok: true, data: groups }), file: files, prune: async () => { prunes.push(1); } });
    expect(await holder.hold(")\\ one")).toEqual({ ok: true, data: null });
    expect(await holder.hold(")\\ one")).toEqual({ ok: true, data: null });
    expect(seen.spawned).toEqual(["/names/)\\ one"]);
    const skipped = holder.hold(")\\ skipped");
    const two = holder.hold(")\\ two");
    expect(await skipped).toEqual({ ok: true, data: null });
    expect(await two).toEqual({ ok: true, data: null });
    expect(seen.spawned).toEqual(["/names/)\\ one", "/names/)\\ two"]);
    expect(seen.entered).toEqual([101, 102]);
    expect(seen.ended).toEqual([101]);
    seen.dead.add(102);
    expect((await holder.hold(")\\ two")).ok).toBe(true);
    expect(seen.entered.at(-1)).toBe(103);
    expect(await holder.hold(")\\ refused")).toEqual({ ok: false, error: "not in front" });
    expect(seen.ended).toEqual([101, 104]);
    holder.release();
    expect(seen.left).toBe(1);
    expect(seen.ended).toEqual([101, 104, 103]);
    expect(prunes).toEqual([1]);
  });

  test("without process groups or a holder file the hold fails, so the app keeps the plain title", async () => {
    const none = tabHolder({ folder: "/names", groups: () => ({ ok: false, error: "no process groups on win32" }), file: files, prune: async () => undefined });
    expect(await none.hold(")\\ one")).toEqual({ ok: false, error: "no process groups on win32" });
    none.release();
    const { groups, seen } = fakeGroups();
    const broken = tabHolder({ folder: "/names", groups: () => ({ ok: true, data: groups }), file: async () => ({ ok: false, error: "disk full" }), prune: async () => undefined });
    expect(await broken.hold(")\\ one")).toEqual({ ok: false, error: "disk full" });
    expect(seen.spawned).toEqual([]);
  });

  test("a holder file is a small runnable copy named after the chat, made once; it starts in its own process group and a non-terminal is refused", async () => {
    const folder = join(mkdtempSync(join(tmpdir(), "orca-tab-holders-")), "tab-holders");
    const made = await holderFile(")\\ my chat", folder);
    if (!made.ok) throw new Error(made.error);
    expect(made.data).toBe(join(folder, ")\\ my chat"));
    expect(statSync(made.data).size).toBeLessThan(2_000_000);
    expect(readdirSync(folder)).toEqual([")\\ my chat"]);
    const inode = statSync(made.data).ino;
    const again = await holderFile(")\\ my chat", folder);
    expect(again.ok && statSync(again.data).ino === inode).toBe(true);
    const sink = openSync("/dev/null", "r");
    try {
      const native = nativeGroups(sink);
      if (!native.ok) throw new Error(native.error);
      const pid = native.data.spawn(made.data);
      if (!pid.ok) throw new Error(pid.error);
      const group = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid.data)]).stdout.toString().trim();
      expect(group).toBe(String(pid.data));
      expect(native.data.alive(pid.data)).toBe(true);
      expect(native.data.enter(pid.data)).toEqual({ ok: false, error: "orca is not in the terminal's foreground" });
      native.data.end(pid.data);
      for (let waited = 0; waited < 2000 && native.data.alive(pid.data); waited += 20) await Bun.sleep(20);
      expect(native.data.alive(pid.data)).toBe(false);
    } finally { closeSync(sink); }
  });

  test("pruning drops the old relaunch clones, stale staged copies and names unused for 30 days, and keeps the rest", async () => {
    const root = mkdtempSync(join(tmpdir(), "orca-tab-prune-"));
    const folder = join(root, "tab-holders");
    const legacy = join(root, "tab-names");
    mkdirSync(join(legacy, "157858002-1"), { recursive: true });
    writeFileSync(join(legacy, "157858002-1", ")\\ old"), "clone");
    mkdirSync(folder);
    const now = Date.now();
    const at = (name: string, age: number): void => { writeFileSync(join(folder, name), ""); utimesSync(join(folder, name), new Date(now - age), new Date(now - age)); };
    at(")\\ fresh", DAY);
    at(")\\ stale", 31 * DAY);
    at(".staged-1-2", 2 * DAY);
    at(".staged-3-4", 1000);
    await pruneHolders(now, folder, legacy);
    expect(existsSync(legacy)).toBe(false);
    expect(readdirSync(folder).sort()).toEqual([")\\ fresh", ".staged-3-4"].sort());
  });
});

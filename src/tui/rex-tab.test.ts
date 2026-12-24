import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { selfCommand, useSelfCommand } from "../core/runner/runtime";
import { agentEnv } from "../core/tools/bash/bash";
import { lostTerminal } from "./otui/terminal";
import { claimShelf, cleanTabLinks, tabLink, tabMode, tabName, type TabMode } from "./tab-link";
import { handOff, RELAUNCH_CODE, superviseTabs, takeRunning, type Env, type Relaunch, type Running, type Supervision } from "./tab-supervisor";

const DAY = 86_400_000;

type Seen = { argv: string[]; env: Env; running: Running };

function rig() {
  const folder = mkdtempSync(join(tmpdir(), "orca-tab-names-"));
  const bin = mkdtempSync(join(tmpdir(), "orca-bin-"));
  const orca = join(bin, "orca");
  writeFileSync(orca, "build one");
  const clones: string[] = [];
  const clone = (source: string, destination: string): void => { clones.push(source); cpSync(source, destination); };
  const shelves = (): string[] => readdirSync(folder).filter(name => !name.startsWith("."));
  const shelf = (): string => join(folder, shelves()[0] ?? "");
  const seen: Seen[] = [];
  const execs: { argv: string[]; env: string[] }[] = [];
  let clock = 0;
  const how = (child: (seen: Seen) => Promise<number>, over: Partial<Supervision> = {}): Supervision => ({
    self: [orca, "/app/src/cli/main.ts"], env: { HOME: "/home/me" }, build: "b1", folder, clone,
    now: () => { clock += 5000; return clock; },
    exec: (argv, env) => { execs.push({ argv, env }); return { ok: false, error: "exec refused" }; },
    child: async (argv, env) => {
      const copy = { ...env };
      const one = { argv, env, running: takeRunning(copy) };
      seen.push(one);
      return child(one);
    },
    ...over,
  });
  return { folder, orca, clones, clone, shelf, shelves, seen, execs, how, still: (): void => { clock = 0; }, ticking: () => clock };
}

const request = (id: string, name: string, drafts: Record<string, string> = {}): Relaunch => ({ id, name, fresh: false, drafts });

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
    const modes: [boolean, string | null, boolean, string, TabMode][] = [
      [false, null, false, "my-chat", { kind: "plain" }],
      [true, null, false, "my-chat", { kind: "relaunch", name: ")\\ my-chat" }],
      [true, ")\\ my-chat", false, "my-chat", { kind: "named" }],
      [true, ")\\ my-chat", false, "renamed", { kind: "relaunch", name: ")\\ renamed" }],
      [true, null, true, "my-chat", { kind: "plain" }],
    ];
    for (const [rex, running, failed, name, mode] of modes) expect(tabMode(rex, running, failed, name, "/work/orca")).toEqual(mode);
  });

  test("a lost terminal (EIO) is told apart from a real crash", () => {
    const eio = Object.assign(new Error("read EIO"), { code: "EIO" });
    const cases: [unknown, boolean][] = [[eio, true], [new Error("Error disabling raw mode: errno 5"), true], [new Error("boom"), false], ["EIO", false]];
    for (const [reason, lost] of cases) expect(lostTerminal(reason)).toBe(lost);
  });
});

describe("the Rex tab supervisor", () => {
  test("runs each TUI from a clone named )\\ <name> as `open <id>` and hands the next chat and its drafts on; the child keeps no ORCA_SELF or ORCA_TAB_* for its daemon and agents", async () => {
    const r = rig();
    const next = [request("c-2", ")\\ side", { "c-1": "half typed" })];
    const code = await superviseTabs(request("c-1", ")\\ my-chat"), r.how(async one => {
      const handed = next.shift();
      if (handed === undefined) return 0;
      expect(handOff(one.running.handoff, handed, "b1").ok).toBe(true);
      return RELAUNCH_CODE;
    }));
    expect(code).toBe(0);
    const link = (name: string): string => join(r.shelf(), name);
    expect(r.seen.map(s => s.argv)).toEqual([[link(")\\ my-chat"), "/app/src/cli/main.ts", "open", "c-1"], [link(")\\ side"), "/app/src/cli/main.ts", "open", "c-2"]]);
    expect(r.seen.map(s => [s.running.name, s.running.drafts, s.running.self])).toEqual([[")\\ my-chat", {}, [r.orca, "/app/src/cli/main.ts"]], [")\\ side", { "c-1": "half typed" }, [r.orca, "/app/src/cli/main.ts"]]]);
    expect(readFileSync(link(")\\ side"), "utf8")).toBe("build one");
    expect(r.clones).toEqual([realpathSync(r.orca), realpathSync(r.orca)]);
    expect(readdirSync(r.folder)).toEqual([basename(r.shelf())]);
    const childEnv = r.seen[1]?.env ?? {};
    const saved = { ...process.env };
    try {
      for (const [key, value] of Object.entries(childEnv)) process.env[key] = value;
      const running = takeRunning(process.env);
      if (running.self !== null) useSelfCommand(running.self);
      expect(selfCommand()).toEqual([r.orca, "/app/src/cli/main.ts"]);
      const passed = Object.keys(agentEnv("c-2", "worker", "/data"));
      expect(passed.filter(key => key === "ORCA_SELF" || key.startsWith("ORCA_TAB_"))).toEqual([]);
      expect(Object.keys(process.env).filter(key => key === "ORCA_SELF" || key.startsWith("ORCA_TAB_"))).toEqual([]);
    } finally {
      useSelfCommand(null);
      process.env = saved;
    }
  });

  test("quick relaunch loops pause the name for one plain TUI and a stable run brings it back; a clone that cannot start falls back to the binary with the plain title", async () => {
    const r = rig();
    r.still();
    let turns = 0;
    const loop = await superviseTabs(request("c-1", ")\\ my-chat"), r.how(async one => {
      turns += 1;
      if (turns > 5) return 0;
      handOff(one.running.handoff, request("c-1", ")\\ my-chat"), "b1");
      return RELAUNCH_CODE;
    }, { now: r.ticking }));
    expect(loop).toBe(0);
    expect(r.seen.map(s => [s.argv[0] === r.orca, s.running.paused, s.running.failed])).toEqual([[false, false, false], [false, false, false], [false, false, false], [true, true, false], [true, true, false], [true, true, false]]);
    r.seen.length = 0;
    let clock = 0;
    const stable = await superviseTabs(request("c-1", ")\\ my-chat"), r.how(async one => {
      clock += one.running.paused ? 20_000 : 100;
      if (r.seen.length > 5) return 0;
      handOff(one.running.handoff, request("c-1", ")\\ my-chat"), "b1");
      return RELAUNCH_CODE;
    }, { now: () => clock }));
    expect(stable).toBe(0);
    expect(r.seen.map(s => s.running.paused)).toEqual([false, false, false, true, false, false]);
    r.seen.length = 0;
    expect(await superviseTabs(request("c-1", ")\\ my-chat"), r.how(async one => {
      if (!one.running.failed) throw new Error("EACCES");
      return 0;
    }))).toBe(0);
    expect(r.seen.map(s => [s.argv[0] === r.orca, s.running.failed, s.running.name])).toEqual([[false, false, ")\\ my-chat"], [true, true, null]]);
    expect(tabLink(")\\ broken", r.orca, r.folder, () => { throw new Error("no clones on this disk"); })).toEqual({ ok: false, error: "no clones on this disk" });
  });

  test("a handoff from another build makes the supervisor exec the real orca with the chat to resume, and goes on itself when that exec fails", async () => {
    const r = rig();
    let handed = false;
    const code = await superviseTabs(request("c-1", ")\\ my-chat"), r.how(async one => {
      if (handed) return 0;
      handed = true;
      handOff(one.running.handoff, request("c-2", ")\\ side", { "c-1": "draft" }), "b2");
      return RELAUNCH_CODE;
    }));
    expect(code).toBe(0);
    expect(r.execs.map(e => e.argv)).toEqual([[r.orca, "/app/src/cli/main.ts", "open", "c-2"]]);
    const resume = r.execs[0]?.env.find(line => line.startsWith("ORCA_TAB_RESUME="))?.slice("ORCA_TAB_RESUME=".length) ?? "";
    expect(resume).not.toBe("");
    expect(existsSync(resume)).toBe(false);
    expect(r.seen.map(s => s.argv.at(-1))).toEqual(["c-1", "c-2"]);
    const kept = join(r.folder, ".resume-test.json");
    writeFileSync(kept, JSON.stringify({ ...request("c-2", ")\\ side", { "c-1": "draft" }), build: "b2" }));
    const env: Env = { ORCA_TAB_RESUME: kept };
    expect(takeRunning(env).resume).toEqual(request("c-2", ")\\ side", { "c-1": "draft" }));
    expect(existsSync(kept)).toBe(false);
  });

  test("the drafts file is gone once the TUI ended, even when it never read it", async () => {
    const r = rig();
    let path = "";
    await superviseTabs(request("c-1", ")\\ my-chat", { "c-1": "draft" }), r.how(async one => { path = one.env.ORCA_TAB_DRAFTS ?? ""; return 0; }));
    expect(path).not.toBe("");
    expect(existsSync(path)).toBe(false);
  });

  test("clean keeps a build's clones while a supervisor of it lives, and drops a build nobody used for 7 days", () => {
    const r = rig();
    const old = (path: string): void => { const at = (Date.now() - 8 * DAY) / 1000; utimesSync(path, at, at); };
    expect(tabLink(")\\ my-chat", r.orca, r.folder, r.clone).ok).toBe(true);
    const one = r.shelf();
    const release = claimShelf(r.orca, r.folder, 4242);
    old(one);
    cleanTabLinks(Date.now(), r.folder, pid => pid === 4242);
    expect(existsSync(join(one, ")\\ my-chat"))).toBe(true);
    release();
    writeFileSync(r.orca, "build two, longer");
    expect(tabLink(")\\ my-chat", r.orca, r.folder, r.clone).ok).toBe(true);
    const two = r.shelves().map(name => join(r.folder, name)).find(path => path !== one) ?? "";
    claimShelf(r.orca, r.folder, 999_999);
    old(one);
    cleanTabLinks(Date.now(), r.folder, () => false);
    expect(existsSync(one)).toBe(false);
    expect(readdirSync(two)).toEqual([")\\ my-chat"]);
    mkdirSync(join(r.folder, "fresh-unused"));
    cleanTabLinks(Date.now(), r.folder, () => false);
    expect(existsSync(join(r.folder, "fresh-unused"))).toBe(true);
  });
});

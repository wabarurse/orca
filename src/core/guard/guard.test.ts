import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProvider } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation } from "../conversations";
import { ensureDaemon } from "../daemon/client";
import { ensureHost } from "../host/client";
import { noLinks } from "../plugins/testing";
import { bash, pluginAgentEnv } from "../tools/bash";
import type { ToolContext } from "../tools/registry";
import { runtimeFor } from "../runner/runtime";
import { Crowds } from "./crowd";
import { claimStart, commandEnv, forCommand, processLimit } from "./gate";
import { MemoryGuard, type Signal } from "./guard";
import { MemoryLevel, type Level } from "./level";
import { parseStat, readingFrom } from "./linux";
import { claimLaunch, commandStarted, heldBack, holdLease, launchedAs, launchFailed, leaseHeld, recordStop, roots, rootsFolder, serveLaunch, takeStops, writeHeld } from "./registry";
import { system } from "./system";
import { commandTrees, contributor, type Tree } from "./trees";
import { COMMAND_ENV, commandIds, GUARD_ENV, type Pressure, type Proc, type Reading, type System } from "./types";

const GB = 1024 ** 3;
const TOTAL = 24 * GB;
const reading = (available: number, pressure: Pressure = "normal"): Reading => ({ total: TOTAL, available: available * GB, headroom: available * GB, pressure });
const settings = { memoryGuard: true, memoryFloorPercent: 2, maxCommandProcesses: 1000, maxTreeProcesses: 200 };
const FLOOR = 0.02;

const shared = process.env[GUARD_ENV];
beforeEach(() => { process.env[GUARD_ENV] = mkdtempSync(join(tmpdir(), "orca-guard-")); });
afterEach(() => { process.env[GUARD_ENV] = shared; });

type Curve = [second: number, available: number][];

function availableAt(points: Curve, second: number): number {
  const next = points.findIndex(([at]) => at >= second);
  const b = points[next] ?? points.at(-1) ?? [0, 0], a = points[next - 1] ?? b;
  return b[0] === a[0] ? b[1] : a[1] + (b[1] - a[1]) * (second - a[0]) / (b[0] - a[0]);
}

function levels(points: Curve, pressure: Pressure, total = 24): { seen: Level[]; at: Map<Level, number> } {
  const level = new MemoryLevel(), end = points.at(-1)?.[0] ?? 0;
  const seen: Level[] = [], at = new Map<Level, number>();
  for (let second = 0; second <= end; second += 0.5) {
    const now = level.add({ ...reading(availableAt(points, second), pressure), total: total * GB }, second * 1000, FLOOR).level;
    if (seen.at(-1) !== now) seen.push(now);
    if (!at.has(now)) at.set(now, second);
  }
  return { seen, at };
}

describe("the memory level", () => {
  const cases: [string, Curve, Pressure, Level[]][] = [
    ["a fast rise with lots free", [[0, 20], [10, 10], [20, 10]], "normal", ["ok"]],
    ["a build's spike that stops above the floor", [[0, 8], [3, 5], [20, 5]], "normal", ["ok"]],
    ["a spike into low memory that stops and frees again", [[0, 5], [2, 3], [4, 3], [6, 8], [20, 8]], "normal", ["ok"]],
    ["a slow leak: held with two minutes left, critical with one", [[0, 4], [600, 0]], "normal", ["ok", "warning", "critical"]],
    ["a runaway", [[0, 12], [12, 0]], "normal", ["ok", "warning", "critical"]],
    ["the system's own critical level", [[0, 6], [20, 6]], "critical", ["ok", "critical"]],
    ["a machine that lives with the system's warning level", [[0, 2], [60, 2]], "warning", ["ok"]],
    ["the system's warning level with almost nothing available", [[0, 1], [60, 1]], "warning", ["ok", "warning"]],
    ["next to nothing available", [[0, 0.4], [10, 0.4]], "normal", ["ok", "critical"]],
    ["memory that comes back", [[0, 6], [10, 1], [12, 12], [40, 12]], "normal", ["ok", "warning", "critical", "ok"]],
  ];
  for (const [name, points, pressure, wanted] of cases) test(name, () => { expect(levels(points, pressure).seen).toEqual(wanted); });

  test("healthy busy machines sitting at 5 to 10% available, with the usual wobble, are left alone", () => {
    const wobbly = (total: number, share: number): Curve => Array.from({ length: 121 }, (_, n) => [n, total * (share + (n % 2 === 0 ? 0.004 : -0.004))]);
    for (const total of [8, 16, 24]) for (const share of [0.05, 0.07, 0.1]) expect({ total, share, seen: levels(wobbly(total, share), "normal", total).seen }).toEqual({ total, share, seen: ["ok"] });
  });

  test("a runaway of 1 GB/s is critical before memory is gone", () => {
    expect(levels([[0, 12], [12, 0]], "normal").at.get("critical")).toBeLessThan(12);
  });

  test("a reading that fails, and a gap such as sleep, fall back to ok", () => {
    const level = new MemoryLevel();
    for (let at = 0; at <= 5000; at += 500) level.add(reading(0.4), at, FLOOR);
    expect(level.add(reading(0.4), 5500, FLOOR).level).toBe("critical");
    expect(level.add(null, 6000, FLOOR).level).toBe("ok");
    for (let at = 6500; at <= 12_000; at += 500) level.add(reading(0.4), at, FLOOR);
    expect(level.add(reading(0.4), 60_000, FLOOR).level).toBe("ok");
  });
});

const proc = (pid: number, ppid: number, more: Partial<Proc> = {}): Proc => ({ pid, ppid, pgid: pid, started: pid * 10, terminal: false, bytes: GB, path: "/bin/x", commands: [], ...more });

describe("which processes a command's tree holds", () => {
  const root = { id: "cmd", pid: 100, started: 1000 };
  const agent = { pid: 50, started: 500 };
  const cases: [string, Proc[], number[]][] = [
    ["its children, its group and children that detached with its mark", [proc(50, 1), proc(100, 50, { commands: null }), proc(101, 100), proc(102, 1, { pgid: 100 }), proc(103, 1, { commands: ["cmd"] }), proc(104, 103, { commands: null })], [100, 101, 102, 103, 104]],
    ["what is left of its group after its shell ended", [proc(150, 1, { pgid: 100, commands: null }), proc(151, 1, { pgid: 100, commands: ["cmd"] })], [150, 151]],
    ["nothing when another process has its pid now", [proc(100, 1, { started: 9999 }), proc(101, 100), proc(102, 1, { pgid: 100 })], []],
    ["nothing the user or orca runs", [proc(50, 1), proc(60, 50), proc(70, 1, { bytes: 9 * GB }), proc(71, 70)], []],
    ["not a daemon it started, nor what that daemon runs", [proc(100, 50), proc(50, 100, { commands: ["cmd"] }), proc(61, 50, { commands: ["cmd"], pgid: 50 }), proc(62, 50)], [100]],
    ["not a terminal server it left behind, nor the shells in it", [proc(200, 1, { commands: ["cmd"] }), proc(201, 200, { terminal: true, commands: ["cmd"] }), proc(202, 201, { commands: ["cmd"] }), proc(203, 200, { commands: ["cmd"] })], []],
    ["not an app it opened", [proc(300, 1, { path: "/Applications/Code.app/Contents/MacOS/Electron", commands: ["cmd"] }), proc(301, 300, { commands: ["cmd"] })], []],
    ["not a terminal server still running below it, only what is beside it", [proc(100, 50), proc(101, 100), proc(110, 100), proc(111, 110, { terminal: true }), proc(112, 111)], [100, 101]],
    ["a window it was started in", [proc(100, 40, { terminal: true, pgid: 90 }), proc(101, 100, { terminal: true, pgid: 90 })], [100, 101]],
  ];
  for (const [name, procs, wanted] of cases) test(name, () => {
    expect(commandTrees(procs, [root], [agent]).flatMap(tree => tree.members.map(member => member.pid)).sort((a, b) => a - b)).toEqual(wanted);
  });

  test("only a tree that is a real part of the fall is picked, or a dominant one while the system is critical", () => {
    const tree = (id: string, gigabytes: number): Tree => ({ id, members: [], bytes: gigabytes * GB });
    const before = new Map([["big", 8 * GB], ["leak", GB]]);
    const big = tree("big", 8), leak = tree("leak", 2);
    const cases: [Tree[], number, boolean, string | null][] = [
      [[big, leak], 1.2, false, "leak"],
      [[big, leak], 6, false, null],
      [[big], 1, false, null],
      [[big, leak], 6, true, "big"],
      [[tree("big", 6)], 0, true, null],
      [[], 5, true, null],
    ];
    expect(cases.map(([trees, fell, critical]) => contributor(trees, before, fell * GB, critical ? TOTAL : null)?.tree.id ?? null)).toEqual(cases.map(([, , , wanted]) => wanted));
  });
});

type Life = { from: number; until: number };

describe("runaway process counts", () => {
  function stoppedAt(lives: Life[], seconds: number): number | null {
    const crowds = new Crowds();
    for (let second = 0; second <= seconds; second += 5) {
      const live = lives.filter(life => life.from <= second && second < life.until).length;
      const members = Array.from({ length: live }, (_, n) => proc(1000 + n, 1));
      crowds.add([{ id: "cmd", members, bytes: 1 }], second * 1000);
      if (crowds.runaway("cmd", 200) !== null) return second;
    }
    return null;
  }
  const spawned = (perSecond: number, seconds: number, lasts: (n: number) => number): Life[] =>
    Array.from({ length: Math.floor(perSecond * seconds) }, (_, n) => ({ from: n / perSecond, until: n / perSecond + lasts(n) }));
  const pool = (workers: number, seconds: number, each: (n: number) => number): Life[] => Array.from({ length: workers }, (_, worker) => {
    const lives: Life[] = [];
    for (let at = 0, n = worker; at < seconds; n++) { const until = at + each(n); lives.push({ from: at, until }); at = until; }
    return lives;
  }).flat();

  test("the storm of 2026-12-30, 40 lasting copies a minute, is stopped within two minutes; faster ones sooner, slower ones at the limit", () => {
    const storm = (perMinute: number): number | null => stoppedAt(spawned(perMinute / 60, 1200, () => Infinity), 1200);
    expect(storm(40)).toBeLessThanOrEqual(120);
    expect(storm(600)).toBeLessThanOrEqual(35);
    expect(storm(15)).toBeLessThanOrEqual(840);
  });

  const normal: [string, Life[]][] = [
    ["a shell loop of short commands", spawned(50, 600, () => 0.02)],
    ["a build with 16 jobs, three processes each", pool(48, 600, n => 1 + n % 7)],
    ["a test suite that keeps starting helpers for a few seconds", [...pool(8, 600, () => 60), ...spawned(3, 600, n => n % 10)]],
    ["a browser test run with 10 workers of 9 processes that start over a minute", pool(90, 600, n => 20 + n % 40).map((life, n) => ({ from: life.from + n % 20, until: life.until }))],
    ["a set of 50 dev servers that come up one by one and stay", spawned(50 / 60, 60, () => Infinity)],
  ];
  for (const [name, lives] of normal) test(`${name} is left alone`, () => { expect(stoppedAt(lives, 600)).toBeNull(); });
});

describe("the cap on orca processes", () => {
  const limits = { maxProcesses: 3, maxStartsPerMinute: 100 };
  const claim = (now: number, most = limits): string | null => { const claimed = claimLaunch("agent", most, now); return claimed.ok ? claimed.data : null; };

  test("starts at the same moment from several threads never pass the cap", async () => {
    const workers = Array.from({ length: 4 }, () => new Worker(new URL("./registry-worker.ts", import.meta.url).href, { env: { [GUARD_ENV]: process.env[GUARD_ENV] ?? "" } }));
    try {
      const claimed = await Promise.all(workers.map(worker => new Promise<number>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<unknown>) => { resolve(Number(event.data)); };
        worker.onerror = event => { reject(new Error(event.message)); };
        worker.postMessage("go");
      })));
      expect(claimed.reduce((sum, n) => sum + n, 0)).toBe(7);
    } finally { for (const worker of workers) worker.terminate(); }
  }, 20_000);

  test("dead and reused pids, failed starts and starts that never came up do not count", async () => {
    const now = Date.now();
    const child = Bun.spawn(["sleep", "20"], { stdout: "ignore", stderr: "ignore" });
    const [dead, reused, failed] = [claim(now), claim(now), claim(now)];
    expect(claim(now)).toBeNull();
    launchedAs(dead ?? "", child.pid);
    expect(claim(now)).toBeNull();
    child.kill();
    await child.exited;
    expect(claim(now)).not.toBeNull();

    const started = spyOn(system(), "startOf").mockReturnValueOnce(1);
    launchedAs(reused ?? "", process.pid);
    started.mockRestore();
    expect(claim(now)).not.toBeNull();

    expect(claim(now)).toBeNull();
    launchFailed(failed ?? "");
    expect(claim(now)).not.toBeNull();
    expect(claim(now)).toBeNull();
    expect([claim(now + 121_000), claim(now + 121_000), claim(now + 121_000), claim(now + 121_000)].filter(id => id !== null)).toHaveLength(3);
  });

  test("the cap follows the machine's memory unless it is set", () => {
    expect([[0, 8], [0, 16], [0, 24], [0, 64], [0, 4], [200, 8]].map(([set = 0, gigabytes = 0]) => processLimit(set, gigabytes * GB))).toEqual([24, 48, 72, 120, 24, 200]);
  });

  test("starts per minute are limited, and a refused start does not push the window on", () => {
    const now = Date.now(), slow = { maxProcesses: 1000, maxStartsPerMinute: 2 };
    expect([claim(now, slow), claim(now + 1000, slow)].every(id => id !== null)).toBe(true);
    for (let second = 2; second < 60; second++) expect(claim(now + second * 1000, slow)).toBeNull();
    expect(claim(now + 60_000, slow)).not.toBeNull();
    expect(claim(now + 60_001, slow)).toBeNull();
  });

  test("a damaged registry is set aside and starts go on", () => {
    writeFileSync(join(process.env[GUARD_ENV] ?? "", "guard.sqlite"), "not a database, just some text that is long enough to be read as a header");
    expect(claim(Date.now())).not.toBeNull();
    expect([claim(Date.now()), claim(Date.now()), claim(Date.now()), claim(Date.now())].filter(id => id !== null)).toHaveLength(3);
  });

  test("one process samples; another takes over only once it has stopped", () => {
    const now = Date.now();
    expect([holdLease("a", now), holdLease("b", now + 1000), holdLease("a", now + 4000), holdLease("b", now + 8000), leaseHeld(now + 8000)]).toEqual([true, false, true, false, true]);
    expect([leaseHeld(now + 9001), holdLease("b", now + 9001), holdLease("a", now + 9500)]).toEqual([false, true, false]);
  });
});

const home = tempHome("guard");

const signal = new AbortController().signal;

async function context(): Promise<ToolContext> {
  const c = await createConversation(home.path(), "guarded");
  return { conversation: c.id, agent: "worker-x", role: "worker", branch: null, cwd: home.path(), data: home.path(), trusted: false, pluginSkills: [], guard: [], callId: "call", signal, model: "fake",
    provider: fakeProvider([]), settings: null, runtime: runtimeFor(c.id, "worker-x", async () => false), links: noLinks };
}

const registered = (): string => commandIds(commandEnv({ conversation: "c", agent: "a", label: "leak", tool: "plugin" }).env[COMMAND_ENV]).at(-1) ?? "";

describe("at the limits", () => {
  test("a daemon and a plugin host are refused at the cap without being spawned", async () => {
    const c = await createConversation(home.path(), "capped");
    process.env.ORCA_SELF = JSON.stringify(["/opt/orca"]);
    process.env.ORCA_HOST = "process";
    for (let n = 0; n < 60; n++) claimLaunch("agent", { maxProcesses: 1000, maxStartsPerMinute: 1000 }, Date.now());
    const spawned = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("must not start"); });
    try {
      const said = [await ensureDaemon(c.id, null), await ensureHost(c.id), await ensureHost(c.id)].map(result => result.ok ? "started" : result.error);
      for (const text of said) expect(text).toContain("orca started 60 processes on this machine in the last minute");
      expect(spawned).not.toHaveBeenCalled();
    } finally {
      spawned.mockRestore();
      delete process.env.ORCA_SELF;
      delete process.env.ORCA_HOST;
    }
  });

  test("while memory is low new agents and plugin commands are held with a reason; reading and kill still run; it clears by itself, also when the sampler is gone", async () => {
    const ctx = await context();
    writeHeld("this machine is running out of memory (1.0 GB of 24.0 GB available)", Date.now());
    const spawn = ctx.runtime.spawn({ bundle: "worker", branch: "held", brief: "x", fresh: false, images: [], runner: null, model: null, effort: null });
    await expect(spawn).rejects.toThrow("orca did not start worker-held: this machine is running out of memory (1.0 GB of 24.0 GB available)");
    expect(() => pluginAgentEnv(ctx.conversation, ctx.agent, ctx.data)).toThrow("orca did not start this command");
    expect(String(await bash.run({ command: "echo still reading" }, ctx))).toContain("still reading");
    expect(String(await bash.run({ command: `kill -0 ${String(process.pid)}` }, ctx))).toBe("");
    expect(forCommand("docker stop db", () => pluginAgentEnv(ctx.conversation, ctx.agent, ctx.data)).ORCA_AGENT).toBe("worker-x");
    expect(() => forCommand("bun test", () => pluginAgentEnv(ctx.conversation, ctx.agent, ctx.data))).toThrow("orca did not start this command");
    const waiting = bash.run({ command: "sleep 0; echo resumed" }, ctx);
    await Bun.sleep(300);
    writeHeld(null, Date.now());
    expect(String(await waiting)).toContain("resumed");
    writeHeld("low", Date.now() - 60_000);
    expect(heldBack()).toBeNull();
  }, 15_000);

  test("while held, the user's daemon and plugin host still start; an agent, and a host asked for by an agent, do not", async () => {
    const before = process.env.ORCA_AGENT;
    const starts = async (agent: string | null): Promise<boolean[]> => {
      if (agent === null) delete process.env.ORCA_AGENT; else process.env.ORCA_AGENT = agent;
      return [(await claimStart("daemon")).ok, (await claimStart("host")).ok, (await claimStart("agent")).ok];
    };
    try {
      writeHeld("low", Date.now());
      expect([await starts(null), await starts("orchestrator"), await starts("worker-x")]).toEqual([[true, true, false], [true, true, false], [true, false, false]]);
      writeHeld(null, Date.now());
      expect(await starts("worker-x")).toEqual([true, true, true]);
    } finally { if (before === undefined) delete process.env.ORCA_AGENT; else process.env.ORCA_AGENT = before; }
  });

  test("a window's root is taken only from the process that wrote it, not from one that has its pid now", () => {
    const [mine, reused] = [registered(), registered()];
    mkdirSync(rootsFolder(), { recursive: true });
    for (const id of [mine, reused]) writeFileSync(join(rootsFolder(), id), `${String(process.pid)}\n`);
    const clock = spyOn(system(), "clockOf").mockReturnValueOnce(Date.now()).mockReturnValueOnce(Date.now() + 60_000);
    const pids = new Map(roots().commands.map(command => [command.id, command.pid]));
    clock.mockRestore();
    expect([...pids.values()].sort((a, b) => Number(a) - Number(b))).toEqual([null, process.pid]);
  });
});

describe("stopping what an agent started", () => {
  function machine(real: System, available: () => number, bytes: (proc: Proc) => number): System {
    return { clockOf: real.clockOf, reading: () => reading(available()), startOf: real.startOf, processes: () => real.processes().map(p => ({ ...p, bytes: bytes(p) })) };
  }

  test("at the critical level only the growing command is stopped, its agent is told in the result, and the chat hears it once", async () => {
    const ctx = await context();
    const bystander = Bun.spawn(["sleep", "20"], { stdout: "ignore", stderr: "ignore", detached: true });
    const calm = bash.run({ command: "sleep 4; echo calm" }, ctx);
    const running = bash.run({ command: "sleep 21 & sleep 22" }, ctx);
    await Bun.sleep(300);
    const heavy = roots().commands.at(-1)?.pid ?? null;
    let now = Date.now();
    const guard = new MemoryGuard(machine(system(), () => 0.4, p => p.pgid === heavy ? (now % 100_000) * 1024 ** 2 : p.pid === bystander.pid ? 20 * GB : 1024), (pid, name) => { process.kill(pid, name); });
    try {
      for (let n = 0; n < 8; n++) { now += 500; guard.tick(now, settings); }
      const text = String(await running);
      expect(text).toContain("[stopped by orca's guard: the machine was almost out of memory (0.4 GB of 24.0 GB available)");
      expect(bystander.exitCode).toBeNull();
      const told = takeStops(ctx.conversation);
      expect(told.map(stop => [stop.agent, stop.label, stop.tool])).toEqual([["worker-x", "sleep 21 & sleep 22", "bash"]]);
      expect(takeStops(ctx.conversation)).toEqual([]);
      expect(String(await calm)).toBe("calm");
    } finally { bystander.kill(); }
  }, 20_000);

  function scripted(procs: () => Proc[], startOf: System["startOf"], available: () => Reading | null) {
    const sent: string[] = [];
    const signal: Signal = (pid, name) => { sent.push(`${name} ${String(pid)}`); };
    const guard = new MemoryGuard({ reading: available, processes: procs, startOf, clockOf: started => started }, signal);
    const run = (from: number, ticks: number): void => { for (let n = 0; n < ticks; n++) guard.tick(from + n * 500, settings); };
    return { sent, run };
  }

  test("a pid that changed hands between the scan and the signal is left alone; what ignores SIGTERM or is started after it is killed", () => {
    const id = registered(), now = Date.now();
    const procs = [proc(4_000_001, 1, { commands: [id], bytes: 8 * GB }), proc(4_000_002, 1, { commands: [id] })];
    const { sent, run } = scripted(() => procs, pid => pid === 4_000_002 ? 7 : pid * 10, () => reading(0.4, "critical"));
    run(now, 6);
    expect(sent).toEqual(["SIGTERM 4000001"]);
    procs.push(proc(4_000_003, 1, { commands: [id] }));
    run(now + 3500, 1);
    expect(sent.slice(1)).toEqual(["SIGKILL 4000001", "SIGKILL 4000003"]);
  });

  test("nothing is stopped when no agent command is to blame, or when memory cannot be read", () => {
    const id = registered(), now = Date.now();
    serveLaunch("self", "daemon", now);
    const mine = proc(process.pid, 1, { started: system().startOf(process.pid) ?? 0, commands: [id], bytes: 12 * GB });
    const user = scripted(() => [proc(70, 1, { bytes: 20 * GB }), mine], pid => pid * 10, () => reading(0.4));
    user.run(now, 20);
    const blind = scripted(() => [proc(4_000_001, 1, { commands: [id], bytes: 9 * GB })], pid => pid * 10, () => null);
    blind.run(now, 20);
    expect([user.sent, blind.sent, heldBack(now + 10_000)]).toEqual([[], [], null]);
  });

  test("too many processes started by agents hold new ones back, and nothing is stopped", () => {
    const id = registered(), now = Date.now();
    const crowd = scripted(() => Array.from({ length: 1000 }, (_, n) => proc(4_000_001 + n, 1, { commands: [id], bytes: 1 })), pid => pid * 10, () => reading(20));
    crowd.run(now, 1);
    expect(heldBack(now)).toContain("already run 1000 processes on this machine");
    expect(crowd.sent).toEqual([]);
  });

  test("a tree that keeps more than maxTreeProcesses running is stopped with memory to spare, whatever it starts next too", () => {
    const id = registered(), now = Date.now();
    const procs = Array.from({ length: 250 }, (_, n) => proc(4_000_001 + n, 1, { commands: [id], bytes: 1 }));
    const crowd = scripted(() => procs, pid => pid * 10, () => reading(20));
    crowd.run(now, 25);
    expect(crowd.sent.filter(sent => sent.startsWith("SIGTERM"))).toHaveLength(250);
    expect(takeStops("c")[0]?.reason).toContain("runaway processes: it had 250 processes running at once");
    procs.splice(0, 250, proc(5_000_000, 1, { commands: [id], bytes: 1 }));
    crowd.run(now + 60_000, 1);
    expect(crowd.sent.at(-1)).toBe("SIGKILL 5000000");
  });

  test("a stop is recorded for its own home only", () => {
    const id = registered();
    recordStop(id, "why", Date.now());
    process.env.ORCA_HOME = "/somewhere/else";
    expect(takeStops("c")).toEqual([]);
    process.env.ORCA_HOME = home.path();
    expect(takeStops("c").map(stop => stop.id)).toEqual([id]);
  });
});

test("this machine's own readings are sane and a process is found with its start and its marks", async () => {
  const now = system().reading();
  expect(now !== null && now.available > 0 && now.available < now.total).toBe(true);
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(5000)"], { env: { ...process.env, [COMMAND_ENV]: "outer,inner" }, stdout: "ignore", stderr: "ignore" });
  commandStarted("none", child.pid);
  try {
    await Bun.sleep(200);
    const found = system().processes().find(p => p.pid === child.pid);
    expect({ ppid: found?.ppid, started: found?.started, marks: found?.commands }).toEqual({ ppid: process.pid, started: system().startOf(child.pid) ?? -1, marks: ["outer", "inner"] });
    expect(found?.bytes ?? 0).toBeGreaterThan(1024 ** 2);
  } finally { child.kill(); await child.exited; }
  expect(system().startOf(child.pid)).toBeNull();
});

test("linux: memory with swap and stalls, and a process whose name holds brackets", () => {
  const meminfo = "MemTotal:       1000 kB\nMemFree: 10 kB\nMemAvailable:    400 kB\nSwapTotal: 500 kB\nSwapFree:        100 kB\n";
  const psi = (full: string): string => `some avg10=60.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`;
  expect(readingFrom(meminfo, psi("41.50"))).toEqual({ total: 1000 * 1024, available: 400 * 1024, headroom: 500 * 1024, pressure: "critical" });
  expect([readingFrom(meminfo, psi("12.00"))?.pressure, readingFrom(meminfo, null)?.pressure, readingFrom("", null)]).toEqual(["warning", "normal", null]);
  expect(parseStat("42 (a) b (c)) S 7 9 9 34816 9 0 0 0 0 0 0 0 0 0 20 0 1 0 5555 1 1")).toEqual({ ppid: 7, pgid: 9, terminal: true, started: 5555 });
});


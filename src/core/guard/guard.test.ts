import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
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
import { commandEnv } from "./gate";
import { MemoryGuard, type Signal } from "./guard";
import { MemoryLevel, type Level } from "./level";
import { parseStat, readingFrom } from "./linux";
import { claimLaunch, commandStarted, heldBack, holdLease, launchedAs, launchFailed, leaseHeld, recordStop, roots, serveLaunch, takeStops, writeHeld } from "./registry";
import { system } from "./system";
import { commandTrees, fastestGrowing } from "./trees";
import { COMMAND_ENV, commandIds, GUARD_ENV, type Pressure, type Proc, type Reading, type System } from "./types";

const GB = 1024 ** 3;
const TOTAL = 24 * GB;
const reading = (available: number, pressure: Pressure = "normal"): Reading => ({ total: TOTAL, available: available * GB, headroom: available * GB, pressure });
const settings = { memoryGuard: true, memoryFloorPercent: 5, maxCommandProcesses: 1000 };

const shared = process.env[GUARD_ENV];
beforeEach(() => { process.env[GUARD_ENV] = mkdtempSync(join(tmpdir(), "orca-guard-")); });
afterEach(() => { process.env[GUARD_ENV] = shared; });

describe("the memory level", () => {
  const from = (points: [number, number][]) => (second: number): number => {
    const next = points.findIndex(([at]) => at >= second);
    const b = points[next] ?? points.at(-1) ?? [0, 0], a = points[next - 1] ?? b;
    return b[0] === a[0] || next === -1 ? b[1] : a[1] + (b[1] - a[1]) * (second - a[0]) / (b[0] - a[0]);
  };
  function levels(points: [number, number][], pressure: Pressure): { seen: Level[]; at: (level: Level) => number | null } {
    const level = new MemoryLevel(), curve = from(points), end = points.at(-1)?.[0] ?? 0;
    const seen: Level[] = [], first = new Map<Level, number>();
    for (let second = 0; second <= end; second += 0.5) {
      const now = level.add(reading(curve(second), pressure), second * 1000, 0.05).level;
      if (seen.at(-1) !== now) seen.push(now);
      if (!first.has(now)) first.set(now, second);
    }
    return { seen, at: wanted => first.get(wanted) ?? null };
  }

  const cases: [string, [number, number][], Pressure, Level[]][] = [
    ["a fast rise with lots free", [[0, 20], [10, 10], [20, 10]], "normal", ["ok"]],
    ["a build's spike that stops above the floor", [[0, 8], [3, 5], [20, 5]], "normal", ["ok"]],
    ["a spike into low memory that stops and frees again", [[0, 5], [2, 3], [4, 3], [6, 8], [20, 8]], "normal", ["ok"]],
    ["a slow leak: warned at twice the floor, critical at the floor", [[0, 4], [600, 0.5]], "normal", ["ok", "warning", "critical"]],
    ["a runaway", [[0, 12], [12, 0]], "normal", ["ok", "warning", "critical"]],
    ["the system's own critical level holds work back but stops nothing by itself", [[0, 6], [20, 6]], "critical", ["ok", "warning"]],
    ["a machine that lives with the system's warning level", [[0, 6], [60, 6]], "warning", ["ok"]],
    ["memory that comes back", [[0, 2], [10, 2], [12, 12], [30, 12]], "normal", ["ok", "warning", "ok"]],
  ];
  for (const [name, points, pressure, wanted] of cases) test(name, () => { expect(levels(points, pressure).seen).toEqual(wanted); });

  test("a runaway of 1 GB/s is critical before memory is gone", () => {
    expect(levels([[0, 12], [12, 0]], "normal").at("critical")).toBeLessThan(12);
  });

  test("a reading that fails, and a gap such as sleep, fall back to ok", () => {
    const level = new MemoryLevel();
    for (let at = 0; at <= 5000; at += 500) level.add(reading(0.5), at, 0.05);
    expect(level.add(reading(0.5), 5500, 0.05).level).toBe("critical");
    expect(level.add(null, 6000, 0.05).level).toBe("ok");
    for (let at = 6500; at <= 12_000; at += 500) level.add(reading(0.5), at, 0.05);
    expect(level.add(reading(0.5), 60_000, 0.05).level).toBe("ok");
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
    ["a window it was started in", [proc(100, 40, { terminal: true, pgid: 90 }), proc(101, 100, { terminal: true, pgid: 90 })], [100, 101]],
  ];
  for (const [name, procs, wanted] of cases) test(name, () => {
    expect(commandTrees(procs, [root], [agent]).flatMap(tree => tree.members.map(member => member.pid)).sort((a, b) => a - b)).toEqual(wanted);
  });

  test("the fastest growing tree is picked, else one that holds a tenth of memory, else none", () => {
    const tree = (id: string, gigabytes: number) => ({ id, members: [], bytes: gigabytes * GB });
    const before = new Map([["big", 6 * GB], ["leak", GB], ["small", GB / 2]]);
    const picked = (...trees: ReturnType<typeof tree>[]): string | null => fastestGrowing(trees, before, TOTAL)?.tree.id ?? null;
    expect([picked(tree("big", 6), tree("leak", 2)), picked(tree("big", 6), tree("small", 0.5)), picked(tree("small", 0.5)), picked()]).toEqual(["leak", "big", null, null]);
  });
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

describe("at the limits", () => {
  const home = tempHome("guard");
  const signal = new AbortController().signal;

  async function context(): Promise<ToolContext> {
    const c = await createConversation(home.path(), "guarded");
    return { conversation: c.id, agent: "worker-x", role: "worker", branch: null, cwd: home.path(), data: home.path(), trusted: false, pluginSkills: [], guard: [], callId: "call", signal, model: "fake",
      provider: fakeProvider([]), settings: null, runtime: runtimeFor(c.id, "worker-x", async () => false), links: noLinks };
  }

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
    expect(String(await bash.run({ command: "kill -0 " + String(process.pid) }, ctx))).toBe("");
    const waiting = bash.run({ command: "sleep 0; echo resumed" }, ctx);
    await Bun.sleep(300);
    writeHeld(null, Date.now());
    expect(String(await waiting)).toContain("resumed");
    writeHeld("low", Date.now() - 60_000);
    expect(heldBack()).toBeNull();
  }, 15_000);

  function machine(real: System, available: () => number, bytes: (proc: Proc) => number): System {
    return { reading: () => reading(available()), startOf: real.startOf, processes: () => real.processes().map(p => ({ ...p, bytes: bytes(p) })) };
  }

  test("at the critical level only the growing command is stopped, its agent is told in the result, and the chat hears it once", async () => {
    const ctx = await context();
    const bystander = Bun.spawn(["sleep", "20"], { stdout: "ignore", stderr: "ignore", detached: true });
    const calm = bash.run({ command: "sleep 4; echo calm" }, ctx);
    const running = bash.run({ command: "sleep 21 & sleep 22" }, ctx);
    await Bun.sleep(300);
    const heavy = roots().commands.at(-1)?.pid ?? null;
    let now = Date.now();
    const guard = new MemoryGuard(machine(system(), () => 0.5, p => p.pgid === heavy ? (now % 100_000) * 1024 ** 2 : p.pid === bystander.pid ? 20 * GB : 1024), (pid, name) => { process.kill(pid, name); });
    try {
      for (let n = 0; n < 8; n++) { now += 500; guard.tick(now, settings); }
      const text = String(await running);
      expect(text).toContain("[stopped by orca's memory guard: the machine was almost out of memory (0.5 GB of 24.0 GB available)");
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
    const guard = new MemoryGuard({ reading: available, processes: procs, startOf }, signal);
    const run = (from: number, ticks: number): void => { for (let n = 0; n < ticks; n++) guard.tick(from + n * 500, settings); };
    return { sent, run };
  }

  const registered = (): string => commandIds(commandEnv({ conversation: "c", agent: "a", label: "leak", tool: "plugin" }).env[COMMAND_ENV]).at(-1) ?? "";

  test("a pid that changed hands between the scan and the signal is left alone; what ignores SIGTERM or is started after it is killed", () => {
    const id = registered(), now = Date.now();
    const procs = [proc(4_000_001, 1, { commands: [id], bytes: 4 * GB }), proc(4_000_002, 1, { commands: [id] })];
    const { sent, run } = scripted(() => procs, pid => pid === 4_000_002 ? 7 : pid * 10, () => reading(0.5));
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
    const user = scripted(() => [proc(70, 1, { bytes: 20 * GB }), mine], pid => pid * 10, () => reading(0.5));
    user.run(now, 20);
    const blind = scripted(() => [proc(4_000_001, 1, { commands: [id], bytes: 9 * GB })], pid => pid * 10, () => null);
    blind.run(now, 20);
    expect([user.sent, blind.sent, heldBack(now + 10_000)]).toEqual([[], [], null]);
  });

  test("too many processes started by agents hold new ones back, and nothing is stopped", () => {
    const id = registered(), now = Date.now();
    const crowd = scripted(() => Array.from({ length: 1000 }, (_, n) => proc(4_000_001 + n, 1, { commands: [id], bytes: 1 })), pid => pid * 10, () => reading(20));
    crowd.run(now, 3);
    expect(heldBack(now)).toContain("already run 1000 processes on this machine");
    expect(crowd.sent).toEqual([]);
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


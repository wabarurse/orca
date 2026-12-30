import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { paths, saveConfig } from "../../config";
import { tempHome } from "../../test/home";
import { createConversation } from "../conversations";
import { ensureDaemon } from "../daemon/client";
import { lockPath, writeStatus } from "../daemon/channel";
import { reloadRunningDaemons } from "../install";
import { ensureHost } from "../host/client";
import { defineBackground, definePlugin, noHooks, registerBuiltins } from "../plugins";
import type { Launch } from "../plugins/types";
import { CHAIN_ENV, CHAIN_WINDOW_MS, nextChain } from "./chain";
import { refuse } from "./refusal";
import { readRun } from "./runs";
import { runtimeFor } from "./runtime";
import { selfCommand, type Entry } from "./self";

const MAIN = resolve(import.meta.dir, "../../cli/main.ts");
const ORCA = ["/opt/orca"];
const chainOf = (length: number, at = Date.now()): string => Array.from({ length }, () => String(at)).join(",");

describe("only a command that is really orca is started again", () => {
  const link = join(mkdtempSync(join(tmpdir(), "orca-self-")), "orca");
  symlinkSync(MAIN, link);
  const source: Entry = { forced: null, compiled: false, executable: "/bin/bun", script: MAIN };
  const accepted: [string, Entry, string[]][] = [
    ["orca's own main.ts", source, ["/bin/bun", MAIN]],
    ["a link to main.ts", { ...source, script: link }, ["/bin/bun", link]],
    ["the compiled binary", { ...source, compiled: true, executable: "/opt/orca", script: "/$bunfs/root/orca" }, ORCA],
    ["an explicit ORCA_SELF, whatever the script", { ...source, forced: JSON.stringify(ORCA), script: "/tmp/x/d3.ts" }, ORCA],
  ];
  for (const [name, entry, argv] of accepted) test(`accepts ${name}`, () => { expect(selfCommand(entry)).toEqual({ ok: true, data: argv }); });

  const refused: [string, Entry, string][] = [
    ["a script that imports orca", { ...source, script: "/tmp/x/d3.ts" }, "/tmp/x/d3.ts is not orca"],
    ["another main.ts", { ...source, script: "/tmp/x/src/cli/main.ts" }, "/tmp/x/src/cli/main.ts is not orca"],
    ["a script compiled into its own binary", { ...source, executable: "/tmp/x/d3", script: "/$bunfs/root/d3" }, "is not orca"],
    ["a broken ORCA_SELF", { ...source, forced: "orca" }, "ORCA_SELF must be a JSON list"],
  ];
  for (const [name, entry, error] of refused) test(`refuses ${name}`, () => {
    const self = selfCommand(entry);
    expect(self.ok ? "" : self.error).toContain(error);
  });
});

test("a launch chain counts the last minutes only: agents that pull every few minutes never reach the limit, a loop does", () => {
  const now = 10 * CHAIN_WINDOW_MS;
  const cases: [string | undefined, string | null][] = [
    [undefined, String(now)],
    ["", String(now)],
    [chainOf(2, now - 5), `${String(now - 5)},${String(now - 5)},${String(now)}`],
    [chainOf(3, now - 5), null],
    [chainOf(30, now - CHAIN_WINDOW_MS), String(now)],
    ["1,x", null],
  ];
  const paced = (count: number, everyMs: number): number => {
    let chain: string | undefined;
    for (let n = 0; n < count; n++) {
      const next = nextChain(chain, 8, now + n * everyMs);
      if (!next.ok) return n;
      chain = next.data;
    }
    return count;
  };
  expect({ pulls: paced(500, 60_000), loop: paced(500, 1000), loaded: paced(500, 20_000) }).toEqual({ pulls: 500, loop: 8, loaded: 8 });
  expect(cases.map(([chain]) => { const next = nextChain(chain, 3, now); return next.ok ? next.data : null; })).toEqual(cases.map(([, next]) => next));
});

async function markOld(conversation: string, pid: number): Promise<void> {
  const at = new Date().toISOString();
  mkdirSync(lockPath(conversation), { recursive: true });
  writeFileSync(join(lockPath(conversation), "owner.json"), JSON.stringify({ pid, since: at, project: conversation }));
  await writeStatus(conversation, { pid, run: "old", build: "old", antigravity: false, antigravityRevision: 0, state: "idle", since: at, turns: 0, error: null, contextTokens: null, phase: null, plugins: {} });
}

const standIn = () => Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });

describe("starting the daemon, the plugin host and agents", () => {
  const home = tempHome("launch-limits");
  const launches: Launch[] = [];
  const runner = { name: "window", alive: async () => null, stop: async () => undefined, attach: async () => ({ ok: false as const, error: "no window" }),
    start: async (launch: Launch) => { launches.push(launch); throw new Error("recorded, not started"); } };
  afterEach(() => {
    launches.length = 0;
    for (const name of [CHAIN_ENV, "ORCA_SELF", "ORCA_HOST"]) Reflect.deleteProperty(process.env, name);
    registerBuiltins([]);
  });

  async function chat() {
    registerBuiltins([{ name: "window", dir: join(paths.root, "window"), ui: null,
      index: async () => ({ default: definePlugin({ name: "window", description: "window", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
        provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
      background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner, stop: null, remove: null }) }) }]);
    await saveConfig({ plugins: ["window"], runner: "window" });
    return createConversation(home.path(), "chat");
  }

  const spawnAgent = (conversation: string) => runtimeFor(conversation, "orchestrator", async () => false)
    .spawn({ bundle: "worker", branch: "one", brief: "work", fresh: false, images: [], runner: null, model: null, effort: null });

  async function starts(conversation: string): Promise<string[]> {
    const said = (error: unknown): string => String(error);
    const daemon = await ensureDaemon(conversation, null).then(r => r.ok ? "started" : r.error, said);
    const agent = await spawnAgent(conversation).then(() => "started", said);
    const fresh = await createConversation(home.path(), "no host yet");
    process.env.ORCA_HOST = "process";
    const spawned = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("recorded, not started"); });
    try {
      const host = await ensureHost(fresh.id).then(r => r.ok ? "started" : r.error, said);
      return [daemon, agent, host, `${String(spawned.mock.calls.length)} hosts`];
    } finally { spawned.mockRestore(); }
  }

  test("a script that imports orca starts none of them and is told what to do", async () => {
    const c = await chat();
    const [daemon, agent, host, hosts] = await starts(c.id);
    for (const said of [daemon, agent, host]) expect(said).toContain(`${import.meta.path} is not orca`);
    expect({ launches: launches.length, hosts, run: (await readRun(c.id, "worker-one"))?.state }).toEqual({ launches: 0, hosts: "0 hosts", run: "failed" });
  });

  test("each launch hands on a longer chain, and a chain at maxLaunchDepth starts nothing", async () => {
    process.env.ORCA_SELF = JSON.stringify(ORCA);
    process.env[CHAIN_ENV] = chainOf(7);
    const c = await chat();
    await starts(c.id);
    expect(launches.map(launch => [launch.argv.slice(0, 2), launch.env[CHAIN_ENV]?.split(",").length])).toEqual([[["/opt/orca", "daemon"], 8], [["/opt/orca", "agent"], 8]]);

    process.env[CHAIN_ENV] = chainOf(8);
    launches.length = 0;
    const other = await createConversation(home.path(), "other");
    const [daemon, agent, host, hosts] = await starts(other.id);
    for (const said of [daemon, agent, host]) expect(said).toContain("8 deep within 5 minutes");
    expect({ launches: launches.length, hosts }).toEqual({ launches: 0, hosts: "0 hosts" });
  });

  test("a pull run by a deep agent restarts daemons on a fresh chain, and a restart that fails says why", async () => {
    process.env.ORCA_SELF = JSON.stringify(ORCA);
    process.env[CHAIN_ENV] = chainOf(8);
    const c = await chat();
    const daemon = standIn();
    await markOld(c.id, daemon.pid);
    const said: string[] = [];
    await reloadRunningDaemons({ build: "new", conversations: async () => [c.id], sleep: async () => { daemon.kill(); await daemon.exited; }, write: text => { said.push(text); } });
    expect(launches.map(launch => launch.env[CHAIN_ENV]?.split(",").length)).toEqual([1]);
    expect(said.join("\n")).toContain("its daemon stopped and did not start again: recorded, not started");
  });
});

describe("a pull over many chats", () => {
  const home = tempHome("launch-pull");

  test("it restarts ten at once and the rest one by one, and waits out a refusal instead of leaving a chat stopped", async () => {
    const chats: string[] = [];
    for (let n = 0; n < 12; n++) chats.push((await createConversation(home.path(), `pull ${String(n)}`)).id);
    const daemon = standIn();
    for (const id of chats) await markOld(id, daemon.pid);
    const waits: number[] = [], asked = new Map<string, number>();
    await reloadRunningDaemons({ build: "new", conversations: async () => chats, startWaitMs: 0, write: () => undefined,
      sleep: async ms => { waits.push(ms); if (ms === 250) { daemon.kill(); await daemon.exited; } },
      start: async id => { asked.set(id, (asked.get(id) ?? 0) + 1); return id === chats[3] && asked.get(id) === 1 ? refuse("too many starts") : { ok: true, data: 1 }; } });
    expect(waits.filter(ms => ms > 250).sort((a, b) => a - b)).toEqual([3000, 5000, 6000]);
    expect(chats.map(id => asked.get(id))).toEqual(chats.map((_, n) => n === 3 ? 2 : 1));
  });
});

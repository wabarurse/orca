import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, paths, saveConfig, type Result } from "../../config";
import { fakeProvider } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation, type Conversation } from "../conversations";
import { daemonPid, lockPath } from "../daemon/channel";
import { ensureDaemon, startOnce, stopDaemon } from "../daemon/client";
import { stopHost } from "../host/client";
import { pending, put } from "../inbox";
import { pidAlive, tryStorageLock } from "../lock";
import { pluginHash, registerBuiltins } from "../plugins/loader";
import { noLinks } from "../plugins/testing";
import { defineBackground, definePlugin, noHooks, type Launch, type Runner } from "../plugins/types";
import type { ToolContext } from "../tools/registry";
import { inbox } from "../tools/inbox";
import { subagent } from "../tools/subagent";
import { openTranscript } from "../transcript";
import { launchCommand } from "./launch";
import { plainRunner } from "./plain";
import { live, liveWith, newRun, readRun, writeRun, type RunRecord } from "./runs";
import { runtimeFor, stopAgent } from "./runtime";

const main = resolve(import.meta.dir, "../../cli/main.ts");
const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const text = (t: string) => ({ type: "text", text: t, citations: null });

async function until(check: () => Promise<boolean> | boolean, tries = 300): Promise<boolean> {
  for (let i = 0; i < tries; i++) { if (await check()) return true; await Bun.sleep(100); }
  return false;
}

function install(runner: Runner): void {
  registerBuiltins([{ name: runner.name, dir: join(paths.root, runner.name), ui: null,
    index: async () => ({ default: definePlugin({ name: runner.name, description: runner.name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
      provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
    background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner, stop: null, remove: null }) }) }]);
}

describe("an agent is started once", () => {
  const home = tempHome("agent-once");
  const agents: number[] = [];
  const gates: string[] = [];
  afterEach(async () => {
    for (const gate of gates.splice(0)) writeFileSync(gate, "");
    await until(() => agents.every(pid => !pidAlive(pid)), 100);
    for (const pid of agents.splice(0)) if (pidAlive(pid)) process.kill(pid);
    registerBuiltins([]);
    await saveConfig({ plugins: [], runner: "plain" });
  });
  afterAll(() => {
    delete process.env.ORCA_SCRIPTED;
    delete process.env.ORCA_SELF;
  });

  type Order = "the agent writes its pid before the runner returns" | "the runner returns before the agent boots";

  async function stage(branch: string, order: Order, after: unknown[][]) {
    const repo = join(home.path(), `repo-${branch}`), scripts = join(home.path(), "scripts"), gate = join(home.path(), `${branch}.gate`), agent = `worker-${branch}`;
    mkdirSync(repo, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) Bun.spawnSync(["git", ...args], { cwd: repo });
    writeFileSync(join(scripts, `${agent}.json`), JSON.stringify([[tool("gate", "bash", { command: `while [ ! -e '${gate}' ]; do sleep 0.1; done` })], ...after]));
    gates.push(gate);
    process.env.ORCA_SCRIPTED = scripts;
    process.env.ORCA_SELF = JSON.stringify([process.execPath, main]);
    const c = await createConversation(repo, branch);
    const seen = { starts: 0 };
    const waiting: (() => Promise<void>)[] = [];
    const boot = async (launch: Launch): Promise<void> => {
      const command = await launchCommand(launch);
      Bun.spawn(command.argv, { cwd: launch.cwd, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    };
    install({ name: "window", alive: async () => null, stop: async () => undefined, attach: async () => fail("no window"),
      start: async launch => {
        seen.starts++;
        if (order === "the runner returns before the agent boots") waiting.push(() => boot(launch));
        else { await boot(launch); await until(async () => (await readRun(c.id, agent))?.pid !== null); }
        return { handle: "window-1", pid: null };
      } });
    await saveConfig({ plugins: ["window"], runner: "plain" });
    const runtime = runtimeFor(c.id, "orchestrator", async () => false);
    const ctx: ToolContext = { conversation: c.id, agent: "orchestrator", role: "orchestrator", branch: null, cwd: repo, data: home.path(), trusted: false, pluginSkills: [], guard: [],
      callId: "call", signal: new AbortController().signal, model: "fake-model", provider: fakeProvider([]), settings: null, runtime, links: noLinks };
    const spawn = (brief: string) => subagent.run({ action: "spawn", branch, brief, runner: "window" }, ctx);
    const inGate = async (): Promise<boolean> => {
      for (const start of waiting.splice(0)) await start();
      const reached = await until(async () => (await readRun(c.id, agent))?.lastTool === "bash");
      const pid = (await readRun(c.id, agent))?.pid ?? null;
      if (pid !== null) agents.push(pid);
      return reached;
    };
    const briefs = (): string[] => {
      const transcript = openTranscript(paths.transcript(c.id, agent));
      return transcript.all().flatMap(e => e.type === "message" ? e.inbox.map(m => m.text) : []);
    };
    return { c, agent, repo, ctx, runtime, spawn, seen, inGate, briefs, open: (): void => { writeFileSync(gate, ""); } };
  }

  const orders: Order[] = ["the agent writes its pid before the runner returns", "the runner returns before the agent boots"];
  for (const [index, order] of orders.entries()) {
    test(`a runner that cannot tell the pid: when ${order}, the record keeps the runner's handle and the agent's pid, and a second spawn is a message`, async () => {
      const s = await stage(`order-${index}`, order, [[text("done")]]);
      const log = join(paths.logs(s.c.id), `${s.agent}.log`);
      const first = await s.spawn("first brief");
      const reached = await s.inGate();
      const record = await readRun(s.c.id, s.agent);
      const alive = record !== null && record.pid !== null && pidAlive(record.pid);
      const listed = (await s.runtime.agents()).map(a => `${a.agent} ${a.state}`);
      const second = await s.spawn("second brief");
      const starts = s.seen.starts;
      s.open();
      const ended = await until(async () => { const run = await readRun(s.c.id, s.agent); return run !== null && run.state === "exited"; });
      expect({ first, reached, handle: record?.handle, alive, listed, second, starts, ended, briefs: s.briefs() }).toEqual({
        first: `${s.agent} started (bundle worker, log ${log})`, reached: true, handle: "window-1", alive: true, listed: [`${s.agent} running`],
        second: `${s.agent} got the brief as a message (bundle worker, log ${log})`, starts: 1, ended: true, briefs: ["first brief", "second brief"] });
    }, 90_000);
  }

  test("a message sent while the agent's worktree is still being made is accepted and the agent reads it", async () => {
    const s = await stage("early", "the agent writes its pid before the runner returns", [[text("done")]]);
    const reached = join(home.path(), "checkout.reached"), checkout = join(home.path(), "checkout.gate");
    gates.push(checkout);
    mkdirSync(join(s.repo, ".git", "hooks"), { recursive: true });
    writeFileSync(join(s.repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${reached}'\ni=0\nwhile [ ! -e '${checkout}' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n`, { mode: 0o755 });
    const spawned = s.spawn("the brief");
    const waiting = await until(() => existsSync(reached));
    const recorded = await readRun(s.c.id, s.agent);
    const sent = await inbox.run({ to: s.agent, text: "early word" }, { ...s.ctx, agent: "worker-sender", role: "worker" }).catch(String);
    writeFileSync(checkout, "");
    await spawned;
    const booted = await s.inGate();
    s.open();
    await until(async () => (await readRun(s.c.id, s.agent))?.state === "exited");
    expect({ waiting, recorded, sent, booted, briefs: s.briefs() }).toEqual({ waiting: true, recorded: null, sent: `sent to ${s.agent}`, booted: true, briefs: ["early word", "the brief"] });
  }, 90_000);

  test("a second process for an agent that is alive refuses to start: the record and the transcript stay as they were, and its inbox reaches the live agent", async () => {
    const s = await stage("twice", "the agent writes its pid before the runner returns", [[text("done")]]);
    await s.spawn("first brief");
    expect(await s.inGate()).toBe(true);
    const record = await readRun(s.c.id, s.agent);
    if (record === null) throw new Error("no run record");
    const files = (): string[] => [join(paths.runs(s.c.id), `${s.agent}.json`), paths.transcript(s.c.id, s.agent), join(home.path(), "scripts", `${s.agent}.json`)].map(file => readFileSync(file, "utf8"));
    const before = files();
    await put(s.c.id, s.agent, "orchestrator", "for the live agent", { images: [], delivery: "steer" });
    const copy = Bun.spawn([process.execPath, main, "agent", "--conversation", s.c.id, "--agent", s.agent, "--run", record.run, "--bundle", "worker", "--branch", "twice", "--cwd", paths.worktree(s.c.id, "twice")],
      { cwd: s.repo, env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const exited = await until(() => copy.exitCode !== null, 250);
    const refused = { exited, code: copy.exitCode, same: JSON.stringify(files()) === JSON.stringify(before), queued: (await pending(s.c.id, s.agent)).map(item => item.message.text) };
    s.open();
    if (!exited) copy.kill();
    const said = await new Response(copy.stdout).text();
    await until(async () => (await readRun(s.c.id, s.agent))?.state === "exited");
    expect({ ...refused, said: said.replace(/ since [^)]*/, ""), briefs: s.briefs() }).toEqual({ exited: true, code: 70, same: true, queued: ["for the live agent"],
      said: `${s.agent} already runs in another process (pid ${record.pid} (${s.c.id})); this start is refused\n`, briefs: ["first brief", "for the live agent"] });
  }, 90_000);

  test("a run that was replaced writes nothing more: its tool, report and exit leave the newer run's record alone", async () => {
    const s = await stage("stale", "the agent writes its pid before the runner returns", [[tool("report", "inbox", { to: "orchestrator", text: "done" })], [tool("after", "bash", { command: "true" })], [text("bye")]]);
    await s.spawn("first brief");
    expect(await s.inGate()).toBe(true);
    const old = await readRun(s.c.id, s.agent);
    const newer = { ...newRun({ conversation: s.c.id, agent: s.agent, role: "worker", bundle: "worker", branch: "stale", runner: "window" }), handle: "window-2" };
    await writeRun(newer);
    s.open();
    expect(await until(() => old !== null && old.pid !== null && !pidAlive(old.pid))).toBe(true);
    expect((await pending(s.c.id, "orchestrator")).map(item => item.message.text)).toEqual(["done"]);
    expect(await readRun(s.c.id, s.agent)).toEqual(newer);
  }, 90_000);
});

describe("a daemon is started once", () => {
  const home = tempHome("daemon-once");
  const held: (() => Promise<void>)[] = [];
  const children: { kill: () => void }[] = [];
  const conversations: string[] = [];
  afterEach(async () => {
    for (const release of held.splice(0)) await release();
    for (const conversation of conversations.splice(0)) {
      await stopDaemon(conversation);
      expect(await until(async () => await daemonPid(conversation) === null)).toBe(true);
      await stopHost(conversation);
    }
    registerBuiltins([]);
    await saveConfig({ plugins: [], runner: "plain", approved: [] });
  });
  afterAll(() => {
    for (const child of children) child.kill();
    delete process.env.ORCA_SCRIPTED;
    delete process.env.ORCA_SELF;
  });

  async function slowRunner(name: string) {
    process.env.ORCA_SELF = JSON.stringify([process.execPath, main]);
    const c = await createConversation(home.path(), name);
    const seen = { starts: 0 };
    const gate = Promise.withResolvers<null>();
    install({ name: "window", alive: async () => null, stop: async () => undefined, attach: async () => fail("no window"),
      start: async launch => {
        seen.starts++;
        await gate.promise;
        const release = await tryStorageLock(lockPath(launch.conversation), launch.conversation);
        if (release !== null) held.push(release);
        return { handle: "window-1", pid: null };
      } });
    await saveConfig({ plugins: ["window"], runner: "window" });
    return { c, seen, comesUp: (): void => { gate.resolve(null); } };
  }

  test("five callers at once with a slow runner: one launch, and every caller gets the daemon it brought up", async () => {
    const s = await slowRunner("five");
    const calls = Array.from({ length: 5 }, () => ensureDaemon(s.c.id, null));
    await until(() => s.seen.starts === 5, 10);
    s.comesUp();
    expect(await Promise.all(calls)).toEqual(Array.from({ length: 5 }, (): Result<number> => ({ ok: true, data: process.pid })));
    expect(s.seen.starts).toBe(1);
  }, 30_000);

  test("a start in flight in another process is waited for, not doubled; once that process is gone its marker blocks nothing", async () => {
    const s = await slowRunner("marker");
    const other = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
    children.push(other);
    const marker = join(paths.daemon(s.c.id), "starting");
    mkdirSync(marker, { recursive: true });
    writeFileSync(join(marker, "owner.json"), JSON.stringify({ pid: other.pid, since: new Date().toISOString(), project: s.c.id }));
    const joined = ensureDaemon(s.c.id, null);
    await until(() => s.seen.starts > 0, 10);
    expect(s.seen.starts).toBe(0);
    other.kill();
    await other.exited;
    expect(await joined).toEqual({ ok: false, error: "another start of this chat's daemon ended without a daemon; see the orchestrator log" });
    expect(s.seen.starts).toBe(0);
    s.comesUp();
    expect(await ensureDaemon(s.c.id, null)).toEqual({ ok: true, data: process.pid });
    expect(s.seen.starts).toBe(1);
  }, 30_000);

  test("a runner that never returns holds a start for its limit only: the caller is told, and the next call launches again", async () => {
    const s = await slowRunner("hung");
    const first = await startOnce(s.c.id, home.path(), null, 1000);
    expect(first).toEqual({ ok: false, error: `the window runner did not start the daemon within 1 s; see ${join(paths.logs(s.c.id), "orchestrator.log")}` });
    const second = startOnce(s.c.id, home.path(), null, 1000);
    expect(await until(() => s.seen.starts === 2, 50)).toBe(true);
    s.comesUp();
    expect(await second).toEqual({ ok: true, data: process.pid });
  }, 30_000);

  test("two orca processes that send to one chat at the same moment start its daemon once", async () => {
    const dir = join(paths.plugins, "slowstart"), scripts = join(home.path(), "scripts"), starts = join(home.path(), "starts.txt");
    mkdirSync(dir, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, "orchestrator.json"), JSON.stringify([[text("one")], [text("two")]]));
    writeFileSync(join(dir, "index.ts"), `import { definePlugin, noHooks } from "orca/plugin";
export default definePlugin({ name: "slowstart", description: "slowstart", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [],
  retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" });
`);
    writeFileSync(join(dir, "background.ts"), `import { appendFileSync } from "node:fs";
import { defineBackground, launchCommand } from "orca/plugin";
export default defineBackground({ watchers: [], memory: null, stop: null, remove: null, runner: { name: "slowstart",
  start: async launch => {
    appendFileSync(${JSON.stringify(starts)}, launch.agent + "\\n");
    await Bun.sleep(1500);
    const command = await launchCommand(launch);
    Bun.spawn(command.argv, { cwd: launch.cwd, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();
    return { handle: "slowstart", pid: null };
  },
  alive: async () => null, stop: async () => undefined, attach: async () => ({ ok: false, error: "no window" }) } });
`);
    await saveConfig({ plugins: ["slowstart"], runner: "slowstart", approved: [`slowstart@${await pluginHash(dir)}`] });
    const c: Conversation = await createConversation(home.path(), "two-senders");
    conversations.push(c.id);
    const env = { ...process.env, ORCA_SCRIPTED: scripts, ORCA_SELF: JSON.stringify([process.execPath, main]) };
    const senders = ["first", "second"].map(word => Bun.spawn([process.execPath, main, "msg", word, "--conversation", c.id], { cwd: home.path(), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    children.push(...senders);
    const said = await Promise.all(senders.map(async sender => `${await sender.exited} ${await new Response(sender.stdout).text()}${await new Response(sender.stderr).text()}`));
    expect(said).toEqual([`0 sent to ${c.id}\n`, `0 sent to ${c.id}\n`]);
    expect(readFileSync(starts, "utf8")).toBe("orchestrator\n");
    expect(await daemonPid(c.id)).not.toBeNull();
  }, 60_000);
});

describe("a run is live only while its own process runs", () => {
  const home = tempHome("live-identity");
  const now = Date.parse("2026-12-04T22:00:00.000Z");
  const at = (offsetMs: number): string => new Date(now + offsetMs).toISOString();
  const record = (patch: Partial<RunRecord>): RunRecord => ({ ...newRun({ conversation: "c", agent: "worker-x", role: "worker", bundle: "worker", branch: "x", runner: "plain" }), pid: process.pid, ...patch });

  const cases: { name: string; patch: Partial<RunRecord>; started: number | null; live: boolean }[] = [
    { name: "a reported worker still waiting for messages", patch: { state: "reported", pidSince: at(0) }, started: now - 1000, live: true },
    { name: "a reported worker that ended", patch: { state: "reported", pidSince: at(0), endedAt: at(60_000) }, started: now - 1000, live: false },
    { name: "a running record that has an end", patch: { state: "running", pidSince: at(0), endedAt: at(60_000) }, started: now - 1000, live: false },
    { name: "a pid reused by a process started after the agent wrote it", patch: { state: "reported", pidSince: at(0) }, started: now + 3_600_000, live: false },
    { name: "a start time ps cannot tell", patch: { state: "running", pidSince: at(0) }, started: null, live: true },
    { name: "an old record without a start, not ended", patch: { state: "running", pidSince: null }, started: now + 3_600_000, live: true },
    { name: "an old record without a start, ended", patch: { state: "reported", pidSince: null, endedAt: at(0) }, started: now - 1000, live: false },
    { name: "a stopped run", patch: { state: "stopped", pidSince: at(0) }, started: now - 1000, live: false },
  ];
  for (const c of cases) test(`${c.name}: live is ${String(c.live)}`, () => {
    expect(liveWith(record(c.patch), () => c.started)).toBe(c.live);
  });

  test("a record written before pidSince existed reads with pidSince null", async () => {
    const c = await createConversation(home.path(), "old-record");
    const { pidSince, ...old } = record({ conversation: c.id, state: "running" });
    expect(pidSince).toBeNull();
    mkdirSync(paths.runs(c.id), { recursive: true });
    writeFileSync(join(paths.runs(c.id), "worker-x.json"), JSON.stringify(old));
    expect(await readRun(c.id, "worker-x")).toEqual({ ...old, pidSince: null });
  });

  test("stopping a finished agent whose pid now belongs to another process signals nothing", async () => {
    const c = await createConversation(home.path(), "reused-pid");
    const other = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      const pid = other.pid;
      const stale = record({ conversation: c.id, state: "reported", pid, handle: String(pid), pidSince: new Date(Date.now() - 3_600_000).toISOString() });
      await writeRun(stale);
      expect(live(stale)).toBe(false);
      expect(await stopAgent(c.id, "worker-x")).toBe("worker-x is not running (reported)");
      await plainRunner.stop(c.id, "worker-x");
      await Bun.sleep(200);
      expect(other.exitCode).toBeNull();
      expect(pidAlive(pid)).toBe(true);
      expect((await readRun(c.id, "worker-x"))?.state).toBe("reported");
    } finally { other.kill(); }
  });
});

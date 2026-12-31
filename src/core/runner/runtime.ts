import { existsSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { currentTrace, type TraceParent } from "../../api";
import { emitCore } from "../events";
import { fail, loadConfig, ok, paths, saveConfig, type Result } from "../../config";
import { askUser } from "../confirm";
import { readConversation } from "../conversations";
import { put } from "../inbox";
import { assemble } from "../plugins/assemble";
import { checkAgentModel, chooseAgentModel, describeAgentModel } from "../agent-model";
import { enabledOf, hostRegistry, remoteRunner } from "../host/remote";
import type { Runner } from "../plugins/types";
import { settled, type AgentInfo, type AgentListing, type Runtime, type Spawned, type SpawnRequest } from "../tools/registry";
import { agentEnv } from "../tools/bash";
import { ensureDataDirs } from "../bubbles";
import { trustState } from "../trust";
import { plainRunner } from "./plain";
import { beginRun, held, listRuns, live, liveNow, newRun, pidPatch, readRun, running, updateOwnRun, whileSpawning, type RunRecord } from "./runs";
import { claimStart, heldText } from "../guard/gate";
import { heldBack, launchedAs, launchFailed } from "../guard/registry";
import { CHAIN_ENV, nextChain } from "./chain";
import { selfCommand } from "./self";
import { slug, workspaceFor } from "./worktree";

export async function runners(conversation: string): Promise<Runner[]> {
  const registry = await hostRegistry(conversation);
  const out: Runner[] = [plainRunner];
  if (!registry.ok) return out;
  for (const plugin of enabledOf(registry.data)) {
    const runner = plugin.manifest.contributes.runner;
    if (runner !== null) out.push(remoteRunner(conversation, runner.name));
  }
  return out;
}

export async function runnerNames(conversation: string): Promise<string[]> {
  return [...new Set((await runners(conversation)).map(r => r.name))];
}

export async function chooseRunner(conversation: string, name: string): Promise<Result<string>> {
  const names = await runnerNames(conversation);
  if (!names.includes(name)) return fail(`unknown runner ${name}; choose ${names.join(", ")}`);
  await saveConfig({ runner: name });
  return ok(name);
}

export async function selectedRunner(conversation: string): Promise<Runner> {
  const wanted = (await loadConfig()).runner;
  return (await runners(conversation)).find(r => r.name === wanted) ?? plainRunner;
}

export const toInfo = (run: RunRecord): AgentInfo => ({ agent: run.agent, role: run.role, bundle: run.bundle, branch: run.branch, state: run.state, pid: run.pid,
  runner: run.runner, startedAt: run.startedAt, endedAt: run.endedAt, log: run.log, lastTool: run.lastTool, model: run.model, effort: run.effort });

async function listing(run: RunRecord): Promise<AgentListing> {
  const active = await running(run);
  const state: AgentInfo["state"] = run.state === "running" && !active ? "exited" : run.state;
  const logAt = await stat(run.log).then(info => info.mtime.toISOString(), () => null);
  return { ...toInfo(run), state, active, logAt };
}

export async function launch(record: RunRecord, cwd: string, extra: string[], command: "agent" | "daemon" = "agent"): Promise<Result<RunRecord>> {
  const self = selfCommand();
  if (!self.ok) return notStarted(record, self.error);
  const chain = nextChain(process.env[CHAIN_ENV], (await loadConfig()).maxLaunchDepth, Date.now());
  if (!chain.ok) return notStarted(record, chain.error);
  const runner = (await runners(record.conversation)).find(r => r.name === record.runner) ?? plainRunner;
  const data = await ensureDataDirs(record.conversation);
  const argv = [...self.data, command, "--conversation", record.conversation, "--agent", record.agent, "--run", record.run, ...extra];
  await mkdir(paths.logs(record.conversation), { recursive: true, mode: 0o700 });
  const env = { ...agentEnv(record.conversation, record.agent, data.ok ? data.data : paths.data(record.conversation)), [CHAIN_ENV]: chain.data };
  const claimed = await claimStart(command);
  if (!claimed.ok) return notStarted(record, claimed.error);
  const { handle, pid } = await runner.start({ conversation: record.conversation, agent: record.agent, argv, cwd, env: { ...env, ...claimed.data.env }, log: record.log })
    .catch((error: unknown) => { launchFailed(claimed.data.id); throw error; });
  launchedAs(claimed.data.id, pid);
  return ok((await updateOwnRun(record, current => current.pid !== null ? { handle } : { handle, ...pidPatch(pid) })) ?? record);
}

async function notStarted(record: RunRecord, error: string): Promise<Result<RunRecord>> {
  await updateOwnRun(record, { state: "failed", endedAt: new Date().toISOString(), error });
  return fail(error);
}

export async function stopAgent(conversation: string, agent: string): Promise<string> {
  const run = await readRun(conversation, agent);
  if (run === null) return `no agent ${agent}`;
  if (!liveNow(run)) return `${agent} is not running (${run.state})`;
  const runner = (await runners(conversation)).find(r => r.name === run.runner) ?? plainRunner;
  await runner.stop(conversation, agent);
  await updateOwnRun(run, { state: "stopped", endedAt: new Date().toISOString() });
  await emitCore(conversation, "core/agent.stopped", { agent, role: run.role, branch: run.branch, state: "stopped" });
  return `stopped ${agent}`;
}

export async function stopAgents(conversation: string): Promise<string[]> {
  const running = (await listRuns(conversation)).filter(run => run.agent !== "orchestrator" && live(run));
  const stopped: string[] = [];
  for (const run of running) if ((await stopAgent(conversation, run.agent)).startsWith("stopped ")) stopped.push(run.agent);
  return stopped;
}

export async function showAgent(conversation: string, agent: string): Promise<string> {
  const run = await readRun(conversation, agent);
  if (run === null) return `no agent ${agent}`;
  if (!live(run)) return `${agent} is not running (${run.state})`;
  const runner = (await runners(conversation)).find(r => r.name === run.runner);
  if (runner === undefined) return `${agent} runs in ${run.runner}, which is off in this bubble`;
  const plan = await runner.attach(conversation, agent);
  if (!plan.ok) return plan.error;
  return plan.data.kind === "shown" ? plan.data.note : `${agent} runs in ${run.runner}; the user attaches with Enter on its Agents row`;
}

function spawnTrace(): TraceParent | null {
  const trace = currentTrace();
  return trace.traceId !== null && trace.parentSpanId !== null ? { traceId: trace.traceId, parentSpanId: trace.parentSpanId } : null;
}

async function workspaceStill(conversation: string, directory: string, branch: string, cwd: string): Promise<string> {
  return existsSync(cwd) ? cwd : settled(await workspaceFor(conversation, directory, branch));
}

function refuseWhileHeld(agent: string): void {
  const held = heldBack();
  if (held !== null) throw new Error(heldText(agent, held));
}

type Preparing = { conversation: string; agent: string; self: string; directory: string; bundle: Pick<RunRecord, "role"> & { name: string }; chosen: Pick<RunRecord, "model" | "effort">; request: SpawnRequest };

async function prepareRun({ conversation, agent, self, directory, bundle, chosen, request }: Preparing): Promise<{ record: RunRecord; made: string; begun: RunRecord }> {
  const available = await runnerNames(conversation);
  if (request.runner !== null && !available.includes(request.runner)) throw new Error(`unknown runner ${request.runner}; this bubble has ${available.join(", ")}`);
  if (request.model !== null || request.effort !== null) settled(await checkAgentModel(conversation, chosen));
  const made = settled(await workspaceFor(conversation, directory, request.branch));
  await put(conversation, agent, self, request.brief, { images: request.images, delivery: "steer" });
  const record = { ...newRun({ conversation, agent, role: bundle.role, bundle: bundle.name, branch: request.branch, runner: request.runner ?? (await selectedRunner(conversation)).name }), ...chosen, trace: spawnTrace() };
  return { record, made, begun: await beginRun(record) };
}

export function runtimeFor(conversation: string, self: string, confirm: (question: string) => Promise<boolean>): Runtime {
  return {
    async spawn(request: SpawnRequest): Promise<Spawned> {
      const meta = await readConversation(conversation);
      if (meta === null) throw new Error(`no conversation ${conversation}`);
      const trusted = await trustState(meta.directory) === "trusted";
      const shape = settled(await assemble({ conversation, agent: "check", bundle: request.bundle, branch: request.branch, cwd: meta.directory, directory: meta.directory, trusted }));
      const prefix = shape.bundle.name === "orchestrator" ? null : shape.bundle.name;
      if (prefix === null) throw new Error("the orchestrator bundle cannot be spawned");
      const agent = `${prefix}-${slug(request.branch)}`;
      const existing = await readRun(conversation, agent);
      const wanted = { model: request.model, effort: request.effort };
      const chosen = chooseAgentModel(existing, wanted);
      if (existing !== null && await held(existing)) {
        if (chosen.model !== existing.model || chosen.effort !== existing.effort)
          throw new Error(`${agent} is running on ${describeAgentModel(existing)}; stop it first to change its model or effort, or spawn without them to send the brief`);
        await put(conversation, agent, self, request.brief, { images: request.images, delivery: "steer" });
        return { ...toInfo(existing), state: "running", delivered: true };
      }
      refuseWhileHeld(agent);
      const { record, made, begun } = await whileSpawning(conversation, agent, () => prepareRun({ conversation, agent, self, directory: meta.directory, bundle: shape.bundle, chosen, request }));
      if (begun.run !== record.run) return { ...toInfo(begun), state: "running", delivered: true };
      const cwd = await workspaceStill(conversation, meta.directory, request.branch, made);
      const started = settled(await launch(record, cwd, ["--bundle", shape.bundle.name, "--branch", request.branch, "--cwd", cwd, ...(request.fresh ? ["--fresh"] : [])]));
      return { ...toInfo(started), delivered: false };
    },
    async agents() {
      return Promise.all((await listRuns(conversation)).filter(run => run.agent !== "orchestrator").map(listing));
    },
    stop: agent => stopAgent(conversation, agent),
    show: agent => showAgent(conversation, agent),
    confirm,
  };
}

export const fileConfirm = (conversation: string, agent: string, signal: AbortSignal) => (question: string): Promise<boolean> => askUser(conversation, agent, question, signal);

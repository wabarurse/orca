import { existsSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TraceParent } from "../../api";
import { parseJson, paths } from "../../config";
import { writeAtomic } from "../conversations";
import { lockHeld, lockOwner, ownerAlive, pidAlive, processStart, tryStorageLock, withStorageLock, type LockOwner } from "../lock";
import type { AgentInfo } from "../tools/registry";
import { z } from "zod";
import { RoleRecord } from "../roles";
import type { Role } from "../types";

export type RunState = AgentInfo["state"];
export type RunRecord = AgentInfo & { run: string; conversation: string; handle: string; reported: boolean; error: string | null; pidSince: string | null; trace: TraceParent | null };

const RunFile = z.object({
  agent: z.string(), role: RoleRecord, bundle: z.string(), branch: z.string(),
  state: z.enum(["starting", "running", "reported", "exited", "failed", "stopped"]), pid: z.number().nullable(), runner: z.string(),
  startedAt: z.string(), endedAt: z.string().nullable(), log: z.string(), lastTool: z.string().nullable(),
  run: z.string(), conversation: z.string(), handle: z.string(), reported: z.boolean(), error: z.string().nullable(),
  pidSince: z.string().nullable().default(null),
  model: z.string().nullable().default(null), effort: z.string().nullable().default(null),
  trace: z.object({ traceId: z.string(), parentSpanId: z.string() }).nullable().catch(null).default(null),
});

const file = (conversation: string, agent: string): string => join(paths.runs(conversation), `${agent}.json`);

export async function readRun(conversation: string, agent: string): Promise<RunRecord | null> {
  const f = Bun.file(file(conversation, agent));
  if (!(await f.exists())) return null;
  let text: string;
  try { text = await f.text(); } catch { return null; }
  const json = parseJson(text);
  const record = json.ok ? RunFile.safeParse(json.data) : null;
  return record !== null && record.success ? record.data : null;
}

const save = (record: RunRecord): Promise<void> => writeAtomic(file(record.conversation, record.agent), JSON.stringify(record, null, 2));

const serialized = <T>(conversation: string, agent: string, action: () => Promise<T>): Promise<T> => withStorageLock(`${file(conversation, agent)}.lock`, action);

async function replace(record: RunRecord, keep: (current: RunRecord) => Promise<boolean>): Promise<RunRecord> {
  await mkdir(paths.runs(record.conversation), { recursive: true, mode: 0o700 });
  return serialized(record.conversation, record.agent, async () => {
    const current = await readRun(record.conversation, record.agent);
    if (current !== null && await keep(current)) return current;
    await save(record);
    return record;
  });
}

export async function writeRun(record: RunRecord): Promise<void> {
  await replace(record, async () => false);
}

export function beginRun(record: RunRecord): Promise<RunRecord> {
  return replace(record, held);
}

type Patch = Partial<RunRecord> | ((current: RunRecord) => Partial<RunRecord>);

async function change(conversation: string, agent: string, run: string | null, patch: Patch): Promise<RunRecord | null> {
  if (!existsSync(file(conversation, agent))) return null;
  return serialized(conversation, agent, async () => {
    const current = await readRun(conversation, agent);
    if (current === null || (run !== null && current.run !== run)) return null;
    const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
    await save(next);
    return next;
  });
}

export function updateRun(conversation: string, agent: string, patch: Partial<RunRecord>): Promise<RunRecord | null> {
  return change(conversation, agent, null, patch);
}

export function updateOwnRun(owner: { conversation: string; agent: string; run: string }, patch: Patch): Promise<RunRecord | null> {
  return change(owner.conversation, owner.agent, owner.run, patch);
}

export async function listRuns(conversation: string): Promise<RunRecord[]> {
  const names = (await readdir(paths.runs(conversation)).catch((): string[] => [])).filter(name => name.endsWith(".json"));
  const runs = await Promise.all(names.map(name => readRun(conversation, name.slice(0, -5))));
  return runs.filter((r): r is RunRecord => r !== null).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export const cleanedPath = (conversation: string): string => join(paths.runs(conversation), "cleaned.txt");

function cleanedLines(conversation: string): { agent: string; branch: string }[] {
  let text: string;
  try { text = readFileSync(cleanedPath(conversation), "utf8"); } catch { return []; }
  return text.split("\n").filter(line => line.length > 0).map(line => {
    const [agent = "", branch = ""] = line.split("\t");
    return { agent, branch };
  });
}

const cleanedNames = (conversation: string): string[] => cleanedLines(conversation).map(line => line.agent);

export function agentNames(conversation: string): ReadonlySet<string> {
  let names: string[];
  try { names = readdirSync(paths.runs(conversation)); } catch { return new Set(); }
  const recorded = names.filter(name => name.endsWith(".json")).map(name => name.slice(0, -5));
  return new Set([...recorded, ...cleanedNames(conversation)].filter(name => name !== "orchestrator"));
}

export const cleanedBranch = (conversation: string, agent: string): string | null => cleanedLines(conversation).findLast(line => line.agent === agent)?.branch ?? null;

export function withRunLocks<T>(conversation: string, agents: string[], action: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...new Set(agents)].sort();
  if (first === undefined) return action();
  return serialized(conversation, first, () => withRunLocks(conversation, rest, action));
}

export function forgetRun(conversation: string, agent: string, still: (current: RunRecord) => Promise<boolean>, files: string[]): Promise<boolean> {
  return serialized(conversation, agent, async () => {
    const current = await readRun(conversation, agent);
    if (current === null || current.agent === "orchestrator" || !await still(current)) return false;
    await appendFile(cleanedPath(conversation), `${agent}\t${current.branch}\n`, { mode: 0o600 });
    await Promise.all([file(conversation, agent), holderPath(conversation, agent), spawningPath(conversation, agent), ...files].map(path => rm(path, { recursive: true, force: true })));
    return true;
  });
}

const active = (record: RunRecord): boolean => record.state === "starting" || record.state === "running" || record.state === "reported";

export const pidPatch = (pid: number | null): Pick<RunRecord, "pid" | "pidSince"> => ({ pid, pidSince: pid !== null ? new Date().toISOString() : null });

const sameProcess = (pid: number, since: string | null, started: (pid: number) => number | null): boolean =>
  since === null ? pidAlive(pid) : ownerAlive({ pid, since }, started);

export const liveWith = (record: RunRecord, started: (pid: number) => number | null): boolean =>
  active(record) && record.endedAt === null && record.pid !== null && sameProcess(record.pid, record.pidSince, started);

export const live = (record: RunRecord): boolean => liveWith(record, processStart);

export const liveNow = (record: RunRecord): boolean => liveWith(record, pid => processStart(pid, 0));

export const holderPath = (conversation: string, agent: string): string => join(paths.runs(conversation), `${agent}.holder`);

export async function holder(conversation: string, agent: string): Promise<LockOwner | null> {
  const owner = await lockOwner(holderPath(conversation, agent));
  return owner !== null && ownerAlive(owner) ? owner : null;
}

export async function held(record: RunRecord): Promise<boolean> {
  return live(record) || (active(record) && await holder(record.conversation, record.agent) !== null);
}

const spawningPath = (conversation: string, agent: string): string => join(paths.runs(conversation), `${agent}.spawning`);

export const spawning = (conversation: string, agent: string): Promise<boolean> => lockHeld(spawningPath(conversation, agent));

export async function whileSpawning<T>(conversation: string, agent: string, action: () => Promise<T>): Promise<T> {
  const release = await tryStorageLock(spawningPath(conversation, agent), conversation);
  try { return await action(); } finally { if (release !== null) await release(); }
}

export const STARTING_GRACE_MS = 30_000;

export const booting = (record: RunRecord): boolean => record.state === "starting" && record.endedAt === null && Date.now() - Date.parse(record.startedAt) < STARTING_GRACE_MS;

export async function running(record: RunRecord): Promise<boolean> {
  return await held(record) || booting(record);
}

export function newRun(input: { conversation: string; agent: string; role: Role; bundle: string; branch: string; runner: string }): RunRecord {
  return { ...input, run: crypto.randomUUID(), state: "starting", pid: null, handle: "", startedAt: new Date().toISOString(), endedAt: null,
    log: join(paths.logs(input.conversation), `${input.agent}.log`), lastTool: null, reported: false, error: null, pidSince: null, model: null, effort: null, trace: null };
}

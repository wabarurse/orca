import { loadConfig, type Config } from "../../config";
import { put } from "../inbox";
import { MemoryLevel, type Verdict } from "./level";
import { forgetCommands, holdLease, leaseHeld, recordStop, roots, takeStops, writeHeld } from "./registry";
import { system } from "./system";
import { commandTrees, fastestGrowing, type Tree } from "./trees";
import type { Proc, System } from "./types";

const TICK_MS = 500, FOLLOW_MS = 2000;
const CALM_SCAN_MS = 5000, FORGET_EVERY_MS = 60_000, CONFIG_MS = 5000, GROWTH_MS = 10_000;
const TERM_MS = 1500, SETTLE_MS = 5000, DOOMED_MS = 30_000;

export type Signal = (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
type Settings = Pick<Config, "memoryGuard" | "memoryFloorPercent" | "maxCommandProcesses">;
type Scan = { at: number; sizes: Map<string, number> };

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export class MemoryGuard {
  private readonly level = new MemoryLevel();
  private scans: Scan[] = [];
  private readonly doomed = new Map<string, number>();
  private lastStop = Number.NEGATIVE_INFINITY;
  private lastForget = Number.NEGATIVE_INFINITY;
  private processes = 0;

  constructor(private readonly machine: System, private readonly signal: Signal) {}

  tick(now: number, settings: Settings): Verdict {
    const verdict = settings.memoryGuard ? this.level.add(this.read(), now, settings.memoryFloorPercent / 100) : { level: "ok" as const, reason: "the memory guard is off" };
    const scanned = this.scans.at(-1)?.at ?? Number.NEGATIVE_INFINITY;
    if (verdict.level !== "ok" || this.doomed.size > 0 || now - scanned >= CALM_SCAN_MS || now < scanned) this.scan(verdict, now);
    writeHeld(this.held(verdict, settings), now);
    return verdict;
  }

  private held(verdict: Verdict, { maxCommandProcesses }: Settings): string | null {
    if (verdict.level !== "ok") return `this machine is running out of memory (${verdict.reason})`;
    return this.processes < maxCommandProcesses ? null
      : `commands started by agents already run ${String(this.processes)} processes on this machine (maxCommandProcesses ${String(maxCommandProcesses)} in config.toml)`;
  }

  private read(): ReturnType<System["reading"]> {
    try { return this.machine.reading(); } catch { return null; }
  }

  private scan(verdict: Verdict, now: number): void {
    let procs: Proc[];
    try { procs = this.machine.processes(); } catch { return; }
    const { commands, orca } = roots();
    const trees = commandTrees(procs, commands, orca);
    this.processes = trees.reduce((sum, tree) => sum + tree.members.length, 0);
    this.finish(trees, now);
    if (verdict.level === "critical" && now - this.lastStop >= SETTLE_MS) this.stopOne(trees, verdict, now);
    this.scans = [...this.scans.filter(scan => now - scan.at <= GROWTH_MS && scan.at <= now), { at: now, sizes: new Map(trees.map(tree => [tree.id, tree.bytes])) }];
    if (now - this.lastForget >= FORGET_EVERY_MS) { this.lastForget = now; forgetCommands(new Set(trees.map(tree => tree.id)), now); }
  }

  private stopOne(trees: Tree[], verdict: Verdict, now: number): void {
    const total = this.read()?.total ?? null;
    if (total === null) return;
    const picked = fastestGrowing(trees.filter(tree => !this.doomed.has(tree.id)), this.scans[0]?.sizes ?? new Map<string, number>(), total);
    if (picked === null) return;
    const { tree, grown } = picked;
    const why = grown > 0 ? `it grew by ${gigabytes(grown)} and held ${gigabytes(tree.bytes)}` : `it held ${gigabytes(tree.bytes)}`;
    if (recordStop(tree.id, `the machine was almost out of memory (${verdict.reason}); ${why} in ${String(tree.members.length)} processes, more than anything else agents had started`, now) === null) return;
    this.lastStop = now;
    this.doomed.set(tree.id, now);
    this.end(tree, "SIGTERM");
  }

  private finish(trees: Tree[], now: number): void {
    for (const [id, since] of this.doomed) {
      const tree = trees.find(entry => entry.id === id);
      if (tree !== undefined && now - since >= TERM_MS) this.end(tree, "SIGKILL");
      if (now - since > DOOMED_MS || now < since) this.doomed.delete(id);
    }
  }

  private end(tree: Tree, signal: "SIGTERM" | "SIGKILL"): void {
    for (const proc of tree.members) {
      if (proc.pid <= 1 || proc.pid === process.pid || this.machine.startOf(proc.pid) !== proc.started) continue;
      try { this.signal(proc.pid, signal); } catch {}
    }
  }
}

async function tellStops(conversation: string): Promise<void> {
  for (const stop of takeStops(conversation)) {
    const text = `[memory-guard] orca stopped a command of ${stop.agent} (${stop.label}): ${stop.reason}. Nothing else was touched.`;
    await put(conversation, "orchestrator", "orca", `${text} Do not start it again as it was; use less memory (fewer workers, a smaller part) or ask the user.`, { images: [], delivery: "steer" });
    await put(conversation, "user", "orca", text, { images: [], delivery: "steer" });
    if (stop.tool === "plugin" && stop.agent !== "orchestrator") await put(conversation, stop.agent, "orca", text, { images: [], delivery: "steer" });
  }
}

class Sampler {
  private readonly owner = crypto.randomUUID();
  private guard: MemoryGuard | null = null;
  private settings: { at: number; config: Config } | null = null;
  private followed = Number.NEGATIVE_INFINITY;

  constructor(private readonly conversation: string | null) {}

  async step(now: number): Promise<void> {
    const due = Math.abs(now - this.followed) >= FOLLOW_MS;
    if (due) this.followed = now;
    if (due && this.conversation !== null) await tellStops(this.conversation);
    if (this.guard === null && (!due || leaseHeld(now))) return;
    if (!holdLease(this.owner, now)) { this.guard = null; return; }
    const config = await this.config(now);
    this.guard ??= new MemoryGuard(system(), (pid, signal) => { process.kill(pid, signal); });
    this.guard.tick(now, config);
  }

  private async config(now: number): Promise<Config> {
    if (this.settings === null || Math.abs(now - this.settings.at) >= CONFIG_MS) this.settings = { at: now, config: await loadConfig() };
    return this.settings.config;
  }
}

export function startGuard(conversation: string | null, log: (text: string) => void): () => void {
  const sampler = new Sampler(conversation);
  let ticking = false, failed = "";
  const report = (error: unknown): void => {
    const text = `memory guard: ${String(error)}\n`;
    if (text !== failed) log(text);
    failed = text;
  };
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    sampler.step(Date.now()).catch(report).finally(() => { ticking = false; });
  }, TICK_MS);
  timer.unref();
  return () => { clearInterval(timer); };
}

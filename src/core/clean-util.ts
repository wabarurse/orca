import { lstatSync, readdirSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../config";
import { disposition, type PlanItem } from "./clean-plan";
import { run, type Change } from "./install";

export type Outcome = Change & { bytes: number };
export type Step = (phase: string, done: number, total: number) => void;
export type Verdict = { item: PlanItem; result: Outcome };

export const DAY_MS = 86_400_000;
export const LIMIT = { files: 16, git: 8, sizes: 8, retention: 8, removals: 4 };

export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>, onDone: ((done: number) => void) | null = null): Promise<R[]> {
  const results: { value: R }[] = [];
  let next = 0, finished = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const entry = items[index];
      if (index >= items.length || entry === undefined) return;
      results[index] = { value: await work(entry) };
      finished++;
      onDone?.(finished);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results.map(result => result.value);
}

export const safeSegment = (name: string): boolean => name.length > 0 && name !== "." && name !== ".." && !/[\\/\0]/.test(name);
export const stamped = (info: { mtimeMs: number; size: number }): string => `${String(info.mtimeMs)}:${String(info.size)}`;
export const stampOf = async (path: string): Promise<string> => { const info = await lstat(path).catch(() => null); return info === null ? "" : stamped(info); };
export const worktreeRoot = (conversation: string): string => join(paths.root, "worktrees", conversation);
export const base = (path: string, what: string, stamp: string, bytes: number) => ({ path, what, stamp, bytes });
export const kept = (path: string, what: string): PlanItem => ({ action: "kept", ...base(path, what, "", 0) });

export const verdict = (entry: PlanItem, result: Outcome): Verdict => ({ item: entry, result });
export const changed = (entry: PlanItem, why: string): Outcome => ({ path: entry.path, disposition: `kept: changed since preview, kept; ${why}: ${entry.what}`, bytes: 0 });
export const removed = (entry: PlanItem): Outcome => ({ path: entry.path, disposition: disposition(entry, true), bytes: entry.bytes });
export const failed = (entry: PlanItem, what: string): Outcome => ({ path: entry.path, disposition: `kept: ${what}`, bytes: 0 });

export function readNames(folder: string): string[] {
  try { return readdirSync(folder); } catch { return []; }
}

export function mtimeOf(path: string): number {
  try { return lstatSync(path).mtimeMs; } catch { return 0; }
}

export type GitState = { readable: boolean; clean: boolean; head: string; branch: string; upstreamGone: boolean; ignored: string[] };

export async function gitState(tree: string): Promise<GitState> {
  const status = await run(["git", "--no-optional-locks", "status", "--porcelain=v2", "--branch", "--ignored=matching"], tree, process.env);
  if (status.code !== 0) return { readable: false, clean: false, head: "", branch: "", upstreamGone: false, ignored: [] };
  const lines = status.out.split("\n").filter(line => line.length > 0);
  const header = (name: string): string | null => lines.find(line => line.startsWith(`# branch.${name} `))?.slice(`# branch.${name} `.length) ?? null;
  const branch = header("head");
  return {
    readable: true,
    clean: lines.every(line => line.startsWith("#") || line.startsWith("! ")),
    head: header("oid") ?? "",
    branch: branch === null || branch === "(detached)" ? "" : branch,
    upstreamGone: header("upstream") !== null && header("ab") === null,
    ignored: lines.filter(line => line.startsWith("! ")).map(line => line.slice(2)),
  };
}

export type Sizes = (path: string) => Promise<number>;

export function sizeMemo(): Sizes {
  const known = new Map<string, Promise<number>>();
  return path => {
    const found = known.get(path);
    if (found !== undefined) return found;
    const size = sizeOf(path);
    known.set(path, size);
    return size;
  };
}

export async function sizeOf(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (info === null) return 0;
  if (!info.isDirectory()) return info.size;
  const du = await run(["du", "-sk", path], paths.root, process.env);
  const kb = Number(du.out.trim().split(/\s+/)[0]);
  return du.code === 0 && Number.isFinite(kb) ? kb * 1024 : (await stat(path)).size;
}

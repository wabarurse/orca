import type { Proc } from "./types";

export type CommandRoot = { id: string; pid: number | null; started: number | null };
export type Known = { pid: number; started: number };
export type Tree = { id: string; members: Proc[]; bytes: number };

const GROWING_BYTES = 64 * 1024 ** 2, LARGE_SHARE = 0.1;

type Table = { byPid: Map<number, Proc>; children: Map<number, Proc[]> };

function table(procs: Proc[]): Table {
  const byPid = new Map(procs.map(proc => [proc.pid, proc]));
  const children = new Map<number, Proc[]>();
  for (const proc of procs) children.set(proc.ppid, [...children.get(proc.ppid) ?? [], proc]);
  return { byPid, children };
}

function below(roots: Proc[], { children }: Table, stop: (proc: Proc) => boolean): Set<number> {
  const seen = new Set<number>(), queue = [...roots];
  for (let proc = queue.pop(); proc !== undefined; proc = queue.pop()) {
    if (seen.has(proc.pid) || stop(proc)) continue;
    seen.add(proc.pid);
    queue.push(...children.get(proc.pid) ?? []);
  }
  return seen;
}

function orcaPids(procs: Proc[], { byPid }: Table, orca: Known[], roots: ReadonlySet<number>): Set<number> {
  const own = orca.map(known => byPid.get(known.pid)).filter((proc, i): proc is Proc => proc !== undefined && proc.started === orca[i]?.started);
  const groups = new Set(own.map(proc => proc.pgid).filter(pgid => !roots.has(pgid)));
  return new Set([...own.map(proc => proc.pid), ...procs.filter(proc => groups.has(proc.pgid)).map(proc => proc.pid)]);
}

function windows(procs: Proc[], all: Table, never: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  for (const proc of procs) {
    if (proc.path.includes(".app/Contents/")) out.add(proc.pid);
    if (!proc.terminal) continue;
    const seen = new Set<number>();
    for (let at: Proc | undefined = proc; at !== undefined && !seen.has(at.pid) && !never.has(at.pid); at = all.byPid.get(at.ppid)) { seen.add(at.pid); out.add(at.pid); }
  }
  return below(procs.filter(proc => out.has(proc.pid)), all, proc => never.has(proc.pid));
}

function startedIn(command: CommandRoot, procs: Proc[], { byPid }: Table): Proc[] {
  if (command.pid === null || command.started === null) return [];
  const leader = byPid.get(command.pid);
  if (leader !== undefined && leader.started !== command.started) return [];
  const since = command.started;
  return procs.filter(proc => proc.pid === command.pid || (proc.pgid === command.pid && (leader !== undefined || (proc.started >= since && (proc.commands === null || proc.commands.includes(command.id))))));
}

export function commandTrees(procs: Proc[], commands: CommandRoot[], orca: Known[]): Tree[] {
  const all = table(procs);
  const roots = new Set(commands.map(command => command.pid).filter(pid => pid !== null));
  const never = orcaPids(procs, all, orca, roots);
  const shown = windows(procs, all, never);
  const ids = new Set(commands.map(command => command.id));
  const taken = new Set<number>();
  const trees = new Map<string, Proc[]>();
  const take = (id: string, from: Proc[], stop: (proc: Proc) => boolean): void => {
    const found = below(from, all, proc => never.has(proc.pid) || taken.has(proc.pid) || stop(proc));
    for (const pid of found) taken.add(pid);
    trees.set(id, [...trees.get(id) ?? [], ...procs.filter(proc => found.has(proc.pid))]);
  };
  for (const command of commands) take(command.id, startedIn(command, procs, all), () => false);
  for (const proc of procs) {
    const id = proc.commands?.findLast(name => ids.has(name));
    if (id !== undefined) take(id, [proc], member => shown.has(member.pid));
  }
  return [...trees].map(([id, members]) => ({ id, members, bytes: members.reduce((sum, proc) => sum + proc.bytes, 0) })).filter(tree => tree.members.length > 0);
}

export function fastestGrowing(trees: Tree[], before: ReadonlyMap<string, number>, total: number): { tree: Tree; grown: number } | null {
  const ranked = trees.map(tree => ({ tree, grown: tree.bytes - (before.get(tree.id) ?? 0) }));
  const growing = ranked.filter(entry => entry.grown >= GROWING_BYTES).sort((a, b) => b.grown - a.grown)[0];
  return growing ?? ranked.filter(entry => entry.tree.bytes >= total * LARGE_SHARE).sort((a, b) => b.tree.bytes - a.tree.bytes)[0] ?? null;
}

import { errorMessage, fail, ok, paths, type Result } from "../config";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { nativeGroups, type Groups } from "./tab-native";

const NAME_POINTS = 80;
const NAME_BYTES = 255;
const DAY_MS = 86_400_000;
const KEEP_MS = 30 * DAY_MS;
const STAGED = ".staged-";
const SOURCE = "/bin/cat";
const MAKE = `cp "$1" "$2" && chmod 755 "$2" && { [ "$4" != sign ] || codesign -f -s - "$2"; } && "$2" </dev/null && mv -f "$2" "$3"`;

export const holderFolder = (): string => join(paths.runtime, "tab-holders");
const legacyFolder = (): string => join(paths.runtime, "tab-names");

const fits = (name: string): boolean => Buffer.byteLength(name) <= NAME_BYTES;

export const tabName = (name: string, directory: string): string => {
  const shown = name === "" ? basename(directory) : name;
  const points = [...shown.replaceAll("/", "∕").replaceAll("\0", "")].slice(0, NAME_POINTS);
  while (points.length > 0 && !fits(`)\\ ${points.join("")}`)) points.pop();
  return points.length === 0 ? ")\\" : `)\\ ${points.join("")}`;
};

export type HolderFile = (name: string, folder: string) => Promise<Result<string>>;

export const holderFile: HolderFile = async (name, folder) => {
  const path = join(folder, name);
  try {
    if (existsSync(path)) { utimesSync(path, new Date(), new Date()); return ok(path); }
    mkdirSync(folder, { recursive: true });
  } catch (error) { return fail(errorMessage(error)); }
  const staged = join(folder, `${STAGED}${process.pid}-${Date.now()}`);
  const child = Bun.spawn(["/bin/sh", "-c", MAKE, "sh", SOURCE, staged, path, process.platform === "darwin" ? "sign" : "plain"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code === 0) return ok(path);
  rmSync(staged, { force: true });
  return fail(`could not make the tab name ${name}: ${error.trim() === "" ? `exit ${code}` : error.trim()}`);
};

const olderThan = (path: string, now: number, ms: number): boolean => {
  try { return now - statSync(path).mtimeMs > ms; } catch { return false; }
};

const OWNER = ".owner-";

export type Alive = (pid: number) => boolean;

const pidAlive: Alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM"; }
};

const entries = (folder: string): string[] => {
  try { return statSync(folder).isDirectory() ? readdirSync(folder) : []; } catch { return []; }
};

async function pruneLegacy(legacy: string, alive: Alive): Promise<void> {
  for (const shelf of entries(legacy)) {
    const path = join(legacy, shelf);
    if (!statSync(path).isDirectory()) continue;
    const owned = entries(path).some(name => name.startsWith(OWNER) && alive(Number(name.slice(OWNER.length))));
    if (!owned) await rm(path, { recursive: true, force: true });
  }
}

export async function pruneHolders(now: number, folder: string = holderFolder(), legacy: string = legacyFolder(), alive: Alive = pidAlive): Promise<void> {
  if (existsSync(legacy)) await pruneLegacy(legacy, alive).catch(() => undefined);
  for (const name of entries(folder)) {
    const path = join(folder, name);
    if (olderThan(path, now, name.startsWith(STAGED) ? DAY_MS : KEEP_MS)) await rm(path, { force: true });
  }
}

export type Holder = { hold: (name: string) => Promise<Result<null>>; pause: () => Promise<void>; resume: () => Promise<Result<null>>; release: () => void };
export type HolderDeps = { folder: string; groups: () => Result<Groups>; file: HolderFile; prune: () => Promise<void> };

const realDeps = (): HolderDeps => ({ folder: holderFolder(), groups: nativeGroups, file: holderFile, prune: () => pruneHolders(Date.now()) });

class TabHolder implements Holder {
  private groups: Result<Groups> | null = null;
  private current: { name: string; pid: number } | null = null;
  private joined = false;
  private paused = false;
  private wanted: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pruned = false;

  constructor(private readonly deps: HolderDeps) {}

  hold(name: string): Promise<Result<null>> {
    this.wanted = name;
    const run = this.chain.then(() => this.apply(name));
    this.chain = run.catch(() => undefined);
    return run;
  }

  async pause(): Promise<void> {
    this.paused = true;
    await this.chain;
    this.leave();
  }

  resume(): Promise<Result<null>> {
    this.paused = false;
    return this.wanted === null ? Promise.resolve(ok(null)) : this.hold(this.wanted);
  }

  release(): void {
    this.wanted = null;
    this.leave();
    const groups = this.groups;
    if (groups !== null && groups.ok) this.endCurrent(groups.data);
  }

  private leave(): void {
    const groups = this.groups;
    if (!this.joined || groups === null || !groups.ok) return;
    groups.data.leave();
    this.joined = false;
  }

  private endCurrent(groups: Groups): void {
    if (this.current !== null && groups.alive(this.current.pid)) groups.end(this.current.pid);
    this.current = null;
  }

  private stale(name: string): boolean { return this.paused || this.wanted !== name; }

  private async apply(name: string): Promise<Result<null>> {
    if (this.stale(name)) return ok(null);
    const groups = this.groups ??= this.deps.groups();
    if (!groups.ok) return groups;
    if (this.current?.name === name && groups.data.alive(this.current.pid)) return this.rejoin(groups.data, this.current.pid);
    const file = await this.deps.file(name, this.deps.folder);
    if (!file.ok) return file;
    return this.stale(name) ? ok(null) : this.take(groups.data, name, file.data);
  }

  private rejoin(groups: Groups, pid: number): Result<null> {
    if (this.joined) return ok(null);
    const entered = groups.enter(pid);
    if (entered.ok) this.joined = true;
    return entered;
  }

  private take(groups: Groups, name: string, file: string): Result<null> {
    const pid = groups.spawn(file);
    if (!pid.ok) return pid;
    const entered = groups.enter(pid.data);
    if (!entered.ok) { groups.end(pid.data); return entered; }
    this.joined = true;
    this.endCurrent(groups);
    this.current = { name, pid: pid.data };
    if (!this.pruned) { this.pruned = true; this.deps.prune().catch(() => undefined); }
    return ok(null);
  }
}

export const tabHolder = (deps: HolderDeps = realDeps()): Holder => new TabHolder(deps);

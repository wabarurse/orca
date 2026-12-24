import { errorMessage, fail, ok, paths, type Result } from "../config";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const NAME_POINTS = 80;
const NAME_BYTES = 255;
const LINK_DAYS = 7;
export const DAY_MS = 86_400_000;
export const SCRATCH = ".";
const OWNER = `${SCRATCH}owner-`;

export const tabFolder = (): string => join(paths.runtime, "tab-names");

const fits = (name: string): boolean => Buffer.byteLength(name) <= NAME_BYTES;

export const tabName = (name: string, directory: string): string => {
  const shown = name === "" ? basename(directory) : name;
  const points = [...shown.replaceAll("/", "∕").replaceAll("\0", "")].slice(0, NAME_POINTS);
  while (points.length > 0 && !fits(`)\\ ${points.join("")}`)) points.pop();
  return points.length === 0 ? ")\\" : `)\\ ${points.join("")}`;
};

export type TabMode = { kind: "plain" } | { kind: "named" } | { kind: "relaunch"; name: string };

export function tabMode(rex: boolean, running: string | null, failed: boolean, name: string, directory: string): TabMode {
  if (!rex || failed) return { kind: "plain" };
  const wanted = tabName(name, directory);
  return running === wanted ? { kind: "named" } : { kind: "relaunch", name: wanted };
}

export type Clone = (source: string, destination: string) => void;

export const cloneFile: Clone = (source, destination) => { copyFileSync(source, destination, constants.COPYFILE_FICLONE_FORCE); };

export function buildKey(target: string): Result<{ real: string; key: string }> {
  try {
    const real = realpathSync(target);
    const stat = statSync(real);
    return ok({ real, key: `${stat.size}-${Math.trunc(stat.mtimeMs)}` });
  } catch (error) { return fail(errorMessage(error)); }
}

export function tabLink(name: string, target: string, folder: string = tabFolder(), clone: Clone = cloneFile): Result<string> {
  const build = buildKey(target);
  if (!build.ok) return build;
  const shelf = join(folder, build.data.key);
  const link = join(shelf, name);
  if (existsSync(link)) return ok(link);
  const staged = join(shelf, `${SCRATCH}clone-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(shelf, { recursive: true });
    clone(build.data.real, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, link);
    return ok(link);
  } catch (error) {
    rmSync(staged, { force: true });
    return fail(errorMessage(error));
  }
}

export function claimShelf(target: string, folder: string = tabFolder(), pid: number = process.pid): () => void {
  const build = buildKey(target);
  if (!build.ok) return () => undefined;
  const owner = join(folder, build.data.key, `${OWNER}${pid}`);
  try {
    mkdirSync(join(folder, build.data.key), { recursive: true });
    writeFileSync(owner, "");
  } catch { return () => undefined; }
  return () => { rmSync(owner, { force: true }); };
}

export type Alive = (pid: number) => boolean;

export const pidAlive: Alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM"; }
};

const olderThan = (path: string, now: number, ms: number): boolean => {
  try { return now - lstatSync(path).mtimeMs > ms; } catch { return false; }
};

const entries = (folder: string): string[] => {
  try { return readdirSync(folder); } catch { return []; }
};

function liveOwners(shelf: string, alive: Alive): number {
  let live = 0;
  for (const name of entries(shelf).filter(entry => entry.startsWith(OWNER))) {
    if (alive(Number(name.slice(OWNER.length)))) live += 1;
    else rmSync(join(shelf, name), { force: true });
  }
  return live;
}

function dropOld(shelf: string, now: number): void {
  for (const name of entries(shelf)) {
    if (name.startsWith(OWNER)) continue;
    if (olderThan(join(shelf, name), now, name.startsWith(SCRATCH) ? DAY_MS : LINK_DAYS * DAY_MS)) rmSync(join(shelf, name), { force: true });
  }
}

export function cleanTabLinks(now: number, folder: string = tabFolder(), alive: Alive = pidAlive): void {
  for (const name of entries(folder)) {
    const path = join(folder, name);
    if (name.startsWith(SCRATCH)) { if (olderThan(path, now, DAY_MS)) rmSync(path, { force: true }); continue; }
    if (liveOwners(path, alive) > 0) { dropOld(path, now); continue; }
    if (olderThan(path, now, LINK_DAYS * DAY_MS)) rmSync(path, { recursive: true, force: true });
    else dropOld(path, now);
  }
}

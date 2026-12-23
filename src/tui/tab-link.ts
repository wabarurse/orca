import { errorMessage, fail, ok, parseJson, paths, type Result } from "../config";
import { createConversation, deleting, listConversations, readConversation, type Conversation } from "../core/conversations";
import { dlopen, FFIType } from "bun:ffi";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

export const TAB_NAME = "ORCA_TAB_NAME";
export const TAB_DRAFTS = "ORCA_TAB_DRAFTS";
export const TAB_FRESH = "ORCA_TAB_FRESH";
export const TAB_HANDOFF = "ORCA_TAB_HANDOFF";
export const TAB_PLAIN = "ORCA_TAB_PLAIN";
export const RELAUNCH_CODE = 75;
const LINK_DAYS = 7;
const DAY_MS = 86_400_000;
const QUICK_MS = 2000;
const QUICK_LIMIT = 3;
const SCRATCH = ".";
const SIGTTOU = 22;
const SIG_IGN = 1n;

export type Env = Record<string, string | undefined>;

export const tabFolder = (): string => join(paths.runtime, "tab-names");

export const tabName = (name: string, directory: string): string => {
  const shown = name === "" ? basename(directory) : name;
  const safe = shown.replaceAll("/", "∕").replaceAll("\0", "").slice(0, 80);
  return safe === "" ? ")\\" : `)\\ ${safe}`;
};

export type TabMode = { kind: "plain" } | { kind: "named" } | { kind: "relaunch"; name: string };

export function tabMode(rex: boolean, running: string | null, failed: boolean, name: string, directory: string): TabMode {
  if (!rex || failed) return { kind: "plain" };
  const wanted = tabName(name, directory);
  return running === wanted ? { kind: "named" } : { kind: "relaunch", name: wanted };
}

export type Clone = (source: string, destination: string) => void;

const cloneFile: Clone = (source, destination) => { copyFileSync(source, destination, constants.COPYFILE_FICLONE_FORCE); };

function buildKey(target: string): Result<{ real: string; key: string }> {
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

const olderThan = (path: string, now: number, ms: number): boolean => {
  try { return now - lstatSync(path).ctimeMs > ms; } catch { return false; }
};

const entries = (folder: string): string[] => {
  try { return readdirSync(folder); } catch { return []; }
};

const scratchAge = (name: string): number => name.startsWith(SCRATCH) ? DAY_MS : LINK_DAYS * DAY_MS;

function dropOld(folder: string, now: number): void {
  for (const name of entries(folder)) if (olderThan(join(folder, name), now, scratchAge(name))) rmSync(join(folder, name), { force: true });
}

export function cleanTabLinks(now: number, target: string, folder: string = tabFolder()): void {
  const build = buildKey(target);
  const current = build.ok ? build.data.key : null;
  for (const name of entries(folder)) {
    const path = join(folder, name);
    if (name.startsWith(SCRATCH)) { if (olderThan(path, now, DAY_MS)) rmSync(path, { force: true }); }
    else if (name === current) dropOld(path, now);
    else rmSync(path, { recursive: true, force: true });
  }
}

export type Drafts = Record<string, string>;
const DraftsFile = z.record(z.string(), z.string());
const RelaunchFile = z.object({ id: z.string().min(1), name: z.string().min(1), fresh: z.boolean(), drafts: DraftsFile });
export type Relaunch = z.infer<typeof RelaunchFile>;

function writeScratch(folder: string, kind: string, value: unknown): Result<string> {
  const path = join(folder, `${SCRATCH}${kind}-${process.pid}-${Date.now()}.json`);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return ok(path);
  } catch (error) { return fail(errorMessage(error)); }
}

function takeScratch<T>(path: string | null, schema: z.ZodType<T>): T | null {
  if (path === null || path === "") return null;
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  rmSync(path, { force: true });
  const json = parseJson(text);
  const parsed = json.ok ? schema.safeParse(json.data) : null;
  return parsed !== null && parsed.success ? parsed.data : null;
}

export type Running = { name: string | null; drafts: Drafts; fresh: boolean; handoff: string | null; failed: boolean };

export function takeRunning(env: Env): Running {
  const name = env[TAB_NAME] ?? "";
  const handoff = env[TAB_HANDOFF] ?? "";
  const running = { name: name === "" ? null : name, drafts: takeScratch(env[TAB_DRAFTS] ?? null, DraftsFile) ?? {}, fresh: env[TAB_FRESH] === "1", handoff: handoff === "" ? null : handoff, failed: env[TAB_PLAIN] === "1" };
  for (const key of [TAB_NAME, TAB_DRAFTS, TAB_FRESH, TAB_HANDOFF, TAB_PLAIN]) Reflect.deleteProperty(env, key);
  return running;
}

export function handOff(path: string | null, request: Relaunch): Result<null> {
  if (path === null) return fail("this orca was not started by a tab supervisor");
  try {
    writeFileSync(path, JSON.stringify(request), { mode: 0o600 });
    return ok(null);
  } catch (error) { return fail(errorMessage(error)); }
}

export async function openingConversation(directory: string, conversation: string | null): Promise<{ conversation: Conversation; fresh: boolean }> {
  const asked = conversation === null || await deleting(conversation) ? null : await readConversation(conversation);
  const existing = asked ?? (await listConversations()).find(c => c.directory === directory);
  return existing === undefined ? { conversation: await createConversation(directory, null), fresh: true } : { conversation: existing, fresh: false };
}

export type Child = (argv: string[], env: Env) => Promise<number>;
export type Clock = () => number;

type Turn = { argv: string[]; env: Env; plain: Env; handoff: string };

function turnFor(request: Relaunch, self: string[], target: string, quick: number, env: Env, stamp: number, folder: string, clone: Clone): Turn {
  const link = quick < QUICK_LIMIT ? tabLink(request.name, target, folder, clone) : fail("relaunched too often");
  const drafts = Object.keys(request.drafts).length > 0 ? writeScratch(folder, "drafts", request.drafts) : fail("no drafts");
  const handoff = join(folder, `${SCRATCH}handoff-${process.pid}-${stamp}.json`);
  const shared: Env = { ...env, ORCA_SELF: env.ORCA_SELF ?? JSON.stringify(self), [TAB_HANDOFF]: handoff, [TAB_FRESH]: request.fresh ? "1" : undefined, [TAB_DRAFTS]: drafts.ok ? drafts.data : undefined };
  const plain: Env = { ...shared, [TAB_PLAIN]: "1" };
  const args = [...self.slice(1), "open", request.id];
  return link.ok ? { argv: [link.data, ...args], env: { ...shared, [TAB_NAME]: request.name }, plain, handoff } : { argv: [target, ...args], env: plain, plain, handoff };
}

export async function superviseTabs(first: Relaunch, self: string[], child: Child, env: Env, now: Clock = Date.now, folder: string = tabFolder(), clone: Clone = cloneFile): Promise<number> {
  const target = self[0];
  if (target === undefined) return 1;
  let request = first;
  let quick = 0;
  for (;;) {
    const started = now();
    const turn = turnFor(request, self, target, quick, env, started, folder, clone);
    const code = await child(turn.argv, turn.env).catch(async () => child([target, ...turn.argv.slice(1)], turn.plain));
    const next = takeScratch(turn.handoff, RelaunchFile);
    if (code !== RELAUNCH_CODE || next === null) return code;
    quick = now() - started < QUICK_MS ? quick + 1 : 0;
    request = next;
  }
}

const LIBC: Partial<Record<NodeJS.Platform, string>> = { darwin: "libc.dylib", linux: "libc.so.6" };

export const canSupervise = (platform: NodeJS.Platform = process.platform): boolean => LIBC[platform] !== undefined;

export function takeForeground(): Result<null> {
  const library = LIBC[process.platform];
  if (library === undefined) return fail(`no process groups on ${process.platform}`);
  try {
    const libc = dlopen(library, {
      signal: { args: [FFIType.i32, FFIType.u64], returns: FFIType.u64 },
      setpgid: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      getpgid: { args: [FFIType.i32], returns: FFIType.i32 },
      getppid: { args: [], returns: FFIType.i32 },
      getpid: { args: [], returns: FFIType.i32 },
      tcsetpgrp: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    const { signal, setpgid, getpgid, getppid, getpid, tcsetpgrp } = libc.symbols;
    const parent = getpgid(getppid());
    const previous = signal(SIGTTOU, SIG_IGN);
    const grouped = setpgid(0, 0) === 0;
    const front = grouped && tcsetpgrp(0, getpid()) === 0;
    if (grouped && !front) setpgid(0, parent);
    signal(SIGTTOU, previous);
    libc.close();
    return front ? ok(null) : fail("could not take the terminal's foreground");
  } catch (error) { return fail(`foreground: ${errorMessage(error)}`); }
}

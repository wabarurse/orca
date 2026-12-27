import { errorMessage, fail, ok, type Result } from "../config";
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const SIGTTIN = 21;
const SIGTTOU = 22;
const SIGTSTP: Partial<Record<NodeJS.Platform, number>> = { darwin: 18, linux: 20 };
const SIG_IGN = 1n;
const WNOHANG = 1;
const REAP_TRIES = 20;
const REAP_MS = 50;
const O_WRONLY = 1;
const O_CLOEXEC_LINUX = 0x80000;
const SETPGROUP = 0x02;
const SETSIGDEF = 0x04;
const SETSIGMASK = 0x08;
const CLOEXEC_DEFAULT_DARWIN = 0x4000;
const DEFAULT_SIGNALS = [1, 2, 3, 13, 15];
const OPAQUE_BYTES = 1024;
const SIGSET_BYTES = 128;
const LIBC: Partial<Record<NodeJS.Platform, string>> = { darwin: "libc.dylib", linux: "libc.so.6" };

const symbols = {
  posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
  posix_spawnattr_setpgroup: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawnattr_setsigmask: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_setsigdefault: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addopen: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  sigemptyset: { args: [FFIType.ptr], returns: FFIType.i32 },
  sigaddset: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  signal: { args: [FFIType.i32, FFIType.u64], returns: FFIType.u64 },
  setpgid: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  getpgrp: { args: [], returns: FFIType.i32 },
  tcgetpgrp: { args: [FFIType.i32], returns: FFIType.i32 },
  tcsetpgrp: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
} as const;

type Libc = ReturnType<typeof dlopen<typeof symbols>>["symbols"];

export type Groups = {
  spawn: (path: string) => Result<number>;
  enter: (pid: number) => Result<null>;
  leave: () => void;
  alive: (pid: number) => boolean;
  end: (pid: number) => void;
};

type Loaded = { library: string; c: Libc };

let loaded: Result<Loaded> | null = null;

function libc(): Result<Loaded> {
  if (loaded !== null) return loaded;
  const library = LIBC[process.platform];
  try { loaded = library === undefined ? fail(`no process groups on ${process.platform}`) : ok({ library, c: dlopen(library, symbols).symbols }); }
  catch (error) { loaded = fail(`libc: ${errorMessage(error)}`); }
  return loaded;
}

const cstring = (text: string, kept: Buffer[]): Pointer => { const bytes = Buffer.from(`${text}\0`); kept.push(bytes); return ptr(bytes); };

function withoutStops<T>(c: Libc, run: () => T): T {
  const output = c.signal(SIGTTOU, SIG_IGN);
  const input = c.signal(SIGTTIN, SIG_IGN);
  try { return run(); } finally {
    c.signal(SIGTTIN, input);
    c.signal(SIGTTOU, output);
  }
}

function closeInherited(library: string, actions: Uint8Array): void {
  if (process.platform !== "linux") return;
  try { dlopen(library, { posix_spawn_file_actions_addclosefrom_np: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 } }).symbols.posix_spawn_file_actions_addclosefrom_np(ptr(actions), 3); }
  catch { return; }
}

function openPipe(library: string): Result<number> {
  const fds = new Int32Array(2);
  try {
    const made = process.platform === "linux"
      ? dlopen(library, { pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 } }).symbols.pipe2(ptr(fds), O_CLOEXEC_LINUX)
      : dlopen(library, { pipe: { args: [FFIType.ptr], returns: FFIType.i32 } }).symbols.pipe(ptr(fds));
    const read = fds[0];
    return made === 0 && read !== undefined ? ok(read) : fail("pipe failed");
  } catch (error) { return fail(`pipe: ${errorMessage(error)}`); }
}

function spawnGrouped({ library, c }: Loaded, path: string, stdin: number): Result<number> {
  const attr = new Uint8Array(OPAQUE_BYTES);
  const actions = new Uint8Array(OPAQUE_BYTES);
  const mask = new Uint8Array(SIGSET_BYTES);
  const defaults = new Uint8Array(SIGSET_BYTES);
  const kept: Buffer[] = [];
  const pid = new Int32Array(1);
  c.posix_spawnattr_init(ptr(attr));
  c.posix_spawn_file_actions_init(ptr(actions));
  try {
    c.sigemptyset(ptr(mask));
    c.sigemptyset(ptr(defaults));
    for (const signal of DEFAULT_SIGNALS) c.sigaddset(ptr(defaults), signal);
    for (const signal of [SIGTSTP[process.platform] ?? 0, SIGTTIN, SIGTTOU]) if (signal > 0) c.sigaddset(ptr(mask), signal);
    c.posix_spawnattr_setflags(ptr(attr), SETPGROUP | SETSIGDEF | SETSIGMASK | (process.platform === "darwin" ? CLOEXEC_DEFAULT_DARWIN : 0));
    c.posix_spawnattr_setpgroup(ptr(attr), 0);
    c.posix_spawnattr_setsigmask(ptr(attr), ptr(mask));
    c.posix_spawnattr_setsigdefault(ptr(attr), ptr(defaults));
    c.posix_spawn_file_actions_adddup2(ptr(actions), stdin, 0);
    c.posix_spawn_file_actions_addopen(ptr(actions), 1, cstring("/dev/null", kept), O_WRONLY, 0);
    c.posix_spawn_file_actions_addopen(ptr(actions), 2, cstring("/dev/null", kept), O_WRONLY, 0);
    closeInherited(library, actions);
    const argv = new BigUint64Array([BigInt(cstring(path, kept)), 0n]);
    const envp = new BigUint64Array([0n]);
    const code = c.posix_spawn(ptr(pid), cstring(path, kept), ptr(actions), ptr(attr), ptr(argv), ptr(envp));
    const child = pid[0] ?? 0;
    return code === 0 && child > 0 ? ok(child) : fail(`could not start ${path} (${code})`);
  } finally {
    c.posix_spawn_file_actions_destroy(ptr(actions));
    c.posix_spawnattr_destroy(ptr(attr));
  }
}

function enterGroup(c: Libc, terminal: number, pid: number): Result<null> {
  if (c.tcgetpgrp(terminal) !== c.getpgrp()) return fail("orca is not in the terminal's foreground");
  if (c.tcsetpgrp(terminal, pid) !== 0) return fail("could not hand the terminal to the tab name");
  if (c.setpgid(0, pid) === 0) return ok(null);
  c.tcsetpgrp(terminal, c.getpgrp());
  return fail("could not join the tab name's process group");
}

function leaveGroup(c: Libc, terminal: number, home: number): void {
  if (c.getpgrp() === home) return;
  const front = c.tcgetpgrp(terminal) === c.getpgrp();
  if (c.setpgid(0, home) === 0 && front) c.tcsetpgrp(terminal, home);
}

const gone = (c: Libc, pid: number): boolean => c.waitpid(pid, ptr(new Int32Array(1)), WNOHANG) !== 0;

function endChild(c: Libc, pid: number): void {
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  let tries = 0;
  const reap = (): void => { if (!gone(c, pid) && ++tries < REAP_TRIES) setTimeout(reap, REAP_MS).unref(); };
  reap();
}

export function nativeGroups(terminal = 0): Result<Groups> {
  const opened = libc();
  if (!opened.ok) return opened;
  const { library, c } = opened.data;
  const home = c.getpgrp();
  let stdin: Result<number> | null = null;
  return ok({
    spawn: path => {
      stdin ??= openPipe(library);
      return stdin.ok ? spawnGrouped(opened.data, path, stdin.data) : stdin;
    },
    enter: pid => withoutStops(c, () => enterGroup(c, terminal, pid)),
    leave: () => { withoutStops(c, () => { leaveGroup(c, terminal, home); }); },
    alive: pid => !gone(c, pid),
    end: pid => { endChild(c, pid); },
  });
}

export function silenceStderr(): void {
  const opened = libc();
  if (!opened.ok) return;
  try {
    const sink = openSync("/dev/null", "w");
    opened.data.c.dup2(sink, 2);
    closeSync(sink);
  } catch { return; }
}

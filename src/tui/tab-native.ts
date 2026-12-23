import { errorMessage, fail, ok, type Result } from "../config";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const SIGTTOU = 22;
const SIG_IGN = 1n;
const LIBC: Partial<Record<NodeJS.Platform, string>> = { darwin: "libc.dylib", linux: "libc.so.6" };

export const canSupervise = (platform: NodeJS.Platform = process.platform): boolean => LIBC[platform] !== undefined;

export type Exec = (argv: string[], env: string[]) => Result<null>;

export const execve: Exec = (argv, env) => {
  const library = LIBC[process.platform];
  const file = argv[0];
  if (library === undefined || file === undefined) return fail(`no execve on ${process.platform}`);
  try {
    const libc = dlopen(library, { execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
    const kept: Buffer[] = [];
    const cstring = (text: string): Buffer => { const bytes = Buffer.from(`${text}\0`); kept.push(bytes); return bytes; };
    const list = (items: string[]): BigUint64Array => {
      const pointers = new BigUint64Array(items.length + 1);
      items.forEach((item, i) => { pointers[i] = BigInt(ptr(cstring(item))); });
      return pointers;
    };
    const code = libc.symbols.execve(cstring(file), list(argv), list(env));
    libc.close();
    return fail(`execve ${file} failed (${code}, ${kept.length} strings)`);
  } catch (error) { return fail(`execve: ${errorMessage(error)}`); }
};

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

export function silenceStderr(): void {
  const library = LIBC[process.platform];
  if (library === undefined) return;
  try {
    const libc = dlopen(library, { dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    const sink = openSync("/dev/null", "w");
    libc.symbols.dup2(sink, 2);
    closeSync(sink);
    libc.close();
  } catch { return; }
}

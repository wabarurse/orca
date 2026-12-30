import { dlopen, FFIType, ptr } from "bun:ffi";
import { COMMAND_ENV, commandIds, type Pressure, type Proc, type Reading, type System } from "./types";

const symbols = {
  proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  mach_host_self: { args: [], returns: FFIType.u32 },
  host_statistics64: { args: [FFIType.u32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
} as const;

const PIDTBSDINFO = 3, BSDINFO_BYTES = 136, NO_TERMINAL = 0xffffffff;
const BSD = { ppid: 16, uid: 20, pgid: 100, terminal: 108, seconds: 120, micros: 128 };
const FOOTPRINT_AT = 72, RUSAGE_BYTES = 512;
const CTL_KERN = 1, KERN_PROCARGS2 = 49, ARGS_BYTES = 1024 * 1024, MAX_PIDS = 16_384;
const HOST_VM_INFO64 = 4, VM_WORDS = 100;
const VM = { free: 0, wired: 12, purgeable: 88, compressor: 128, external: 136, stored: 144 };

type Bytes = Buffer<ArrayBuffer>;

function argsAndEnv(area: Bytes): { path: string; env: string[] | null } {
  if (area.length < 5) return { path: "", env: null };
  const count = area.readInt32LE(0);
  const pathEnd = area.indexOf(0, 4);
  if (pathEnd === -1) return { path: "", env: null };
  const path = area.subarray(4, pathEnd).toString("utf8");
  let at = pathEnd;
  while (at < area.length && area[at] === 0) at++;
  for (let n = 0; n < count; n++) {
    const end = area.indexOf(0, at);
    if (end === -1) return { path, env: null };
    at = end + 1;
  }
  const env = area.subarray(at).toString("utf8").split("\0").filter(entry => entry.includes("="));
  return { path, env: env.length > 0 ? env : null };
}

export function darwinSystem(): System {
  const c = dlopen("/usr/lib/libSystem.B.dylib", symbols).symbols;
  const host = c.mach_host_self();
  const uid = process.getuid?.() ?? -1;
  const info = Buffer.alloc(BSDINFO_BYTES), usage = Buffer.alloc(RUSAGE_BYTES), pids = new Int32Array(MAX_PIDS);
  let area: Bytes | null = null;

  const number = (name: string): number | null => {
    const out = Buffer.alloc(8), size = new BigUint64Array([8n]);
    return c.sysctlbyname(ptr(Buffer.from(`${name}\0`)), ptr(out), ptr(size), null, 0) === 0 ? Number(out.readBigUInt64LE(0)) : null;
  };
  const load = (pid: number): boolean => c.proc_pidinfo(pid, PIDTBSDINFO, 0, ptr(info), BSDINFO_BYTES) === BSDINFO_BYTES;
  const started = (): number => Number(info.readBigUInt64LE(BSD.seconds)) * 1_000_000 + Number(info.readBigUInt64LE(BSD.micros));
  const total = number("hw.memsize"), page = number("hw.pagesize");

  const describe = (pid: number): { path: string; env: string[] | null } => {
    area ??= Buffer.alloc(ARGS_BYTES);
    const size = new BigUint64Array([BigInt(ARGS_BYTES)]);
    const read = c.sysctl(ptr(new Int32Array([CTL_KERN, KERN_PROCARGS2, pid])), 3, ptr(area), ptr(size), null, 0);
    return read === 0 ? argsAndEnv(area.subarray(0, Number(size[0] ?? 0n))) : { path: "", env: null };
  };

  const pressure = (): Pressure => {
    const level = number("kern.memorystatus_vm_pressure_level");
    return level === 4 ? "critical" : level === 2 ? "warning" : "normal";
  };

  return {
    reading(): Reading | null {
      const vm = Buffer.alloc(VM_WORDS * 4);
      if (total === null || page === null || c.host_statistics64(host, HOST_VM_INFO64, ptr(vm), ptr(new Uint32Array([VM_WORDS]))) !== 0) return null;
      const available = (vm.readUInt32LE(VM.free) + vm.readUInt32LE(VM.external) + vm.readUInt32LE(VM.purgeable)) * page;
      const saved = (Number(vm.readBigUInt64LE(VM.stored)) - vm.readUInt32LE(VM.compressor)) * page;
      return { total, available, headroom: available - saved, pressure: pressure() };
    },
    startOf: pid => load(pid) ? started() : null,
    processes(): Proc[] {
      const count = c.proc_listallpids(ptr(pids), pids.byteLength);
      const out: Proc[] = [];
      for (const pid of pids.subarray(0, Math.max(0, count))) {
        if (pid <= 1 || !load(pid) || info.readUInt32LE(BSD.uid) !== uid) continue;
        const { path, env } = describe(pid);
        const mark = env?.find(entry => entry.startsWith(`${COMMAND_ENV}=`));
        out.push({ pid, ppid: info.readUInt32LE(BSD.ppid), pgid: info.readUInt32LE(BSD.pgid), started: started(), terminal: info.readUInt32LE(BSD.terminal) !== NO_TERMINAL,
          bytes: c.proc_pid_rusage(pid, 0, ptr(usage)) === 0 ? Number(usage.readBigUInt64LE(FOOTPRINT_AT)) : 0,
          path, commands: env === null ? null : commandIds(mark?.slice(COMMAND_ENV.length + 1)) });
      }
      return out;
    },
  };
}

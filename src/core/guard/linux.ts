import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { COMMAND_ENV, commandIds, type Pressure, type Proc, type Reading, type System } from "./types";

const TICK_MS = 10;
const STALL_WARNING = 10, STALL_CRITICAL = 40;

const read = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };

export function readingFrom(meminfo: string, psi: string | null): Reading | null {
  const bytes = (key: string): number | null => {
    const found = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1];
    return found === undefined ? null : Number(found) * 1024;
  };
  const total = bytes("MemTotal"), available = bytes("MemAvailable");
  if (total === null || available === null) return null;
  const stalled = Number(/^full avg10=([\d.]+)/m.exec(psi ?? "")?.[1] ?? 0);
  const pressure: Pressure = stalled >= STALL_CRITICAL ? "critical" : stalled >= STALL_WARNING ? "warning" : "normal";
  return { total, available, headroom: available + (bytes("SwapFree") ?? 0), pressure };
}

type Stat = { ppid: number; pgid: number; terminal: boolean; started: number };

export function parseStat(text: string): Stat | null {
  const fields = text.slice(text.lastIndexOf(")") + 2).trim().split(" ").map(Number);
  const ppid = fields[1], pgid = fields[2], terminal = fields[4], started = fields[19];
  return ppid === undefined || pgid === undefined || terminal === undefined || started === undefined ? null : { ppid, pgid, terminal: terminal !== 0, started };
}

function statOf(pid: number): Stat | null {
  const text = read(`/proc/${String(pid)}/stat`);
  return text === null ? null : parseStat(text);
}

function describe(pid: number): Proc | null {
  const folder = `/proc/${String(pid)}`;
  const stat = statOf(pid), status = read(`${folder}/status`);
  if (stat === null || status === null) return null;
  const kilobytes = (key: string): number => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
  const env = read(`${folder}/environ`);
  const mark = env?.split("\0").find(entry => entry.startsWith(`${COMMAND_ENV}=`));
  let path = "";
  try { path = readlinkSync(`${folder}/exe`); } catch { path = ""; }
  return { pid, ...stat, bytes: (kilobytes("RssAnon") + kilobytes("VmSwap")) * 1024, path, commands: env === null ? null : commandIds(mark?.slice(COMMAND_ENV.length + 1)) };
}

export function linuxSystem(): System {
  const uid = process.getuid?.() ?? -1;
  const mine = (pid: number): boolean => { try { return statSync(`/proc/${String(pid)}`).uid === uid; } catch { return false; } };
  const booted = Number(/^btime (\d+)/m.exec(read("/proc/stat") ?? "")?.[1] ?? 0) * 1000;
  return {
    clockOf: started => booted + started * TICK_MS,
    reading: () => { const meminfo = read("/proc/meminfo"); return meminfo === null ? null : readingFrom(meminfo, read("/proc/pressure/memory")); },
    startOf: pid => statOf(pid)?.started ?? null,
    processes: () => readdirSync("/proc").map(Number).filter(pid => Number.isInteger(pid) && pid > 1 && mine(pid)).map(describe).filter((proc): proc is Proc => proc !== null),
  };
}

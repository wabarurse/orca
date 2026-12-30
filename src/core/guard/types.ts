export type Pressure = "normal" | "warning" | "critical";
export type Reading = { total: number; available: number; headroom: number; pressure: Pressure };
export type Proc = { pid: number; ppid: number; pgid: number; started: number; terminal: boolean; bytes: number; path: string; commands: string[] | null };
export type System = { reading: () => Reading | null; processes: () => Proc[]; startOf: (pid: number) => number | null; clockOf: (started: number) => number };

export const COMMAND_ENV = "ORCA_COMMAND";
export const LAUNCH_ENV = "ORCA_LAUNCH";
export const GUARD_ENV = "ORCA_GUARD_DIR";

export const commandIds = (value: string | undefined): string[] => value === undefined ? [] : value.split(",").filter(id => id.length > 0);

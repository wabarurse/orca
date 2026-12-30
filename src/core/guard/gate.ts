import { loadConfig, ok, paths, type Result } from "../../config";
import { claimLaunch, guardFolder, knownCommands, readGuardState, recordCommand, serveLaunch, type LaunchKind, type Started } from "./registry";
import { COMMAND_ENV, commandIds, GUARD_ENV, LAUNCH_ENV } from "./types";

const PAUSE_MS = 30_000, HOLD_POLL_MS = 1000;
export const HOLD_MS = 30_000;
const LABEL_CHARS = 120;

let refusedAt = Number.NEGATIVE_INFINITY;
export const startsPaused = (now = Date.now()): boolean => now - refusedAt < PAUSE_MS;

export async function claimStart(kind: LaunchKind): Promise<Result<{ id: string; env: Record<string, string> }>> {
  const claimed = claimLaunch(kind, await loadConfig(), Date.now());
  if (!claimed.ok) { refusedAt = Date.now(); return claimed; }
  refusedAt = Number.NEGATIVE_INFINITY;
  return ok({ id: claimed.data, env: { [LAUNCH_ENV]: claimed.data, [GUARD_ENV]: guardFolder() } });
}

export function nowServing(kind: LaunchKind): void {
  serveLaunch(process.env[LAUNCH_ENV] ?? crypto.randomUUID(), kind, Date.now());
  Reflect.deleteProperty(process.env, LAUNCH_ENV);
  const inherited = commandIds(process.env[COMMAND_ENV]);
  if (inherited.length === 0) return;
  const own = knownCommands(inherited);
  process.env[COMMAND_ENV] = inherited.filter(id => !own.includes(id)).join(",");
}

export async function heldBack(): Promise<string | null> {
  const { memoryGuard, maxCommandProcesses } = await loadConfig();
  const state = readGuardState(Date.now());
  if (state.processes >= maxCommandProcesses) return `commands started by agents already run ${String(state.processes)} processes on this machine (maxCommandProcesses ${String(maxCommandProcesses)} in config.toml)`;
  return memoryGuard && state.level !== "ok" ? `this machine is running out of memory (${state.reason})` : null;
}

export const heldText = (what: string, why: string): string =>
  `orca did not start ${what}: ${why}. New agents and commands are held and work again on their own once that clears. Stop what you started and no longer need, work with less at once, and do not retry in a loop; reading files and \`kill <pid>\` still work`;

export async function waitWhileHeld(signal: AbortSignal, forMs: number): Promise<string | null> {
  const until = Date.now() + forMs;
  let why = await heldBack();
  while (why !== null && Date.now() < until) {
    signal.throwIfAborted();
    await Bun.sleep(Math.min(HOLD_POLL_MS, forMs));
    why = await heldBack();
  }
  return why;
}

export function commandEnv(command: { conversation: string; agent: string; label: string; tool: Started["tool"] }): { id: string; env: Record<string, string> } {
  const id = crypto.randomUUID();
  recordCommand({ ...command, id, home: paths.root, label: (command.label.split("\n")[0] ?? "").slice(0, LABEL_CHARS) }, Date.now());
  return { id, env: { [COMMAND_ENV]: [...commandIds(process.env[COMMAND_ENV]), id].join(","), [GUARD_ENV]: guardFolder() } };
}

import { fail, ok, type Result } from "../../config";

export const CHAIN_ENV = "ORCA_LAUNCH_CHAIN";
export const CHAIN_WINDOW_MS = 60 * 60_000;

export function nextChain(chain: string | undefined, limit: number, now: number): Result<string> {
  const launches = chain === undefined || chain.length === 0 ? [] : chain.split(",").map(Number);
  if (!launches.every(Number.isSafeInteger)) return fail(`${CHAIN_ENV} is not a list of launch times; unset it and try again`);
  const recent = launches.filter(at => now - at < CHAIN_WINDOW_MS);
  if (recent.length >= limit) return fail(`orca processes have started each other ${String(recent.length)} deep within an hour, which looks like something starting itself in a loop; nothing was started. Run orca from a fresh terminal, or raise maxLaunchDepth (${String(limit)}) in config.toml if this nesting is intended`);
  return ok([...recent, now].join(","));
}

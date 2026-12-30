import { ok, type Result } from "../../config";
import { refuse } from "./refusal";

export const CHAIN_ENV = "ORCA_LAUNCH_CHAIN";
export const CHAIN_WINDOW_MS = 5 * 60_000;

export function nextChain(chain: string | undefined, limit: number, now: number): Result<string> {
  const launches = chain === undefined || chain.length === 0 ? [] : chain.split(",").map(Number);
  if (!launches.every(Number.isSafeInteger)) return refuse(`${CHAIN_ENV} is not a list of launch times, so nothing was started. Run orca again with it unset (env -u ${CHAIN_ENV} orca), and restart the chat this came from the same way`);
  const recent = launches.filter(at => now - at < CHAIN_WINDOW_MS);
  if (recent.length >= limit) return refuse(`orca processes have started each other ${String(recent.length)} deep within 5 minutes, which looks like something starting itself in a loop; nothing was started. Wait 5 minutes or run orca from a fresh terminal, or raise maxLaunchDepth (${String(limit)}) in config.toml if this nesting is intended`);
  return ok([...recent, now].join(","));
}

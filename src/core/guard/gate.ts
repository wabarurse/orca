import { AsyncLocalStorage } from "node:async_hooks";
import { totalmem } from "node:os";
import { loadConfig, ok, paths, type Result } from "../../config";
import { claimLaunch, guardFolder, heldBack, knownCommands, recordCommand, serveLaunch, type LaunchKind, type Started } from "./registry";
import { refuse } from "../runner/refusal";
import { COMMAND_ENV, commandIds, GUARD_ENV, LAUNCH_ENV } from "./types";

const HOLD_POLL_MS = 1000;
export const HOLD_MS = 30_000;
const LABEL_CHARS = 120;

const MOST_PROCESSES = 120, PER_GIGABYTE = 3, FEWEST_PROCESSES = 24;

export const processLimit = (configured: number, memory: number): number =>
  configured > 0 ? configured : Math.min(MOST_PROCESSES, Math.max(FEWEST_PROCESSES, Math.round(memory / 1024 ** 3) * PER_GIGABYTE));

function inBackground(kind: LaunchKind): boolean {
  const agent = process.env.ORCA_AGENT;
  return kind === "agent" || (agent !== undefined && agent !== "orchestrator") || commandIds(process.env[COMMAND_ENV]).length > 0;
}

const toolCommand = new AsyncLocalStorage<string | null>();
export const forCommand = <T>(command: string | null, run: () => T): T => toolCommand.run(command, run);
export const currentCommand = (): string | null => toolCommand.getStore() ?? null;

export async function claimStart(kind: LaunchKind): Promise<Result<{ id: string; env: Record<string, string> }>> {
  const held = kind !== "daemon" && inBackground(kind) ? heldBack() : null;
  if (held !== null) return refuse(heldText(`this ${kind}`, held));
  const config = await loadConfig();
  const claimed = claimLaunch(kind, { ...config, maxProcesses: processLimit(config.maxProcesses, totalmem()) }, Date.now());
  if (!claimed.ok) return claimed;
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

export const heldText = (what: string, why: string): string =>
  `orca did not start ${what}: ${why}. New agents and commands are held and work again on their own once that clears. Stop what you started and no longer need, work with less at once, and do not retry in a loop; reading files and commands that stop things (\`kill\`, \`docker stop\`) still work`;

export async function waitWhileHeld(signal: AbortSignal, forMs: number): Promise<string | null> {
  const until = Date.now() + forMs;
  let why = heldBack();
  while (why !== null && Date.now() < until) {
    signal.throwIfAborted();
    await Bun.sleep(Math.min(HOLD_POLL_MS, forMs));
    why = heldBack();
  }
  return why;
}

export function commandEnv(command: { conversation: string; agent: string; label: string; tool: Started["tool"] }): { id: string; env: Record<string, string> } {
  const id = crypto.randomUUID();
  recordCommand({ ...command, id, home: paths.root, label: (command.label.split("\n")[0] ?? "").slice(0, LABEL_CHARS) }, Date.now());
  return { id, env: { [COMMAND_ENV]: [...commandIds(process.env[COMMAND_ENV]), id].join(","), [GUARD_ENV]: guardFolder() } };
}

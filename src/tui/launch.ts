import { BUILD_ID } from "../config";
import { selfCommand, useSelfCommand } from "../core/runner/runtime";
import { inRex } from "./components/notify";
import { claimShelf, cleanTabLinks, cloneFile, tabFolder, tabName } from "./tab-link";
import { canSupervise, execve, silenceStderr, takeForeground } from "./tab-native";
import { handOff, openingConversation, superviseTabs, takeRunning, type Child, type Env, type Running } from "./tab-supervisor";

const ORPHAN_CHECK_MS = 1000;

const spawnChild: Child = async (argv, env) => {
  const child = Bun.spawn(argv, { env, stdio: ["inherit", "inherit", "inherit"] });
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
  const signals: NodeJS.Signals[] = ["SIGHUP", "SIGTERM", "SIGINT"];
  for (const signal of signals) process.on(signal, forward);
  try { return await child.exited; } finally { for (const signal of signals) process.off(signal, forward); }
};

const ownCommand = (): string[] | null => {
  try { return selfCommand(); } catch { return null; }
};

function watchSupervisor(): void {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid === parent) return;
    silenceStderr();
    process.kill(process.pid, "SIGHUP");
  }, ORPHAN_CHECK_MS).unref();
}

async function supervise(directory: string, conversation: string | null, self: string[], running: Running, env: Env): Promise<number> {
  cleanTabLinks(Date.now());
  const release = claimShelf(self[0] ?? process.execPath);
  try {
    const opening = await openingConversation(directory, conversation);
    const first = running.resume ?? { id: opening.conversation.id, name: tabName(opening.conversation.name, opening.conversation.directory), fresh: opening.fresh, drafts: {} };
    return await superviseTabs(first, { self, child: spawnChild, exec: execve, env, build: BUILD_ID, now: Date.now, folder: tabFolder(), clone: cloneFile });
  } finally { release(); }
}

export async function launchTui(directory: string, conversation: string | null, env: Env = process.env): Promise<number> {
  const running = takeRunning(env);
  if (running.self !== null) useSelfCommand(running.self);
  const rex = inRex(env);
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const self = ownCommand();
  if (rex && running.handoff === null && interactive && canSupervise() && self !== null) return supervise(directory, conversation, self, running, env);
  if (running.handoff !== null) watchSupervisor();
  const front = rex && running.handoff !== null && !running.failed && !running.paused ? takeForeground() : null;
  const failed = running.failed || (rex && running.handoff === null) || (front !== null && !front.ok);
  const { startTui } = await import("./app");
  return startTui(directory, conversation, { rex, running: { ...running, failed }, relaunch: request => handOff(running.handoff, request, BUILD_ID) });
}

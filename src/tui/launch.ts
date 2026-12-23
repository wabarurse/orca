import { selfCommand } from "../core/runner/runtime";
import { inRex } from "./components/notify";
import { canSupervise, cleanTabLinks, handOff, openingConversation, superviseTabs, tabName, takeForeground, takeRunning, type Child, type Env } from "./tab-link";

const spawnChild: Child = async (argv, env) => {
  const child = Bun.spawn(argv, { env, stdio: ["inherit", "inherit", "inherit"] });
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
  const signals: NodeJS.Signals[] = ["SIGHUP", "SIGTERM"];
  for (const signal of signals) process.on(signal, forward);
  try { return await child.exited; } finally { for (const signal of signals) process.off(signal, forward); }
};

const ownCommand = (): string[] | null => {
  try { return selfCommand(); } catch { return null; }
};

export async function launchTui(directory: string, conversation: string | null, env: Env = process.env): Promise<number> {
  const running = takeRunning(env);
  const rex = inRex(env);
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const self = ownCommand();
  if (rex && running.handoff === null && interactive && canSupervise() && self !== null) {
    cleanTabLinks(Date.now(), self[0] ?? process.execPath);
    const opening = await openingConversation(directory, conversation);
    const first = { id: opening.conversation.id, name: tabName(opening.conversation.name, opening.conversation.directory), fresh: opening.fresh, drafts: {} };
    return superviseTabs(first, self, spawnChild, env);
  }
  const front = rex && running.handoff !== null && !running.failed ? takeForeground() : null;
  const failed = running.failed || (rex && running.handoff === null) || (front !== null && !front.ok);
  const { startTui } = await import("./app");
  return startTui(directory, conversation, { rex, running: { ...running, failed }, relaunch: request => handOff(running.handoff, request) });
}

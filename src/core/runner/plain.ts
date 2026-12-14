import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fail } from "../../config";
import type { Launch, Runner } from "../plugins/types";
import { launchCommand } from "./launch";
import { listRuns, live, liveNow } from "./runs";

function signal(target: number): boolean {
  try { process.kill(target, "SIGTERM"); return true; } catch { return false; }
}

export const plainRunner: Runner = {
  name: "plain",
  async start(launch: Launch) {
    mkdirSync(dirname(launch.log), { recursive: true, mode: 0o700 });
    const command = await launchCommand(launch);
    try {
      const proc = Bun.spawn(command.argv, { cwd: launch.cwd, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
      proc.unref();
      return { handle: String(proc.pid), pid: proc.pid };
    } catch (error) {
      await command.cleanup();
      throw error;
    }
  },
  async alive(conversation: string) {
    return (await listRuns(conversation)).filter(run => run.runner === "plain" && live(run)).map(run => run.agent);
  },
  async stop(conversation: string, agent: string) {
    const run = (await listRuns(conversation)).find(r => r.agent === agent);
    if (run === undefined || !liveNow(run)) return;
    const leader = Number.parseInt(run.handle, 10);
    if (Number.isInteger(leader) && leader > 0) signal(-leader);
    if (run.pid !== null && !signal(-run.pid)) signal(run.pid);
  },
  async attach() {
    return fail("the plain runner runs things without a window; pick tmux or rex with /mux to attach to new agents and commands");
  },
};

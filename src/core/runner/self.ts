import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { BUILD_ID, ok, parseJson, type Result } from "../../config";
import { refuse } from "./refusal";

export type Entry = { forced: string | null; compiled: boolean; executable: string; script: string };

const MAIN = resolve(import.meta.dir, "../../cli/main.ts");
const Command = z.array(z.string()).min(1);

const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

const currentEntry = (): Entry => ({ forced: process.env.ORCA_SELF ?? null, compiled: BUILD_ID !== "development", executable: process.execPath, script: Bun.main });

export function selfCommand(entry: Entry = currentEntry()): Result<string[]> {
  if (entry.forced !== null && entry.forced.length > 0) {
    const json = parseJson(entry.forced);
    const command = json.ok ? Command.safeParse(json.data) : null;
    return command !== null && command.success ? ok(command.data) : refuse("ORCA_SELF must be a JSON list of strings (the command that runs orca)");
  }
  if (entry.compiled) return ok([entry.executable]);
  if (real(entry.script) === real(MAIN)) return ok([entry.executable, entry.script]);
  return refuse(`${entry.script} is not orca, so orca will not start it again as a daemon, plugin host or agent. Run the orca command instead of a script that imports orca, or set ORCA_SELF to the command that runs orca, e.g. ORCA_SELF='["orca"]'`);
}

import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, fail, ok, type Result } from "../../config";
import { writeAtomic } from "../conversations";
import { syncDir } from "./transport";

export type Saved = { key: string; body: string | null };

export const backupDir = (): string => join(syncDir(), "backups");

export async function saveBackup(scope: string, items: readonly Saved[], part: number): Promise<Result<string | null>> {
  if (items.length === 0) return ok(null);
  const file = join(backupDir(), `${scope}-${new Date().toISOString().replaceAll(":", "-")}-${part}.json`);
  try {
    await mkdir(backupDir(), { recursive: true, mode: 0o700 });
    await writeAtomic(file, JSON.stringify({ scope, savedAt: new Date().toISOString(), note: "local values replaced by the server's copy on the first sync", items }, null, 2));
    await chmod(file, 0o600);
    return ok(file);
  } catch (error) { return fail(`could not save the local copy before replacing it: ${errorMessage(error)}`); }
}

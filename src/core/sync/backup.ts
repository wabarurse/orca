import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, fail, ok, type Result } from "../../config";
import { writeAtomic } from "../conversations";
import { syncDir } from "./transport";

export type Saved = { key: string; body: string | null };

export const backupDir = (): string => join(syncDir(), "backups");

export const FOLDER_BACKUPS = ["plugins", "bubbles"] as const;
export type FolderBackup = (typeof FOLDER_BACKUPS)[number];
export const BACKUP_NAME = /-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2}\.\d{3}Z)$/;

export async function freshBackup(kind: FolderBackup, name: string): Promise<string> {
  const folder = join(backupDir(), kind);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return join(folder, `${name}-${new Date().toISOString().replaceAll(":", "-")}`);
}

export function backedUpMs(name: string): number | null {
  const at = BACKUP_NAME.exec(name);
  return at === null ? null : Date.parse(`${at[1] ?? ""}:${at[2] ?? ""}:${at[3] ?? ""}`);
}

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

import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./command";

export type Change = { path: string; disposition: string };

const SCRATCH = /^\.[a-f0-9]+-[a-f0-9]+\.bun-build$/;
export const isScratchName = (name: string): boolean => SCRATCH.test(name);
export const scratchStamp = (info: { mtimeMs: number; size: number }): string => `${String(info.mtimeMs)}:${String(info.size)}`;

export async function scratchUnused(app: string, name: string): Promise<{ stamp: string; size: number } | null> {
  if (!isScratchName(name)) return null;
  const path = join(app, name), st = await lstat(path).catch(() => null);
  if (st === null || !st.isFile() || st.uid !== process.getuid?.() || Date.now() - st.mtimeMs < 86_400_000) return null;
  const users = await run(["lsof", "-t", "--", path], app, process.env);
  if (users.code !== 1 || users.out.trim().length > 0 || users.err.trim().length > 0) return null;
  return { stamp: scratchStamp(st), size: st.size };
}

export async function pruneBuildScratch(app: string, apply: boolean): Promise<Change[]> {
  const changes: Change[] = [];
  for (const name of await readdir(app).catch((): string[] => [])) {
    if (await scratchUnused(app, name) === null) continue;
    const path = join(app, name);
    if (apply) await rm(path);
    changes.push({ path, disposition: apply ? "removed unused Bun scratch" : "eligible: unused Bun scratch older than one day" });
  }
  return changes;
}

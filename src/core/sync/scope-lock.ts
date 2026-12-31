import { fail, ok, type Result } from "../../config";
import { describeOwner, lockOwner, tryStorageLock } from "../lock";
import type { Progress } from "./events";
import { formatDuration, syncLock } from "./transport";

export const LOCK_WAIT_MS = 120_000;

export async function underSyncLock<T>(scope: string, what: string, progress: Progress, waitMs: number, action: () => Promise<T>): Promise<Result<T, string>> {
  const path = syncLock(scope), started = Date.now();
  let told = false;
  for (;;) {
    const release = await tryStorageLock(path, null);
    if (release !== null) { try { return ok(await action()); } finally { await release(); } }
    const owner = describeOwner(await lockOwner(path));
    if (Date.now() - started >= waitMs) return fail(`${what}: another sync (${owner}) still holds ${path} after ${formatDuration(waitMs)}`);
    if (!told) progress({ kind: "wait", text: `${what}: waiting for another sync to finish (${owner})` });
    told = true;
    await Bun.sleep(200);
  }
}

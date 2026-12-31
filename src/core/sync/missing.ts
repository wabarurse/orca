import { join } from "node:path";
import { z } from "zod";
import { withStorageLock } from "../lock";
import { readParsed, syncDir, syncLock, writeJson } from "./transport";

export const AUTO_AFTER_MS = 60 * 60_000;
const MissingFile = z.record(z.string(), z.number());

export async function deletionsToSend(kind: "plugin" | "bubble", missing: readonly string[], synced: number, auto: boolean): Promise<string[]> {
  const now = Date.now(), key = (name: string): string => `${kind}:${name}`;
  const since = await withStorageLock(syncLock("missing"), async () => {
    const file = join(syncDir(), "missing.json"), before = await readParsed(file, MissingFile) ?? {};
    const others = Object.entries(before).filter(([entry]) => !entry.startsWith(key("")));
    const next = Object.fromEntries([...others, ...missing.map((name): [string, number] => [key(name), Math.min(before[key(name)] ?? now, now)])]);
    if (JSON.stringify(next) !== JSON.stringify(before)) await writeJson(file, next);
    return next;
  });
  if (!auto) return [...missing];
  return synced > 1 && missing.length === synced ? [] : missing.filter(name => now - (since[key(name)] ?? now) >= AUTO_AFTER_MS);
}

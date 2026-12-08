import { listConversations, readConversation } from "../conversations";
import { daemonPid, readStatus } from "../daemon/channel";
import { tryStorageLock, withStorageLock } from "../lock";
import { listRuns, live } from "../runner/runs";
import { describeCounts, listServerBubbles, readManifest, readSettings, syncLock, syncOne, syncPluginsOnly } from "./client";
import { USER_SCOPE } from "./items";
import { newestWrite } from "./local";

export const IDLE_MS = 5 * 60_000;
const CHECK_MS = 30_000, MAX_BACKOFF_MS = 3_600_000, TIMEOUT_MS = 60_000;

async function busy(bubble: string): Promise<boolean> {
  for (const chat of (await listConversations()).filter(c => c.bubble === bubble)) {
    if (await daemonPid(chat.id) !== null && (await readStatus(chat.id))?.state === "turn") return true;
    if ((await listRuns(chat.id)).some(run => run.agent !== "orchestrator" && live(run))) return true;
  }
  return false;
}

export function autoSync(conversation: string, log: (text: string) => void): () => Promise<void> {
  let next = 0, backoff = CHECK_MS, started = false, running = false;
  const once = async (): Promise<void> => {
    const settings = await readSettings();
    if (settings === null) return;
    const bubble = (await readConversation(conversation))?.bubble ?? null;
    const now = Date.now(), first = !started;
    started = true;
    const due: string[] = [];
    for (const scope of [...(bubble === null ? [] : [bubble]), USER_SCOPE].filter(s => !settings.off.includes(s))) {
      const written = await newestWrite(scope), manifest = await readManifest(scope);
      if (!first && (now - written < IDLE_MS || (scope !== USER_SCOPE && await busy(scope)))) continue;
      if (first || written > manifest.syncedAt || now - manifest.checkedAt >= IDLE_MS) due.push(scope);
    }
    if (due.length === 0) return;
    const rows = await listServerBubbles(settings, TIMEOUT_MS);
    if (!rows.ok) throw new Error(rows.error.message);
    for (const scope of due) {
      const release = await tryStorageLock(syncLock(scope), conversation);
      if (release === null) continue;
      try {
        const result = await syncOne(settings, scope, rows.data, TIMEOUT_MS);
        if (result.error !== null) throw new Error(result.error);
        if (result.outcome !== "unchanged") log(`sync ${result.name}: ${result.outcome} ↑ ${describeCounts(result.pushed)} ↓ ${describeCounts(result.pulled)}\n`);
        for (const warning of result.warnings) log(`sync: ${warning}\n`);
      } finally { await release(); }
    }
    const staged = await withStorageLock(syncLock("plugins"), () => syncPluginsOnly(settings, TIMEOUT_MS));
    if (staged.length > 0) log(`sync: plugins staged, waiting for orca sync to approve: ${staged.join(", ")}\n`);
  };
  return async () => {
    if (running || Date.now() < next) return;
    running = true;
    try {
      await once();
      backoff = CHECK_MS;
      next = Date.now() + CHECK_MS;
    } catch (error) {
      log(`sync: ${String(error)}; retrying in ${Math.round(backoff / 1000)} s\n`);
      next = Date.now() + backoff;
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    } finally { running = false; }
  };
}

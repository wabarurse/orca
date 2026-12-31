import { rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, paths } from "../../config";
import { freshBackup } from "./backup";
import { DeletePluginReply, PluginDeletion, editStamp, laterStamp, stampMs, type PluginRow } from "./items";
import { deletionsToSend } from "./missing";
import { forgetPlugin, gone, pluginMissing, type KnownPlugin, type KnownPlugins } from "./plugin-state";
import { LIST_MS } from "./stage";
import { call, type Problem, type Settings } from "./transport";

export type ServerDeletions = { state: "read"; list: PluginDeletion[] } | { state: "old server" } | { state: "unread"; problem: string };
export type RemovedPlugin = { name: string; backup: string };
export type Deleting = {
  settings: Settings; rows: readonly PluginRow[]; server: ServerDeletions; known: KnownPlugins; absent: Set<string>;
  out: { deleted: string[]; removed: RemovedPlugin[]; warnings: string[] };
};

export async function readDeletions(settings: Settings, timeoutMs: number): Promise<ServerDeletions> {
  const listed = await call(settings, settings.server, "GET", "/v1/plugins/deleted", null, z.array(PluginDeletion), timeoutMs);
  if (listed.ok) return { state: "read", list: listed.data };
  return listed.error.kind === "no route" ? { state: "old server" } : { state: "unread", problem: listed.error.message };
}

export type LocalCopy = { name: string; hash: string; editedMs: number; approved: boolean };

export function localCopyFate(copy: LocalCopy, entry: KnownPlugin | undefined, deletion: PluginDeletion): "leave" | "push" | "remove" {
  if (entry?.state === "gone") return copy.approved ? "push" : "leave";
  const edited = copy.hash !== deletion.hash && copy.hash !== entry?.hash && copy.editedMs > stampMs(deletion.stamp);
  if (edited) return copy.approved ? "push" : "leave";
  return entry === undefined ? "leave" : "remove";
}

export async function removeDeleted(round: Deleting, name: string, deletion: PluginDeletion): Promise<void> {
  try {
    const backup = await freshBackup("plugins", name);
    await rename(join(paths.plugins, name), backup);
    round.known[name] = gone(deletion.hash, deletion.stamp);
    round.out.removed.push({ name, backup });
    round.out.warnings.push(...await forgetPlugin(name));
  } catch (error) { round.out.warnings.push(`${name} was deleted on another device but stays here, because its copy could not be saved: ${errorMessage(error)}`); }
}

async function settleAbsent(round: Deleting): Promise<void> {
  for (const { name, hash, stamp } of round.server.state === "read" ? round.server.list : []) {
    const entry = round.known[name];
    if (round.settings.pluginsOff.includes(name) || (entry?.state === "gone" && entry.stamp >= stamp) || !await pluginMissing(name)) continue;
    round.known[name] = gone(hash, stamp);
    round.out.warnings.push(...await forgetPlugin(name));
  }
}

async function sendDeletion(round: Deleting, name: string): Promise<Problem | null> {
  const entry = round.known[name];
  if (entry === undefined || !await pluginMissing(name)) return null;
  const stamp = editStamp(entry.seenAt, round.settings.device, laterStamp(entry.stamp, entry.seenStamp));
  const sent = await call(round.settings, round.settings.server, "DELETE", `/v1/plugins/${name}`, { stamp }, DeletePluginReply, LIST_MS);
  if (!sent.ok && sent.error.kind === "unreachable") return { ...sent.error, message: `deleting plugin ${name} on ${round.settings.server}: ${sent.error.message}` };
  if (!sent.ok) { round.out.warnings.push(`${name} was not deleted on the server: ${sent.error.message}`); return null; }
  if (sent.data.result === "older") {
    delete round.known[name];
    round.absent.delete(name);
    round.out.warnings.push(`${name} was deleted here, but it changed on another device after that, so it stays`);
    return null;
  }
  round.known[name] = gone(entry.hash, stamp);
  round.out.deleted.push(name);
  round.out.warnings.push(...await forgetPlugin(name));
  return null;
}

export async function syncDeletions(round: Deleting, auto: boolean): Promise<Problem | null> {
  await settleAbsent(round);
  const tracked = Object.entries(round.known).filter(([name, entry]) => entry.state === "synced" && !round.settings.pluginsOff.includes(name)).map(([name]) => name);
  for (const name of tracked) if (await pluginMissing(name)) round.absent.add(name);
  const missing = [...round.absent].filter(name => round.rows.some(row => row.name === name));
  const sending = await deletionsToSend("plugin", missing, tracked.length, auto);
  if (missing.length > 0 && round.server.state !== "read") {
    round.out.warnings.push(round.server.state === "unread" ? `deleted plugins (${missing.join(", ")}) could not be synced: ${round.server.problem}`
      : `the sync server is too old to delete plugins (${missing.join(", ")}): redeploy it, then run orca sync again; everything else synced`);
    return null;
  }
  for (const name of sending) {
    const stopped = await sendDeletion(round, name);
    if (stopped !== null) return stopped;
  }
  return null;
}

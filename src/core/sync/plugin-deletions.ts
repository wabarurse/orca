import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, paths, type Result } from "../../config";
import { backupDir } from "./backup";
import { DeletePluginReply, PluginDeletion, editStamp, stampMs, type PluginRow } from "./items";
import { changeKnown, forgetPlugin, gone, kept, pluginMissing, type KnownPlugin, type KnownPlugins, type PluginsFolder } from "./plugin-state";
import { LIST_MS } from "./stage";
import { call, type Problem, type Settings } from "./transport";

export const MANY_DELETIONS = 3;
export type ServerDeletions = { state: "read"; list: PluginDeletion[] } | { state: "old server" } | { state: "unread"; problem: string };
export type PendingRemoval = { name: string; hash: string; stamp: string; from: string; changed: boolean };
export type Deleting = {
  settings: Settings; rows: readonly PluginRow[]; server: ServerDeletions; known: KnownPlugins;
  out: { deleted: string[]; waiting: string[]; warnings: string[] };
};

export async function readDeletions(settings: Settings, timeoutMs: number): Promise<ServerDeletions> {
  const listed = await call(settings, settings.server, "GET", "/v1/plugins/deleted", null, z.array(PluginDeletion), timeoutMs);
  if (listed.ok) return { state: "read", list: listed.data };
  return listed.error.kind === "missing" ? { state: "old server" } : { state: "unread", problem: listed.error.message };
}

async function settleAbsent(round: Deleting, deletion: PluginDeletion): Promise<void> {
  const entry = round.known[deletion.name];
  if (entry !== undefined && entry.state === "gone" && entry.stamp >= deletion.stamp) return;
  await forgetPlugin(deletion.name);
  round.known[deletion.name] = gone(deletion.hash, deletion.stamp);
}

function deletedHere(round: Deleting, name: string, entry: KnownPlugin, folder: PluginsFolder): boolean {
  const row = round.rows.find(r => r.name === name);
  if (row === undefined) { if (round.server.state !== "unread") delete round.known[name]; return false; }
  const stamp = entry.missingSince ?? editStamp(Math.min(folder.changedMs, Date.now()), round.settings.device, entry.stamp);
  if (row.stamp > stamp) {
    delete round.known[name];
    round.out.warnings.push(`${name} was deleted here, but ${row.from} changed it later, so it stays on the server`);
    return false;
  }
  round.known[name] = { ...entry, missingSince: stamp };
  return true;
}

const inFolder = (folder: PluginsFolder, name: string): Promise<boolean> => folder.names.has(name) ? Promise.resolve(true) : pluginMissing(name).then(missing => !missing);

type Missing = { found: string[]; seenBefore: string[]; remaining: number };

async function missingPlugins(round: Deleting, folder: PluginsFolder): Promise<Missing> {
  const out: Missing = { found: [], seenBefore: [], remaining: 0 };
  for (const [name, entry] of Object.entries(round.known).filter(([key, known]) => known.state !== "gone" && !round.settings.pluginsOff.includes(key))) {
    if (await inFolder(folder, name)) { out.remaining++; continue; }
    if (entry.state === "kept") { round.known[name] = gone(entry.hash, entry.stamp); continue; }
    if (!deletedHere(round, name, entry, folder)) continue;
    out.found.push(name);
    if (entry.missingSince !== null) out.seenBefore.push(name);
  }
  return out;
}

export async function sendDeletion(round: Deleting, name: string): Promise<Problem | null> {
  const entry = round.known[name];
  if (entry === undefined || entry.missingSince === null || !await pluginMissing(name)) return null;
  const sent = await call(round.settings, round.settings.server, "DELETE", `/v1/plugins/${name}`, { stamp: entry.missingSince }, DeletePluginReply, LIST_MS);
  if (!sent.ok && sent.error.kind === "unreachable") return { ...sent.error, message: `deleting plugin ${name} on ${round.settings.server}: ${sent.error.message}` };
  if (!sent.ok) { round.out.warnings.push(`${name} was not deleted on the server: ${sent.error.message}`); return null; }
  if (sent.data.result === "older") {
    delete round.known[name];
    round.out.warnings.push(`${name} was deleted here, but another device changed it later, so it stays on the server`);
    return null;
  }
  await forgetPlugin(name);
  round.known[name] = gone(entry.hash, entry.missingSince);
  round.out.deleted.push(name);
  return null;
}

async function settleDeletions(round: Deleting, folder: PluginsFolder, deletions: readonly PluginDeletion[]): Promise<void> {
  for (const deletion of deletions) {
    if (!round.settings.pluginsOff.includes(deletion.name) && !await inFolder(folder, deletion.name)) await settleAbsent(round, deletion);
  }
}

function heldBack(round: Deleting, missing: Missing): boolean {
  const { server, out } = round;
  switch (server.state) {
    case "old server":
      out.warnings.push(`the sync server is too old to delete plugins (${missing.found.join(", ")}): redeploy it, then run orca sync again; everything else synced`);
      return true;
    case "unread": out.warnings.push(`deleted plugins could not be synced: ${server.problem}`); return true;
    case "read": {
      const many = missing.found.length > MANY_DELETIONS || missing.remaining === 0;
      if (many) out.waiting.push(...missing.found);
      return many;
    }
  }
}

export async function pushDeletions(round: Deleting, folder: PluginsFolder | null, auto: boolean): Promise<Problem | null> {
  if (folder === null) {
    if (Object.entries(round.known).some(([name, entry]) => entry.state === "synced" && !round.settings.pluginsOff.includes(name))) {
      round.out.warnings.push(`${paths.plugins} is missing or unreadable, so no plugin counts as deleted`);
    }
    return null;
  }
  if (round.server.state === "read") await settleDeletions(round, folder, round.server.list);
  const missing = await missingPlugins(round, folder);
  if (missing.found.length === 0 || heldBack(round, missing)) return null;
  for (const name of auto ? missing.seenBefore : missing.found) {
    const stopped = await sendDeletion(round, name);
    if (stopped !== null) return stopped;
  }
  return null;
}

export type LocalCopy = { name: string; hash: string; editedMs: number; approved: boolean };

const editedHere = (copy: LocalCopy, entry: KnownPlugin | undefined, deletion: PluginDeletion): boolean =>
  copy.hash !== deletion.hash && !(entry !== undefined && entry.hash === copy.hash && entry.stamp < deletion.stamp);

export function localCopyFate(copy: LocalCopy, entry: KnownPlugin | undefined, deletion: PluginDeletion): "skip" | "push" | "remove" {
  if (entry !== undefined && entry.stamp >= deletion.stamp) {
    if (entry.state === "kept") return "skip";
    if (entry.state === "gone") return copy.approved ? "push" : "skip";
  }
  return (entry === undefined || editedHere(copy, entry, deletion)) && copy.approved && copy.editedMs > stampMs(deletion.stamp) ? "push" : "remove";
}

export const removalOf = (copy: LocalCopy, entry: KnownPlugin | undefined, deletion: PluginDeletion): PendingRemoval =>
  ({ name: copy.name, hash: copy.hash, stamp: deletion.stamp, from: deletion.from, changed: editedHere(copy, entry, deletion) });

export async function keepRemoved(removals: readonly PendingRemoval[]): Promise<void> {
  await changeKnown(known => { for (const item of removals) known[item.name] = kept(item.hash, item.stamp); });
}

export async function removePlugin(item: PendingRemoval, currentHash: () => Promise<string | null>): Promise<Result<string>> {
  let done: Result<string> = fail(`${item.name} was not removed`);
  await changeKnown(async known => {
    if (await currentHash() !== item.hash) { done = fail(`${item.name} changed while you were asked, so it was not removed; run orca sync again`); return; }
    const target = join(backupDir(), "plugins", `${item.name}-${new Date().toISOString().replaceAll(":", "-")}`);
    try {
      await mkdir(join(backupDir(), "plugins"), { recursive: true, mode: 0o700 });
      await rename(join(paths.plugins, item.name), target);
    } catch (error) { done = fail(`${item.name} could not be moved to ${target}: ${errorMessage(error)}`); return; }
    await forgetPlugin(item.name);
    known[item.name] = gone(item.hash, item.stamp);
    done = ok(target);
  });
  return done;
}

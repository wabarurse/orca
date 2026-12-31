import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ok, paths, type Result } from "../../config";
import { readBubble, removeUnusedBubble, type Bubble } from "../bubbles";
import { listConversations } from "../conversations";
import { withStorageLock } from "../lock";
import { blank, failed, silent, type Progress, type ScopeResult } from "./events";
import { BUBBLE_DELETED, MISC_ID, SCOPE, SERVER_DEVICE, STAMP, SyncResponse, USER_SCOPE, editStamp, laterStamp, type BubbleRow } from "./items";
import { readManifest, removeManifest, type Manifest } from "./manifest";
import { deletionsToSend } from "./missing";
import { LOCK_WAIT_MS, underSyncLock } from "./scope-lock";
import { call, readParsed, readSettings, saveSettings, syncDir, syncLock, writeJson, type Settings } from "./transport";

const Removal = z.object({ name: z.string(), stamp: z.string().regex(STAMP) });
type Removal = z.infer<typeof Removal>;
const Removals = z.record(z.string().regex(SCOPE), Removal);
type Removals = z.infer<typeof Removals>;
const SEND_MS = 30_000;
const file = (): string => join(syncDir(), "bubble-deletions.json");

export const recordedRemovals = async (): Promise<Removals> => await readParsed(file(), Removals) ?? {};

async function change(edit: (removals: Removals) => void): Promise<void> {
  await withStorageLock(syncLock("bubble-deletions"), async () => {
    const removals = await recordedRemovals();
    edit(removals);
    await writeJson(file(), removals);
  });
}

const forget = (id: string): Promise<void> => change(removals => { delete removals[id]; });

function stampAfter(manifest: Manifest, ms: number): string {
  const known = [...Object.values(manifest.items), ...Object.values(manifest.pending)].reduce<string | null>((latest, entry) => laterStamp(latest, entry.stamp), null);
  return editStamp(ms, SERVER_DEVICE, known);
}

export async function resumeBubble(id: string): Promise<void> {
  await forget(id);
  if (id !== USER_SCOPE && await readBubble(id) === null) await removeManifest(id);
}

async function stopSyncing(id: string): Promise<void> {
  await removeManifest(id);
  const settings = await readSettings();
  if (settings !== null && !settings.off.includes(id)) await saveSettings({ ...settings, off: [...settings.off, id] });
}

export type RemovedHere = { backup: string; carried: boolean };

export async function removeBubbleHere(bubble: Bubble, reach: "synced" | "here"): Promise<Result<RemovedHere>> {
  const { id, name } = bubble;
  const done = await underSyncLock(id, `deleting ${name}`, silent, LOCK_WAIT_MS, async (): Promise<Result<RemovedHere>> => {
    const manifest = await readManifest(id), off = (await readSettings())?.off.includes(id) ?? false;
    const carried = reach === "synced" && manifest.cursor > 0 && !off;
    if (carried) await change(removals => { removals[id] = { name, stamp: stampAfter(manifest, Date.now()) }; });
    const removed = await removeUnusedBubble(id);
    if (!removed.ok) { if (carried) await forget(id); return removed; }
    if (reach === "here") await stopSyncing(id);
    return ok({ backup: removed.data.backup, carried });
  });
  return done.ok ? done.data : done;
}

async function send(settings: Settings, id: string, { name, stamp }: Removal): Promise<ScopeResult> {
  const result = blank(id, name), own = `${stamp.slice(0, -SERVER_DEVICE.length)}${settings.device}`;
  const changes = [{ key: BUBBLE_DELETED, stamp: own, deleted: false, hash: "", body: null }];
  const sent = await call(settings, settings.server, "POST", `/v1/bubbles/${id}/sync`, { cursor: 0, changes, restores: null }, SyncResponse, SEND_MS);
  if (!sent.ok) return failed(result, `deleting ${name} on the server: ${sent.error.message}`);
  if (sent.data.rejected.length > 0) return failed(result, `the server refused to delete ${name} (is this device's clock more than 5 minutes ahead?)`);
  await forget(id);
  await removeManifest(id);
  if (sent.data.accepted.length > 0) return { ...result, outcome: "deleted" };
  return { ...result, warnings: [`${name} was deleted here, but it changed on another device after that, so it is back`] };
}

async function finishRemoval(settings: Settings, id: string, row: BubbleRow | null): Promise<ScopeResult> {
  const removal = (await recordedRemovals())[id], result = blank(id, removal?.name ?? id);
  if (removal === undefined) return result;
  if (await readBubble(id) !== null) {
    const removed = await removeUnusedBubble(id);
    if (!removed.ok) { await forget(id); return { ...result, warnings: [`${removal.name} was not deleted: ${removed.error}`] }; }
    result.warnings.push(`${removal.name}: a copy is in ${removed.data.backup}`);
  }
  if (row === null || row.deleted) { await forget(id); await removeManifest(id); return result; }
  const sent = await send(settings, id, removal);
  return { ...sent, warnings: [...result.warnings, ...sent.warnings] };
}

async function folderState(id: string): Promise<"there" | "missing" | "damaged" | "unreadable"> {
  if (await readBubble(id) !== null) return "there";
  const path = paths.bubble(id), names = await readdir(path).catch(() => null);
  if (names !== null) return names.some(name => name !== "data") ? "damaged" : "missing";
  return await lstat(path).then(() => true, () => false) ? "unreadable" : "missing";
}

type Look = { missing: Map<string, Removal>; synced: number; warnings: string[] };

async function lookAt(id: string, row: BubbleRow | null, used: boolean, look: Look): Promise<void> {
  const manifest = await readManifest(id);
  if (manifest.cursor === 0) return;
  look.synced++;
  const state = await folderState(id), name = row?.name ?? id;
  if (state === "there" || state === "unreadable") return;
  if (row === null || row.deleted) await removeManifest(id);
  else if (state === "damaged" || used) {
    await removeManifest(id);
    look.warnings.push(`the folder of ${name} was ${state}${used ? ", but chats here use it" : ""}, so it is pulled from the server again`);
  } else look.missing.set(id, { name, stamp: stampAfter(manifest, manifest.syncedAt) });
}

async function findMissing(settings: Settings, rows: readonly BubbleRow[], recorded: readonly string[]): Promise<Look> {
  const look: Look = { missing: new Map(), synced: 0, warnings: [] };
  const known = (await readdir(syncDir()).catch((): string[] => [])).flatMap(name => /^(bubble-[a-f0-9]{8})\.json$/.exec(name)?.[1] ?? []);
  const ids = known.filter(id => id !== MISC_ID && !recorded.includes(id) && !settings.off.includes(id));
  if (await readdir(paths.bubbles).catch(() => null) === null) return look;
  const used = new Set((await listConversations()).map(chat => chat.bubble));
  for (const id of ids) await lookAt(id, rows.find(row => row.id === id) ?? null, used.has(id), look);
  return look;
}

export async function syncBubbleDeletions(settings: Settings, rows: readonly BubbleRow[], options: { progress: Progress; waitMs: number; auto: boolean }): Promise<{ results: ScopeResult[]; warnings: string[] }> {
  const recorded = Object.entries(await recordedRemovals()), look = await findMissing(settings, rows, recorded.map(([id]) => id));
  const missing = (await deletionsToSend("bubble", [...look.missing.keys()], look.synced, options.auto)).flatMap(id => { const found = look.missing.get(id); return found === undefined ? [] : [{ id, found }]; });
  const names = [...recorded.map(([, removal]) => removal.name), ...missing.map(({ found }) => found.name)];
  if (names.length > 0 && rows.some(row => row.stamp === undefined)) {
    return { results: [], warnings: [...look.warnings, `the sync server is too old to delete bubbles (${names.join(", ")}): redeploy it, then run orca sync again; everything else synced`] };
  }
  const jobs = [
    ...recorded.map(([id, { name }]) => ({ id, name, run: () => finishRemoval(settings, id, rows.find(row => row.id === id) ?? null) })),
    ...missing.map(({ id, found }) => ({ id, name: found.name, run: async () => await folderState(id) === "missing" ? send(settings, id, found) : blank(id, found.name) })),
  ];
  const results: ScopeResult[] = [];
  for (const { id, name, run } of jobs) {
    const done = await underSyncLock(id, `deleting ${name}`, options.progress, options.waitMs, run), result = done.ok ? done.data : failed(blank(id, name), done.error);
    if (result.outcome !== "unchanged") options.progress({ kind: "scope.done", result });
    results.push(result);
  }
  return { results, warnings: look.warnings };
}

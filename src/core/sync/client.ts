import { z } from "zod";
import { fail, ok, type Result } from "../../config";
import { listConversations } from "../conversations";
import { tryStorageLock, withStorageLock } from "../lock";
import { listBubbles, readBubble, removeBubbleShared } from "../bubbles";
import { saveBackup, type Saved } from "./backup";
import { BATCH_BYTES, BubbleRow, ITEM_MAX_BYTES, MAX_CHANGES, Me, Registered, REQUEST_MAX_BYTES, SCOPE, SyncResponse, USER_SCOPE, wins, type Item } from "./items";
import { applyItems, localItems, syncsKey, type LocalItem } from "./local";
import { loadManifest, removeManifest, saveManifest, stampPending, type Known, type Manifest } from "./manifest";
import { syncPlugins, type PendingPlugin } from "./plugins";
import { call, readSettings, saveSettings, settingsFile, syncLock, type Problem, type Settings } from "./transport";
import { rm } from "node:fs/promises";

export { readSettings, saveSettings, serverProblem, syncLock, type Problem, type Settings } from "./transport";
export { readManifest } from "./manifest";
export { cloneStaged, markInstalled, syncPluginsOnly, type PendingPlugin } from "./plugins";
export type Counts = Record<string, number>;
export type ScopeResult = {
  scope: string; name: string; outcome: "unchanged" | "synced" | "removed" | "kept" | "failed";
  pushed: Counts; pulled: Counts; warnings: string[]; error: string | null;
};
export type SyncReport = { scopes: ScopeResult[]; plugins: PendingPlugin[]; uploaded: string[]; warnings: string[] };

export type SetUp = { settings: Settings; registered: boolean };
const Health = z.object({ ok: z.literal(true) });

export async function setup(url: string, name: string): Promise<Result<SetUp, Problem>> {
  const server = url.trim().replace(/\/+$/, "");
  const health = await call(null, server, "GET", "/v1/health", null, Health, 10_000);
  if (!health.ok) return fail({ kind: health.error.kind, message: `${server} is not an orca sync server or is unreachable: ${health.error.message}` });
  const old = await readSettings();
  if (old !== null && old.server === server) {
    const known = await call(old, server, "GET", "/v1/device", null, Me, 10_000);
    if (known.ok && known.data.device === old.device) return ok({ settings: old, registered: false });
  }
  const added = await call(null, server, "POST", "/v1/register", { name }, Registered, 15_000);
  if (!added.ok) return added;
  const settings: Settings = { server, device: added.data.device, name: added.data.name, token: added.data.token, off: old?.off ?? [], pluginsOff: old?.pluginsOff ?? [] };
  await saveSettings(settings);
  return ok({ settings, registered: true });
}

export async function logout(): Promise<boolean> {
  const had = await Bun.file(settingsFile()).exists();
  await rm(settingsFile(), { force: true });
  return had;
}

const KINDS: [string, (key: string) => boolean][] = [
  ["memory entry", key => key.startsWith("mem:") && key.includes("#e:")], ["node", key => key.startsWith("mem:")], ["page", key => key.startsWith("page:")],
  ["behavior line", key => key.startsWith("beh:")], ["plugin switch", key => key.startsWith("plug:")], ["name", key => key === "meta:name"],
  ["folder", key => key === "meta:remote"], ["system prompt", key => key.startsWith("file:")],
];
const kindOf = (key: string): string => KINDS.find(([, test]) => test(key))?.[0] ?? "item";
const count = (counts: Counts, key: string): void => { const kind = kindOf(key); counts[kind] = (counts[kind] ?? 0) + 1; };
const blank = (scope: string, name: string): ScopeResult => ({ scope, name, outcome: "unchanged", pushed: {}, pulled: {}, warnings: [], error: null });
const failed = (result: ScopeResult, error: string): ScopeResult => ({ ...result, outcome: "failed", error });

async function dropDeleted(scope: string, name: string): Promise<ScopeResult> {
  const result: ScopeResult = { ...blank(scope, name), outcome: "removed" };
  if (scope === USER_SCOPE || await readBubble(scope) === null) { await removeManifest(scope); return { ...result, outcome: "unchanged" }; }
  const chats = (await listConversations()).filter(c => c.bubble === scope).map(c => c.id);
  if (chats.length > 0) return { ...result, outcome: "kept", warnings: [`${name} was deleted everywhere, but chats here still use it (${chats.join(", ")}); kept on this device`] };
  const data = await removeBubbleShared(scope);
  await removeManifest(scope);
  return data === null ? result : { ...result, warnings: [`${name}: plugin data of this bubble is not on the server and was kept in ${data}`] };
}

async function removedHere(scope: string, name: string, manifest: Manifest): Promise<ScopeResult | null> {
  if (scope === USER_SCOPE || manifest.cursor === 0 || await readBubble(scope) !== null) return null;
  await removeManifest(scope);
  const current = await readSettings();
  if (current !== null && !current.off.includes(scope)) await saveSettings({ ...current, off: [...current.off, scope] });
  return { ...blank(scope, name), warnings: [`${name} was removed on this device only; it stays on the server (orca sync on ${scope} pulls it back, orca bubble remove ${scope} --everywhere deletes it)`] };
}

const problem = (message: string): Problem => ({ kind: "setup", message });

type Base = { local: Map<string, LocalItem>; items: Record<string, Known>; replaced: number; backup: string | null; part: number };

async function takeServerPage(scope: string, changes: readonly Item[], base: Base, result: ScopeResult): Promise<Result<null, Problem>> {
  const wanted = changes.filter(item => syncsKey(scope, item.key));
  const differs = wanted.filter(item => base.local.get(item.key)?.hash !== (item.deleted ? undefined : item.hash));
  const saved: Saved[] = [];
  for (const item of differs) { const mine = base.local.get(item.key); if (mine !== undefined) saved.push({ key: item.key, body: await mine.body() }); }
  const kept = await saveBackup(scope, saved, base.part++);
  if (!kept.ok) return fail(problem(kept.error));
  base.backup = kept.data ?? base.backup;
  base.replaced += saved.length;
  const applied = await applyItems(scope, differs);
  result.warnings.push(...applied.warnings);
  if (applied.failed.length > 0) return fail(problem(`could not apply the server's copy of ${applied.failed.length} item(s); nothing was marked as synced`));
  for (const item of differs.filter(i => !applied.skipped.includes(i.key))) count(result.pulled, item.key);
  for (const item of wanted.filter(i => !applied.skipped.includes(i.key))) base.items[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
  return ok(null);
}

async function baseline(settings: Settings, scope: string, timeoutMs: number, result: ScopeResult): Promise<Result<Manifest, Problem>> {
  const base: Base = { local: new Map((await localItems(scope)).map(item => [item.key, item])), items: {}, replaced: 0, backup: null, part: 0 };
  let cursor = 0, more = true;
  while (more) {
    const res = await call(settings, settings.server, "POST", `/v1/bubbles/${scope}/sync`, { cursor, changes: [] }, SyncResponse, timeoutMs);
    if (!res.ok) return res;
    const taken = await takeServerPage(scope, res.data.changes, base, result);
    if (!taken.ok) return taken;
    cursor = res.data.rev;
    more = res.data.more;
  }
  if (base.replaced > 0 && base.backup !== null) result.warnings.push(`first sync of ${scope}: ${base.replaced} local value(s) differed from the server's and were replaced by the server's copy; the previous values are saved in ${base.backup.replace(/-\d+\.json$/, "-*.json")}`);
  return ok({ cursor, items: base.items, pending: {}, syncedAt: 0, checkedAt: 0 });
}

type Run = {
  settings: Settings; scope: string; timeoutMs: number; result: ScopeResult; manifest: Manifest; local: Map<string, LocalItem>;
  queue: string[]; tried: Map<string, string>; seen: Set<string>; resync: boolean;
};

async function observe(run: Run): Promise<void> {
  const items = await localItems(run.scope);
  run.local = new Map(items.map(item => [item.key, item]));
  run.manifest = stampPending(run.manifest, run.scope, items, run.settings.device, Date.now());
  for (const [key, entry] of Object.entries(run.manifest.pending)) {
    if (run.tried.get(key) !== entry.stamp && !run.queue.includes(key)) run.queue.push(key);
  }
}

async function itemFor(run: Run, key: string, entry: Known): Promise<Item | null> {
  if (entry.deleted) return { key, stamp: entry.stamp, deleted: true, hash: "", body: null };
  const body = await run.local.get(key)?.body() ?? null;
  return body === null ? null : { key, stamp: entry.stamp, deleted: false, hash: entry.hash, body };
}

const sentBytes = (item: Item): number => Buffer.byteLength(JSON.stringify(item));
const tooLarge = (item: Item): boolean => Buffer.byteLength(item.body ?? "") > ITEM_MAX_BYTES || sentBytes(item) > REQUEST_MAX_BYTES - 4096;

async function takeBatch(run: Run): Promise<Item[]> {
  const batch: Item[] = [];
  let bytes = 0;
  while (run.queue.length > 0 && batch.length < MAX_CHANGES) {
    const key = run.queue.shift(), entry = key === undefined ? undefined : run.manifest.pending[key];
    if (key === undefined || entry === undefined) continue;
    const item = await itemFor(run, key, entry);
    if (item === null) { delete run.manifest.pending[key]; continue; }
    if (tooLarge(item)) { run.result.warnings.push(`${key} is too large to sync`); run.tried.set(key, entry.stamp); continue; }
    if (batch.length > 0 && bytes + sentBytes(item) > BATCH_BYTES) { run.queue.unshift(key); break; }
    run.tried.set(key, entry.stamp);
    bytes += sentBytes(item);
    batch.push(item);
  }
  return batch;
}

function recordPush(run: Run, batch: readonly Item[], reply: SyncResponse): void {
  const accepted = new Set(reply.accepted), rejected = new Set(reply.rejected);
  for (const item of batch) {
    if (rejected.has(item.key)) run.result.warnings.push(`${item.key} was refused by the server (clock more than 5 minutes ahead, or too large)`);
    if (!accepted.has(item.key)) continue;
    run.manifest.items[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
    delete run.manifest.pending[item.key];
    run.seen.add(item.key);
    count(run.result.pushed, item.key);
  }
}

async function receive(run: Run, incoming: readonly Item[]): Promise<Result<null, string>> {
  for (const item of incoming) run.seen.add(item.key);
  await observe(run);
  const winners = incoming.filter(item => syncsKey(run.scope, item.key) && wins(item, run.manifest.pending[item.key] ?? run.manifest.items[item.key] ?? null));
  const applied = await applyItems(run.scope, winners);
  run.result.warnings.push(...applied.warnings);
  for (const item of winners.filter(i => !applied.failed.includes(i.key) && !applied.skipped.includes(i.key))) {
    run.manifest.items[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
    delete run.manifest.pending[item.key];
    count(run.result.pulled, item.key);
  }
  return applied.failed.length === 0 ? ok(null) : fail(`could not apply ${applied.failed.length} item(s) from the server; they will be retried on the next sync`);
}

async function exchange(run: Run): Promise<Result<null, Problem>> {
  let more = true, cursor = run.manifest.cursor;
  while (run.queue.length > 0 || more) {
    const batch = await takeBatch(run);
    const res = await call(run.settings, run.settings.server, "POST", `/v1/bubbles/${run.scope}/sync`, { cursor, changes: batch }, SyncResponse, run.timeoutMs);
    if (!res.ok) return res;
    recordPush(run, batch, res.data);
    if (res.data.full && !run.resync) { run.resync = true; cursor = 0; more = true; continue; }
    const applied = await receive(run, res.data.changes);
    if (!applied.ok) { await saveManifest(run.scope, run.manifest); return fail(problem(applied.error)); }
    cursor = res.data.rev;
    more = res.data.more;
    run.manifest = { ...run.manifest, cursor };
    await saveManifest(run.scope, run.manifest);
  }
  return ok(null);
}

async function finishResync(run: Run): Promise<void> {
  const local = new Map((await localItems(run.scope)).map(item => [item.key, item.hash]));
  const missed: Item[] = Object.entries(run.manifest.items).filter(([key, k]) => !k.deleted && !run.seen.has(key) && local.get(key) === k.hash)
    .map(([key, k]) => ({ key, stamp: k.stamp, deleted: true, hash: "", body: null }));
  const applied = await applyItems(run.scope, missed);
  run.result.warnings.push(...applied.warnings);
  for (const item of missed.filter(i => !applied.failed.includes(i.key))) { delete run.manifest.items[item.key]; count(run.result.pulled, item.key); }
}

const scopeName = async (scope: string, server: BubbleRow | null): Promise<string> => scope === USER_SCOPE ? "user (system prompt)" : (await readBubble(scope))?.name ?? server?.name ?? scope;

async function firstContact(settings: Settings, scope: string, server: BubbleRow | null, timeoutMs: number, result: ScopeResult, loaded: Manifest): Promise<Result<Manifest, Problem>> {
  if (loaded.cursor > 0 || server === null || server.rev === 0) return ok(loaded);
  const first = await baseline(settings, scope, timeoutMs, result);
  return first.ok ? ok({ ...first.data, pending: loaded.pending }) : first;
}

const moved = (result: ScopeResult): boolean => Object.keys(result.pushed).length + Object.keys(result.pulled).length > 0;

async function settle(run: Run, server: BubbleRow | null, name: string): Promise<ScopeResult> {
  const { scope, result } = run;
  const remoteSame = server === null ? run.local.size === 0 && run.manifest.cursor === 0 : server.rev === run.manifest.cursor;
  if (run.queue.length === 0 && remoteSame) {
    await saveManifest(scope, { ...run.manifest, syncedAt: Date.now(), checkedAt: Date.now() });
    return { ...result, outcome: moved(result) ? "synced" : "unchanged" };
  }
  const done = await exchange(run);
  if (!done.ok) return done.error.kind === "gone" ? dropDeleted(scope, name) : failed(result, done.error.message);
  if (run.resync) await finishResync(run);
  await saveManifest(scope, { ...run.manifest, syncedAt: Date.now(), checkedAt: Date.now() });
  return { ...result, outcome: moved(result) ? "synced" : "unchanged" };
}

async function syncScope(settings: Settings, scope: string, server: BubbleRow | null, timeoutMs: number): Promise<ScopeResult> {
  const name = await scopeName(scope, server), result = blank(scope, name);
  if (server?.deleted === true) return dropDeleted(scope, name);
  const loaded = await loadManifest(scope);
  const removed = await removedHere(scope, name, loaded.manifest);
  if (removed !== null) return removed;
  if (loaded.corrupt) result.warnings.push(`${name}: the sync record was unreadable and was set aside; syncing as a first sync`);
  const first = await firstContact(settings, scope, server, timeoutMs, result, loaded.manifest);
  if (!first.ok) return first.error.kind === "gone" ? dropDeleted(scope, name) : failed(result, first.error.message);
  const run: Run = { settings, scope, timeoutMs, result, manifest: first.data, local: new Map(), queue: [], tried: new Map(), seen: new Set(), resync: false };
  await observe(run);
  return settle(run, server, name);
}

export async function listServerBubbles(settings: Settings, timeoutMs: number): Promise<Result<BubbleRow[], Problem>> {
  return call(settings, settings.server, "GET", "/v1/bubbles", null, z.array(BubbleRow), timeoutMs);
}

export async function pendingCount(settings: Settings, scope: string, save: boolean): Promise<number> {
  const loaded = await loadManifest(scope);
  const manifest = stampPending(loaded.manifest, scope, await localItems(scope), settings.device, Date.now());
  if (save && JSON.stringify(manifest.pending) !== JSON.stringify(loaded.manifest.pending)) await saveManifest(scope, manifest);
  return Object.keys(manifest.pending).length;
}

export async function observeScope(settings: Settings, scope: string, owner: string): Promise<number | null> {
  const release = await tryStorageLock(syncLock(scope), owner);
  if (release === null) return null;
  try { return await pendingCount(settings, scope, true); } finally { await release(); }
}

export async function scopesWithLocalChanges(settings: Settings): Promise<string[]> {
  const out: string[] = [];
  for (const scope of [USER_SCOPE, ...(await listBubbles()).map(b => b.id)].filter(s => !settings.off.includes(s))) {
    if (await pendingCount(settings, scope, false) > 0) out.push(scope);
  }
  return out;
}

export async function syncOne(settings: Settings, scope: string, rows: readonly BubbleRow[], timeoutMs: number): Promise<ScopeResult> {
  return syncScope(settings, scope, rows.find(row => row.id === scope) ?? null, timeoutMs);
}

export async function syncAll(settings: Settings, timeoutMs: number): Promise<Result<SyncReport, Problem>> {
  const rows = await listServerBubbles(settings, timeoutMs);
  if (!rows.ok) return rows;
  const scopes = [...new Set([USER_SCOPE, ...(await listBubbles()).map(b => b.id), ...rows.data.filter(r => !r.deleted).map(r => r.id)])]
    .filter(scope => SCOPE.test(scope) && !settings.off.includes(scope));
  const results: ScopeResult[] = [];
  for (const scope of scopes) results.push(await withStorageLock(syncLock(scope), () => syncOne(settings, scope, rows.data, timeoutMs)));
  for (const row of rows.data.filter(r => r.deleted && !settings.off.includes(r.id))) {
    if (await readBubble(row.id) !== null) results.push(await withStorageLock(syncLock(row.id), () => dropDeleted(row.id, row.name)));
  }
  const plugins = await withStorageLock(syncLock("plugins"), () => syncPlugins(settings, timeoutMs));
  if (!plugins.ok) return plugins;
  return ok({ scopes: results, ...plugins.data });
}

export async function deleteEverywhere(id: string): Promise<Result<null, Problem>> {
  const settings = await readSettings();
  if (settings === null) return fail({ kind: "setup", message: "sync is not set up on this device (orca sync setup <url>)" });
  const done = await call(settings, settings.server, "DELETE", `/v1/bubbles/${id}`, null, z.unknown(), 30_000);
  if (!done.ok && done.error.kind !== "gone") return done;
  await removeManifest(id);
  return ok(null);
}

export function describeCounts(counts: Counts): string {
  const plural = (kind: string, n: number): string => n === 1 ? kind : kind.endsWith("y") ? `${kind.slice(0, -1)}ies` : `${kind}s`;
  return Object.entries(counts).map(([kind, n]) => `${n} ${plural(kind, n)}`).join(", ");
}

import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../config";
import { readConversation } from "./conversations";
import { backgroundContext } from "./plugins/context";
import { hostRunning } from "./host/client";
import { cachedKeeps, enabledOf, hostRegistry, remoteRetention } from "./host/remote";
import { PluginHost, type RetentionEntry } from "./host/server";
import type { BackgroundContext, Retention } from "./plugins/types";
import { archiveItems, forgetItems, readShelfSync, shelfEntry, shelfKey } from "./shelf";

export type BoundRetention = { plugin: string; retention: Retention; ctx: BackgroundContext };
export type RetentionChange = { path: string; disposition: string };
export type DueItem = { plugin: string; tab: string; key: string; id: string; what: string };
export type ExpiredItem = { plugin: string; tab: string; key: string; id: string; archivedAt: string; path: string; what: string };
export type RetentionScan = { due: DueItem[]; expired: ExpiredItem[]; kept: RetentionChange[] };
export type RetentionNeeds = { archive: boolean; purge: boolean; known: boolean };
export type Keeps = Map<string, RetentionEntry[]>;
export type SharedKeeps = Map<string, Keeps>;

const DAY_MS = 86_400_000;
const olderThan = (at: string, days: number, now: number): boolean => {
  const time = Date.parse(at);
  return Number.isFinite(time) && now - time >= days * DAY_MS;
};

export async function retentionFor(conversation: string): Promise<BoundRetention[]> {
  const meta = await readConversation(conversation);
  if (meta === null) return [];
  const registry = await hostRegistry(conversation);
  if (!registry.ok) return [];
  const out: BoundRetention[] = [];
  for (const plugin of enabledOf(registry.data)) {
    const ctx = backgroundContext(conversation, plugin.name, meta.directory);
    for (const entry of plugin.manifest.contributes.retention) out.push({ plugin: plugin.name, retention: remoteRetention(conversation, plugin.name, entry), ctx });
  }
  return out;
}

async function dueOf(conversation: string, bound: BoundRetention, now: number): Promise<DueItem[]> {
  const { plugin, retention, ctx } = bound;
  const days = retention.archiveAfterDays;
  if (days === null) return [];
  const key = shelfKey(plugin, retention.tab);
  const entry = await shelfEntry(conversation, key);
  const due = (await retention.settled(ctx)).filter(item => entry.archived[item.id] === undefined && entry.restored[item.id] === undefined && olderThan(item.at, days, now));
  return due.map(item => ({ plugin, tab: retention.tab, key, id: item.id, what: `${plugin} ${retention.tab} ${item.id}, settled over ${days} day${days === 1 ? "" : "s"} ago` }));
}

async function expiredOf(conversation: string, bound: BoundRetention, now: number): Promise<ExpiredItem[]> {
  const { plugin, retention, ctx } = bound;
  const key = shelfKey(plugin, retention.tab);
  const entry = await shelfEntry(conversation, key);
  const expired = Object.entries(entry.archived).filter(([, at]) => olderThan(at, retention.purgeAfterDays, now));
  if (expired.length === 0) return [];
  const located = await Promise.all(expired.map(async ([id, archivedAt]) => ({ id, archivedAt, path: await retention.locate(id, ctx).catch(() => null) })));
  return located.map(({ id, archivedAt, path }) => ({ plugin, tab: retention.tab, key, id, archivedAt, path: path ?? `${key}/${id}`, what: `archived ${plugin} ${retention.tab} ${id}, archived over ${retention.purgeAfterDays} days ago` }));
}

const archiveKept = (bound: BoundRetention, error: unknown): RetentionChange => ({ path: shelfKey(bound.plugin, bound.retention.tab), disposition: `kept: ${bound.plugin} ${bound.retention.tab} could not be archived (${errorMessage(error)})` });
const purgeKept = (bound: BoundRetention, error: unknown): RetentionChange => ({ path: shelfKey(bound.plugin, bound.retention.tab), disposition: `kept: archived ${bound.plugin} ${bound.retention.tab} items could not be removed (${errorMessage(error)})` });

export async function archiveDue(conversation: string, now: number, apply: boolean): Promise<RetentionChange[]> {
  const changes: RetentionChange[] = [];
  for (const bound of await retentionFor(conversation)) {
    try {
      const due = await dueOf(conversation, bound, now);
      if (apply) await archiveItems(conversation, shelfKey(bound.plugin, bound.retention.tab), due.map(item => item.id), new Date(now).toISOString());
      for (const item of due) changes.push({ path: `${item.key}/${item.id}`, disposition: `${apply ? "archived" : "would archive"}: ${item.what}` });
    } catch (error) { changes.push(archiveKept(bound, error)); }
  }
  return changes;
}

export async function purgeExpired(conversation: string, now: number, apply: boolean): Promise<RetentionChange[]> {
  const changes: RetentionChange[] = [];
  for (const bound of await retentionFor(conversation)) {
    try {
      const expired = await expiredOf(conversation, bound, now);
      if (expired.length === 0) continue;
      if (apply) {
        await bound.retention.purge(expired.map(item => item.id), bound.ctx);
        await forgetItems(conversation, shelfKey(bound.plugin, bound.retention.tab), expired.map(item => item.id));
      }
      for (const item of expired) changes.push({ path: item.path, disposition: `${apply ? "removed" : "would remove"}: ${item.what}` });
    } catch (error) { changes.push(purgeKept(bound, error)); }
  }
  return changes;
}

const Settled = z.array(z.object({ id: z.string(), at: z.string() }));

function directRetention(host: PluginHost, plugin: string, entry: RetentionEntry): Retention {
  const ask = (op: string, extra: Record<string, unknown>): Promise<unknown> => host.retention(plugin, entry.tab, op, extra);
  return {
    tab: entry.tab, archiveAfterDays: entry.archiveAfterDays, purgeAfterDays: entry.purgeAfterDays,
    settled: async () => Settled.parse(await ask("settled", {})),
    locate: async id => z.string().nullable().parse(await ask("locate", { id })),
    purge: async ids => { await ask("purge", { ids }); },
  };
}

type Opened = { bound: BoundRetention[]; keeps: Keeps | null };

async function withRetention<T>(conversation: string, work: (opened: Opened) => Promise<T>): Promise<T> {
  if (await hostRunning(conversation)) {
    const registry = await hostRegistry(conversation);
    return work({ bound: await retentionFor(conversation), keeps: registry.ok ? keepsOf(registry.data.plugins) : null });
  }
  const meta = await readConversation(conversation);
  if (meta === null) return work({ bound: [], keeps: null });
  const host = new PluginHost(conversation, () => {});
  try {
    await host.load(false);
    const bound = (await host.retentions()).map(({ plugin, entry }) => ({ plugin, retention: directRetention(host, plugin, entry), ctx: backgroundContext(conversation, plugin, meta.directory) }));
    return await work({ bound, keeps: await host.keeps() });
  } finally { await host.dispose(); }
}

const keepsOf = (plugins: { name: string; manifest: { contributes: { retention: RetentionEntry[] } } }[]): Keeps => new Map(plugins.map(plugin => [plugin.name, plugin.manifest.contributes.retention]));

export function retentionNeeds(conversation: string, directory: string, names: string[], now: number, shared: SharedKeeps): RetentionNeeds {
  if (names.length === 0) return { archive: false, purge: false, known: true };
  const keeps = cachedKeeps(conversation) ?? shared.get(directory) ?? null;
  if (keeps === null) return { archive: true, purge: true, known: false };
  const entries = names.flatMap(plugin => (keeps.get(plugin) ?? []).map(entry => ({ plugin, ...entry })));
  if (entries.length === 0) return { archive: false, purge: false, known: true };
  const shelf = readShelfSync(conversation);
  return {
    archive: entries.some(entry => entry.archiveAfterDays !== null),
    purge: entries.some(entry => Object.values(shelf[shelfKey(entry.plugin, entry.tab)]?.archived ?? {}).some(at => olderThan(at, entry.purgeAfterDays, now))),
    known: true,
  };
}

async function scanOne(conversation: string, one: BoundRetention, now: number, needs: RetentionNeeds, scan: RetentionScan): Promise<void> {
  if (needs.archive) {
    try { scan.due.push(...await dueOf(conversation, one, now)); } catch (error) { scan.kept.push(archiveKept(one, error)); }
  }
  if (needs.purge) {
    try { scan.expired.push(...await expiredOf(conversation, one, now)); } catch (error) { scan.kept.push(purgeKept(one, error)); }
  }
}

export async function scanRetention(conversation: string, directory: string, now: number, needs: RetentionNeeds, shared: SharedKeeps): Promise<RetentionScan> {
  const scan: RetentionScan = { due: [], expired: [], kept: [] };
  if (!needs.archive && !needs.purge) return scan;
  await withRetention(conversation, async ({ bound, keeps }) => {
    if (keeps !== null) shared.set(directory, keeps);
    for (const one of bound) await scanOne(conversation, one, now, needs, scan);
  });
  return scan;
}

export async function purgePlanned(conversation: string, plugin: string, tab: string, ids: string[]): Promise<Result<null>> {
  return withRetention(conversation, async opened => {
    const bound = opened.bound.find(b => b.plugin === plugin && b.retention.tab === tab);
    if (bound === undefined) return fail(`${plugin} keeps no retention for ${tab} any more`);
    try {
      await bound.retention.purge(ids, bound.ctx);
      await forgetItems(conversation, shelfKey(plugin, tab), ids);
      return ok(null);
    } catch (error) { return fail(errorMessage(error)); }
  });
}

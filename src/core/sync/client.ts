import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, loadConfig, ok, parseJson, paths, type Result } from "../../config";
import { listConversations, writeAtomic } from "../conversations";
import { withStorageLock } from "../lock";
import { listBubbles, readBubble, removeBubble } from "../bubbles";
import { pluginHash } from "../plugins/loader";
import {
  BATCH_BYTES, BubbleRow, Paired, PLUGIN, PluginRow, SCOPE, SyncResponse, USER_SCOPE, observe, tick, wins, type Clock, type Item,
} from "./items";
import { applyItems, keepsWhenMissing, localItems, type LocalItem } from "./local";

export type Problem = { kind: "unreachable" | "gone" | "server" | "setup"; message: string };
export type Settings = z.infer<typeof Settings>;
export type Counts = Record<string, number>;
export type ScopeResult = {
  scope: string; name: string; outcome: "unchanged" | "synced" | "removed" | "kept" | "failed";
  pushed: Counts; pulled: Counts; warnings: string[]; error: string | null;
};
export type PendingPlugin = { name: string; hash: string; stamp: string; from: string; isNew: boolean; folder: string };
export type SyncReport = { scopes: ScopeResult[]; plugins: PendingPlugin[]; uploaded: string[]; warnings: string[] };

const Settings = z.object({ server: z.string(), device: z.string(), name: z.string(), token: z.string(), off: z.array(z.string()), pluginsOff: z.array(z.string()) });
const Known = z.object({ hash: z.string(), stamp: z.string(), deleted: z.boolean() });
type Known = z.infer<typeof Known>;
const Manifest = z.object({ cursor: z.number(), items: z.record(z.string(), Known), syncedAt: z.number(), checkedAt: z.number() });
type Manifest = z.infer<typeof Manifest>;
const PluginKnown = z.record(z.string(), z.object({ hash: z.string(), stamp: z.string() }));
const ClockFile = z.object({ ms: z.number(), counter: z.number() });
const ServerPlugin = PluginRow.extend({ from: z.string() });

export const settingsFile = (): string => join(paths.root, "sync.json");
const syncDir = (): string => join(paths.root, "sync");
const manifestFile = (scope: string): string => join(syncDir(), `${scope}.json`);
const pluginsFile = (): string => join(syncDir(), "plugins.json");
export const stagingDir = (): string => join(syncDir(), "plugins");
export const syncLock = (scope: string): string => join(paths.runtime, "sync-locks", scope);
const EMPTY: Manifest = { cursor: 0, items: {}, syncedAt: 0, checkedAt: 0 };

async function readParsed<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
  const text = await Bun.file(file).text().catch(() => null);
  if (text === null) return null;
  const raw = parseJson(text);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? parsed.data : null;
}
async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeAtomic(file, JSON.stringify(value));
}

export const readSettings = (): Promise<Settings | null> => readParsed(settingsFile(), Settings);
export async function saveSettings(settings: Settings): Promise<void> {
  await writeJson(settingsFile(), settings);
  await chmod(settingsFile(), 0o600);
}
export const readManifest = async (scope: string): Promise<Manifest> => await readParsed(manifestFile(scope), Manifest) ?? EMPTY;

async function stamps(device: string, count: number, seen: readonly string[]): Promise<string[]> {
  return withStorageLock(syncLock("clock"), async () => {
    let clock: Clock = await readParsed(join(syncDir(), "clock.json"), ClockFile) ?? { ms: 0, counter: 0 };
    for (const s of seen) clock = observe(clock, s);
    const out: string[] = [];
    for (let n = 0; n < count; n++) { const next = tick(clock, device, Date.now()); clock = next.clock; out.push(next.stamp); }
    await writeJson(join(syncDir(), "clock.json"), clock);
    return out;
  });
}

async function call<T>(settings: Settings | null, server: string, method: string, path: string, body: unknown, schema: z.ZodType<T>, timeoutMs: number): Promise<Result<T, Problem>> {
  const headers: Record<string, string> = settings === null ? {} : { authorization: `Bearer ${settings.token}` };
  const payload = body === null ? null : body instanceof Uint8Array ? body : JSON.stringify(body);
  if (typeof payload === "string") headers["content-type"] = "application/json";
  let res: Response;
  try { res = await fetch(`${server.replace(/\/$/, "")}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { return fail({ kind: "unreachable", message: errorMessage(error) }); }
  if (res.status === 410) return fail({ kind: "gone", message: `${path} was deleted on the server` });
  if (!res.ok) return fail({ kind: "server", message: `${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}` });
  const raw = parseJson(await res.text());
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? ok(parsed.data) : fail({ kind: "server", message: `${path}: unexpected reply` });
}

export async function login(server: string, code: string, name: string): Promise<Result<Settings, Problem>> {
  const paired = await call(null, server, "POST", "/v1/pair", { code: code.trim(), name }, Paired, 15_000);
  if (!paired.ok) return paired;
  const old = await readSettings();
  const settings: Settings = { server: server.replace(/\/$/, ""), device: paired.data.device, name: paired.data.name, token: paired.data.token, off: old?.off ?? [], pluginsOff: old?.pluginsOff ?? [] };
  await saveSettings(settings);
  return ok(settings);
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

type Change = { key: string; hash: string; deleted: boolean; stamp: string; body: LocalItem["body"] };

function localChanges(manifest: Manifest, local: readonly LocalItem[]): { changed: LocalItem[]; gone: string[] } {
  const present = new Set(local.map(item => item.key));
  const changed = local.filter(item => { const known = manifest.items[item.key]; return known === undefined || known.deleted || known.hash !== item.hash; });
  const gone = Object.entries(manifest.items).filter(([key, known]) => !known.deleted && !present.has(key) && !keepsWhenMissing(key)).map(([key]) => key);
  return { changed, gone };
}

async function dropDeleted(scope: string, name: string): Promise<ScopeResult> {
  const result: ScopeResult = { scope, name, outcome: "removed", pushed: {}, pulled: {}, warnings: [], error: null };
  if (scope === USER_SCOPE || await readBubble(scope) === null) { await rm(manifestFile(scope), { force: true }); return { ...result, outcome: "unchanged" }; }
  const chats = (await listConversations()).filter(c => c.bubble === scope).map(c => c.id);
  if (chats.length > 0) return { ...result, outcome: "kept", warnings: [`${name} was deleted everywhere, but chats here still use it (${chats.join(", ")}); kept on this device`] };
  await removeBubble(scope);
  await rm(manifestFile(scope), { force: true });
  return result;
}

async function baseline(settings: Settings, scope: string, timeoutMs: number, result: ScopeResult): Promise<Result<Manifest, Problem>> {
  const local = new Map((await localItems(scope)).map(item => [item.key, item.hash]));
  const items: Record<string, Known> = {};
  let cursor = 0, more = true;
  while (more) {
    const res = await call(settings, settings.server, "POST", `/v1/bubbles/${scope}/sync`, { cursor, changes: [] }, SyncResponse, timeoutMs);
    if (!res.ok) return res;
    const differs = res.data.changes.filter(item => local.get(item.key) !== (item.deleted ? undefined : item.hash));
    const applied = await applyItems(scope, differs);
    result.warnings.push(...applied.warnings);
    for (const item of differs) count(result.pulled, item.key);
    for (const item of res.data.changes) items[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
    if (res.data.changes.length > 0) await stamps(settings.device, 0, res.data.changes.map(item => item.stamp));
    cursor = res.data.rev;
    more = res.data.more;
  }
  return ok({ cursor, items, syncedAt: 0, checkedAt: 0 });
}

async function syncScope(settings: Settings, scope: string, server: BubbleRow | null, timeoutMs: number): Promise<ScopeResult> {
  const name = scope === USER_SCOPE ? "user (behavior, system prompt)" : (await readBubble(scope))?.name ?? server?.name ?? scope;
  const result: ScopeResult = { scope, name, outcome: "unchanged", pushed: {}, pulled: {}, warnings: [], error: null };
  if (server?.deleted === true) return dropDeleted(scope, name);
  let manifest = await readManifest(scope);
  if (scope !== USER_SCOPE && manifest.cursor > 0 && await readBubble(scope) === null) {
    await rm(manifestFile(scope), { force: true });
    const current = await readSettings();
    if (current !== null && !current.off.includes(scope)) await saveSettings({ ...current, off: [...current.off, scope] });
    return { ...result, warnings: [`${name} was removed on this device only; it stays on the server (orca sync on ${scope} pulls it back, orca bubble remove ${scope} --everywhere deletes it)`] };
  }
  if (manifest.cursor === 0 && server !== null && server.rev > 0) {
    const first = await baseline(settings, scope, timeoutMs, result);
    if (!first.ok && first.error.kind === "gone") return dropDeleted(scope, name);
    if (!first.ok) return { ...result, outcome: "failed", error: first.error.message };
    manifest = first.data;
  }
  const local = await localItems(scope);
  const { changed, gone } = localChanges(manifest, local);
  const remoteSame = server === null ? local.length === 0 && manifest.cursor === 0 : server.rev === manifest.cursor;
  if (changed.length === 0 && gone.length === 0 && remoteSame) {
    await writeJson(manifestFile(scope), { ...manifest, syncedAt: Date.now(), checkedAt: Date.now() });
    return { ...result, outcome: Object.keys(result.pulled).length > 0 ? "synced" : "unchanged" };
  }
  const fresh = await stamps(settings.device, changed.length + gone.length, []);
  const pending: Change[] = [
    ...changed.map((item, n) => ({ key: item.key, hash: item.hash, deleted: false, stamp: fresh[n] ?? "", body: item.body })),
    ...gone.map((key, n) => ({ key, hash: "", deleted: true, stamp: fresh[changed.length + n] ?? "", body: () => Promise.resolve(null) })),
  ];
  const known: Record<string, Known> = { ...manifest.items };
  let cursor = manifest.cursor, more = true, resync = false;
  const seen = new Set<string>();
  while (pending.length > 0 || more) {
    const batch: Item[] = [];
    let bytes = 0;
    while (pending.length > 0 && (batch.length === 0 || bytes < BATCH_BYTES)) {
      const next = pending.shift();
      if (next === undefined) break;
      const body = next.deleted ? null : await next.body();
      if (!next.deleted && body === null) { known[next.key] = { hash: next.hash, stamp: next.stamp, deleted: false }; continue; }
      bytes += body?.length ?? 0;
      batch.push({ key: next.key, stamp: next.stamp, deleted: next.deleted, hash: next.hash, body });
    }
    const res = await call(settings, settings.server, "POST", `/v1/bubbles/${scope}/sync`, { cursor, changes: batch }, SyncResponse, timeoutMs);
    if (!res.ok && res.error.kind === "gone") return dropDeleted(scope, name);
    if (!res.ok) return { ...result, outcome: "failed", error: res.error.message };
    const rejected = new Set(res.data.rejected);
    for (const item of batch) {
      if (rejected.has(item.key)) { result.warnings.push(`${item.key} was refused by the server (clock more than 5 minutes ahead, or too large)`); continue; }
      known[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
      seen.add(item.key);
      count(result.pushed, item.key);
    }
    for (const item of res.data.changes) seen.add(item.key);
    if (res.data.full && !resync) { resync = true; cursor = 0; more = true; continue; }
    const stampOf = (key: string): { stamp: string } | null => pending.find(p => p.key === key) ?? known[key] ?? null;
    const incoming = res.data.changes.filter(item => wins(item, stampOf(item.key)));
    const applied = await applyItems(scope, incoming);
    result.warnings.push(...applied.warnings);
    for (const item of incoming) {
      known[item.key] = { hash: item.hash, stamp: item.stamp, deleted: item.deleted };
      count(result.pulled, item.key);
      const queued = pending.findIndex(p => p.key === item.key);
      if (queued !== -1) pending.splice(queued, 1);
    }
    if (incoming.length > 0) await stamps(settings.device, 0, incoming.map(item => item.stamp));
    cursor = res.data.rev;
    more = res.data.more;
  }
  if (resync) {
    const local = new Map((await localItems(scope)).map(item => [item.key, item.hash]));
    const missed: Item[] = Object.entries(known).filter(([key, k]) => !k.deleted && !seen.has(key) && local.get(key) === k.hash)
      .map(([key, k]) => ({ key, stamp: k.stamp, deleted: true, hash: "", body: null }));
    const applied = await applyItems(scope, missed);
    result.warnings.push(...applied.warnings);
    for (const item of missed) { delete known[item.key]; count(result.pulled, item.key); }
  }
  await writeJson(manifestFile(scope), { cursor, items: known, syncedAt: Date.now(), checkedAt: Date.now() });
  const moved = Object.keys(result.pushed).length + Object.keys(result.pulled).length > 0;
  return { ...result, outcome: moved ? "synced" : "unchanged" };
}

export async function listServerBubbles(settings: Settings, timeoutMs: number): Promise<Result<BubbleRow[], Problem>> {
  return call(settings, settings.server, "GET", "/v1/bubbles", null, z.array(BubbleRow), timeoutMs);
}

export async function scopesWithLocalChanges(settings: Settings): Promise<string[]> {
  const out: string[] = [];
  for (const scope of [USER_SCOPE, ...(await listBubbles()).map(b => b.id)].filter(s => !settings.off.includes(s))) {
    const { changed, gone } = localChanges(await readManifest(scope), await localItems(scope));
    if (changed.length + gone.length > 0) out.push(scope);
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
  if (settings === null) return fail({ kind: "setup", message: "not logged in to a sync server (orca sync login <url>)" });
  const done = await call(settings, settings.server, "DELETE", `/v1/bubbles/${id}`, null, z.unknown(), 30_000);
  if (!done.ok && done.error.kind !== "gone") return done;
  await rm(manifestFile(id), { force: true });
  return ok(null);
}

async function tarball(dir: string): Promise<Result<Uint8Array>> {
  const names = (await readdir(dir)).filter(name => name !== "node_modules" && !name.startsWith(".")).sort();
  if (names.length === 0) return fail(`${dir} is empty`);
  const run = Bun.spawn(["tar", "-czf", "-", "-C", dir, ...names], { stdout: "pipe", stderr: "pipe" });
  const [bytes, err, code] = await Promise.all([new Response(run.stdout).arrayBuffer(), new Response(run.stderr).text(), run.exited]);
  return code === 0 ? ok(new Uint8Array(bytes)) : fail(`tar failed: ${err.trim()}`);
}

async function download(settings: Settings, row: z.infer<typeof ServerPlugin>, timeoutMs: number): Promise<Result<string>> {
  const folder = join(stagingDir(), `${row.name}@${row.hash}`);
  if (await Bun.file(join(folder, ".staged")).exists() && await pluginHash(folder) === row.hash) return ok(folder);
  let res: Response;
  try { res = await fetch(`${settings.server}/v1/plugins/${row.name}/${row.hash}`, { headers: { authorization: `Bearer ${settings.token}` }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { return fail(errorMessage(error)); }
  if (!res.ok) return fail(`download ${row.name}@${row.hash}: ${res.status}`);
  const temp = `${folder}.${crypto.randomUUID()}.tmp`, archive = `${temp}.tgz`;
  await mkdir(temp, { recursive: true });
  try {
    await Bun.write(archive, await res.arrayBuffer());
    const run = Bun.spawn(["tar", "-xzf", archive, "-C", temp], { stdout: "ignore", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
    if (code !== 0) return fail(`unpack ${row.name}: ${err.trim()}`);
    if (await pluginHash(temp) !== row.hash) return fail(`${row.name}@${row.hash}: the download does not match its hash; not staged`);
    await Bun.write(join(temp, ".staged"), `${row.name}@${row.hash} from ${row.from}\n`);
    await rm(folder, { recursive: true, force: true });
    await rename(temp, folder);
    return ok(folder);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
}

async function syncPlugins(settings: Settings, timeoutMs: number): Promise<Result<{ plugins: PendingPlugin[]; uploaded: string[]; warnings: string[] }, Problem>> {
  const rows = await call(settings, settings.server, "GET", "/v1/plugins", null, z.array(ServerPlugin), timeoutMs);
  if (!rows.ok) return rows;
  const config = await loadConfig(), knownPlugins = await readParsed(pluginsFile(), PluginKnown) ?? {};
  const installed = new Map<string, string>(), uploaded: string[] = [], warnings: string[] = [], plugins: PendingPlugin[] = [];
  for (const name of (await readdir(paths.plugins).catch((): string[] => [])).filter(n => PLUGIN.test(n) && !settings.pluginsOff.includes(n))) {
    const dir = join(paths.plugins, name);
    if (!(await stat(dir).then(s => s.isDirectory(), () => false))) continue;
    const hash = await pluginHash(dir);
    installed.set(name, hash);
    const known = knownPlugins[name], row = rows.data.find(r => r.name === name);
    if (!config.approved.includes(`${name}@${hash}`) || known?.hash === hash) continue;
    if (row?.hash === hash) { knownPlugins[name] = { hash, stamp: row.stamp }; continue; }
    const [stamp = ""] = await stamps(settings.device, 1, row === undefined ? [] : [row.stamp]);
    const tar = await tarball(dir);
    if (!tar.ok) { warnings.push(`${name}: ${tar.error}`); continue; }
    const put = await call(settings, settings.server, "PUT", `/v1/plugins/${name}/${hash}?stamp=${encodeURIComponent(stamp)}`, tar.data, z.unknown(), timeoutMs);
    if (!put.ok) return put;
    knownPlugins[name] = { hash, stamp };
    uploaded.push(name);
  }
  for (const row of rows.data.filter(r => !settings.pluginsOff.includes(r.name))) {
    const here = installed.get(row.name) ?? null, known = knownPlugins[row.name];
    if (row.hash === here) { if (known?.hash !== here) knownPlugins[row.name] = { hash: row.hash, stamp: row.stamp }; continue; }
    if (known !== undefined && known.hash === row.hash) continue;
    if (known !== undefined && row.stamp <= known.stamp) continue;
    const staged = await download(settings, row, timeoutMs);
    if (!staged.ok) { warnings.push(staged.error); continue; }
    plugins.push({ name: row.name, hash: row.hash, stamp: row.stamp, from: row.from, isNew: here === null, folder: staged.data });
  }
  await writeJson(pluginsFile(), knownPlugins);
  return ok({ plugins, uploaded, warnings });
}

export async function markInstalled(plugin: PendingPlugin): Promise<void> {
  await withStorageLock(syncLock("plugins"), async () => {
    const known = await readParsed(pluginsFile(), PluginKnown) ?? {};
    known[plugin.name] = { hash: plugin.hash, stamp: plugin.stamp };
    await writeJson(pluginsFile(), known);
    await rm(plugin.folder, { recursive: true, force: true });
  });
}

export function describeCounts(counts: Counts): string {
  const plural = (kind: string, n: number): string => n === 1 ? kind : kind.endsWith("y") ? `${kind.slice(0, -1)}ies` : `${kind}s`;
  return Object.entries(counts).map(([kind, n]) => `${n} ${plural(kind, n)}`).join(", ");
}

export async function syncPluginsOnly(settings: Settings, timeoutMs: number): Promise<string[]> {
  const done = await syncPlugins(settings, timeoutMs);
  if (!done.ok) throw new Error(done.error.message);
  return done.data.plugins.map(p => `${p.name}@${p.hash}`);
}

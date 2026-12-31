import { createHash } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fail, loadConfig, ok, paths, type Result } from "../../config";
import type { Repo } from "../host/manifest";
import { pluginHash } from "../plugins/loader";
import { type BundleFile, type PluginDeletion, PluginRow, PutPluginReply, bundleHash } from "./items";
import { cloneRepos } from "./repos";
import type { Progress } from "./events";
import { localCopyFate, readDeletions, removeDeleted, syncDeletions, type RemovedPlugin, type ServerDeletions } from "./plugin-deletions";
import { changeKnown, pluginNames, readKnown, saveKnown, synced, type KnownPlugin, type KnownPlugins } from "./plugin-state";
import { LIST_MS, STALL_MS, TRANSFER_MS, countedStream, inPool, manifestRepos, meter, stageBundle, type Meter } from "./stage";
import { call, readParsed, request, stallWatch, stamps, syncDir, writeJson, type Problem, type Settings } from "./transport";

export { manifestRepos, stagingDir } from "./stage";
export type PendingPlugin = { name: string; hash: string; stamp: string; from: string; isNew: boolean; folder: string; size: number; repos: Repo[]; files: string[] };
export type PluginOutcome = { plugins: PendingPlugin[]; uploaded: string[]; removed: RemovedPlugin[]; deleted: string[]; warnings: string[] };
type Outcome = PluginOutcome;
type Bundle = { files: BundleFile[]; local: Map<string, string>; editedMs: number };

export const EXCLUDED = new Set(["node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".git"]);
const HashCache = z.record(z.string(), z.object({ size: z.number(), mtimeMs: z.number(), sha256: z.string() }));

const cacheFile = (): string => join(syncDir(), "file-hashes.json");

function ignoreRules(text: string): (rel: string, name: string, isDir: boolean) => boolean {
  const rules = text.split("\n").map(line => line.trim()).filter(line => line !== "" && !line.startsWith("#") && !line.startsWith("!")).map(line => {
    const dirOnly = line.endsWith("/"), body = line.replace(/\/+$/, "");
    const anchored = body.startsWith("/") || body.includes("/");
    return { dirOnly, anchored, glob: new Bun.Glob(body.replace(/^\/+/, "")) };
  });
  return (rel, name, isDir) => rules.some(rule => (!rule.dirOnly || isDir) && rule.glob.match(rule.anchored ? rel : name));
}

async function fileHash(path: string, info: { size: number; mtimeMs: number }, cache: z.infer<typeof HashCache>): Promise<string> {
  const known = cache[path];
  if (known !== undefined && known.size === info.size && known.mtimeMs === info.mtimeMs) return known.sha256;
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  const sha256 = hash.digest("hex");
  cache[path] = { size: info.size, mtimeMs: info.mtimeMs, sha256 };
  return sha256;
}

type Skip = { repos: Set<string>; ignored: ReturnType<typeof ignoreRules> };
const skipped = (skip: Skip, entry: { name: string; isDirectory: () => boolean }, rel: string): boolean =>
  entry.name.startsWith(".") || EXCLUDED.has(entry.name) || skip.repos.has(rel) || skip.ignored(rel, entry.name, entry.isDirectory());

export async function bundleFiles(dir: string): Promise<Bundle> {
  const skip: Skip = { repos: new Set((await manifestRepos(dir)).map(repo => repo.path.replace(/\/+$/, ""))), ignored: ignoreRules(await Bun.file(join(dir, ".gitignore")).text().catch(() => "")) };
  const cache = await readParsed(cacheFile(), HashCache) ?? {};
  const files: BundleFile[] = [], local = new Map<string, string>();
  let editedMs = 0;
  const walk = async (folder: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(folder, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const rel = `${prefix}${entry.name}`, full = join(folder, entry.name);
      if (skipped(skip, entry, rel)) continue;
      if (entry.isDirectory()) { await walk(full, `${rel}/`); continue; }
      if (!entry.isFile()) continue;
      const info = await stat(full);
      const sha256 = await fileHash(full, info, cache);
      files.push({ path: rel, sha256, size: info.size, mode: info.mode & 0o777 });
      local.set(sha256, full);
      editedMs = Math.max(editedMs, info.mtimeMs);
    }
  };
  await walk(dir, "");
  await writeJson(cacheFile(), cache);
  return { files, local, editedMs };
}

async function putBlob(settings: Settings, sha: string, source: string, count: Meter): Promise<string | null> {
  const watch = stallWatch(STALL_MS);
  try {
    const put = await request(settings, settings.server, "PUT", `/v1/blobs/${sha}`, countedStream(Bun.file(source), watch, count), TRANSFER_MS, false, watch);
    if (!put.ok) return `${source}: ${put.error.message}`;
    count.file();
    return null;
  } finally { watch.stop(); }
}

type Upload = { settings: Settings; name: string; hash: string; stamp: string; revives: string | null; files: BundleFile[]; local: Map<string, string>; progress: Progress };

async function upload(up: Upload): Promise<Result<"stored" | "older", Problem>> {
  const { settings, name, hash, stamp, revives, files, local } = up, path = `/v1/plugins/${name}/${hash}`;
  for (let round = 0; round < 2; round++) {
    const reply = await call(settings, settings.server, "PUT", path, { stamp, revives, files }, PutPluginReply, LIST_MS);
    if (!reply.ok) return fail({ ...reply.error, message: `uploading the file list of ${name}@${hash}: ${reply.error.message}` });
    if (reply.data.result !== "missing") return ok(reply.data.result);
    const missing = new Set(reply.data.missing), bytes = files.filter(file => missing.has(file.sha256)).reduce((sum, file) => sum + file.size, 0);
    const count = meter(up.progress, name, hash, "up", { files: missing.size, bytes });
    const sent = await inPool(reply.data.missing, async sha => {
      const source = local.get(sha);
      return source === undefined ? `${name}: the server asked for an unknown file ${sha}` : putBlob(settings, sha, source, count);
    });
    count.done(sent);
    if (sent !== null) return fail({ kind: "server", message: `uploading ${name}@${hash}: ${sent}` });
  }
  return fail({ kind: "server", message: `${name}: the server still lacks files after the upload` });
}

type Round = {
  settings: Settings; rows: PluginRow[]; known: KnownPlugins; server: ServerDeletions; out: Outcome; approved: string[]; overtaken: Set<string>; absent: Set<string>; startedMs: number; progress: Progress;
};
type Local = { name: string; dir: string; hash: string; bundle: Bundle };

async function pushOne(round: Round, local: Local, revives: string | null): Promise<Problem | null> {
  const { name, hash, bundle } = local;
  const row = round.rows.find(r => r.name === name) ?? null;
  const [stamp = ""] = await stamps(round.settings.device, 1, [row?.stamp ?? null, revives].filter(seen => seen !== null));
  const sent = await upload({ settings: round.settings, name, hash, stamp, revives, files: bundle.files, local: bundle.local, progress: round.progress });
  if (!sent.ok && sent.error.kind === "unreachable") return sent.error;
  if (!sent.ok) { round.out.warnings.push(`${name}: ${sent.error.message}`); return null; }
  if (sent.data === "older") { round.overtaken.add(name); round.out.warnings.push(`${name} was changed or deleted on another device meanwhile; run orca sync again`); return null; }
  round.known[name] = synced(hash, stamp);
  round.out.uploaded.push(name);
  return null;
}

const isApproved = async (round: Round, local: Local): Promise<boolean> => round.approved.includes(`${local.name}@${await pluginHash(local.dir)}`);

async function pushDeletedElsewhere(round: Round, local: Local, deletion: PluginDeletion): Promise<Problem | null> {
  const copy = { name: local.name, hash: local.hash, editedMs: local.bundle.editedMs, approved: await isApproved(round, local) };
  switch (localCopyFate(copy, round.known[local.name], deletion)) {
    case "leave": return null;
    case "push": return pushOne(round, local, deletion.stamp);
    case "remove": await removeDeleted(round, local.name, deletion); return null;
  }
}

async function pushLocal(round: Round, local: Local): Promise<Problem | null> {
  const { name, hash } = local, row = round.rows.find(r => r.name === name);
  if (row?.hash === hash) { round.known[name] = synced(hash, row.stamp); return null; }
  const deletion = row === undefined && round.server.state === "read" ? round.server.list.find(d => d.name === name) : undefined;
  if (deletion !== undefined) return pushDeletedElsewhere(round, local, deletion);
  const entry = round.known[name];
  if (entry?.state === "synced" && entry.hash === hash) return null;
  return await isApproved(round, local) ? pushOne(round, local, null) : null;
}

function noteSeen(round: Round, name: string): void {
  const entry = round.known[name], row = round.rows.find(r => r.name === name);
  if (entry?.state === "synced") round.known[name] = { ...entry, seenAt: round.startedMs, seenStamp: row?.stamp ?? entry.seenStamp };
}

async function pushInstalled(round: Round): Promise<Result<Map<string, string>, Problem>> {
  const installed = new Map<string, string>();
  for (const name of (await pluginNames() ?? []).filter(n => !round.settings.pluginsOff.includes(n))) {
    const dir = join(paths.plugins, name);
    if (!(await stat(dir).then(s => s.isDirectory(), () => false))) continue;
    round.progress({ kind: "step", text: `reading plugin ${name}` });
    const bundle = await bundleFiles(dir);
    if (bundle.files.length === 0) continue;
    const hash = bundleHash(bundle.files);
    installed.set(name, hash);
    const stopped = await pushLocal(round, { name, dir, hash, bundle });
    noteSeen(round, name);
    if (stopped !== null) return fail(stopped);
  }
  return ok(installed);
}

const nothingNew = (entry: KnownPlugin, row: PluginRow): boolean =>
  row.stamp <= entry.stamp || (entry.state === "synced" && entry.hash === row.hash);

async function pullOne(round: Round, row: PluginRow, here: string | null): Promise<void> {
  const entry = round.known[row.name];
  if (row.hash === here || round.overtaken.has(row.name) || round.absent.has(row.name) || (entry !== undefined && nothingNew(entry, row))) return;
  const staged = await stageBundle(round.settings, row, round.progress);
  if (!staged.ok) { round.out.warnings.push(staged.error); return; }
  round.out.plugins.push({ name: row.name, hash: row.hash, stamp: row.stamp, from: row.from, isNew: here === null, folder: staged.data.folder, size: row.size, repos: staged.data.repos, files: staged.data.files });
}

async function syncRound(round: Round, auto: boolean): Promise<Problem | null> {
  const installed = await pushInstalled(round);
  if (!installed.ok) return installed.error;
  const stopped = await syncDeletions(round, auto);
  if (stopped !== null) return stopped;
  for (const row of round.rows.filter(r => !round.settings.pluginsOff.includes(r.name))) await pullOne(round, row, installed.data.get(row.name) ?? null);
  return null;
}

async function openRound(settings: Settings, timeoutMs: number, progress: Progress): Promise<Result<Round, Problem>> {
  const startedMs = Date.now();
  progress({ kind: "step", text: `listing plugins on ${settings.server}` });
  const listed = await call(settings, settings.server, "GET", "/v1/plugins", null, z.array(PluginRow), timeoutMs);
  if (!listed.ok) return fail({ ...listed.error, message: `listing plugins on ${settings.server}: ${listed.error.message}` });
  const read = await readDeletions(settings, timeoutMs), deletions = read.state === "read" ? read.list : [];
  const rows = listed.data.filter(row => !deletions.some(d => d.name === row.name && d.stamp > row.stamp));
  const server: ServerDeletions = read.state === "read" ? { state: "read", list: deletions.filter(d => !rows.some(row => row.name === d.name)) } : read;
  const out: Outcome = { plugins: [], uploaded: [], removed: [], deleted: [], warnings: [] };
  return ok({ settings, rows, server, known: await readKnown(), out, approved: (await loadConfig()).approved, overtaken: new Set(), absent: new Set(), startedMs, progress });
}

export async function syncPlugins(settings: Settings, timeoutMs: number, progress: Progress, auto: boolean): Promise<Result<PluginOutcome, Problem>> {
  const round = await openRound(settings, timeoutMs, progress);
  if (!round.ok) return round;
  try {
    const stopped = await syncRound(round.data, auto);
    return stopped === null ? ok(round.data.out) : fail(stopped);
  } finally { await saveKnown(round.data.known); }
}

export async function cloneStaged(plugin: PendingPlugin, progress: Progress): Promise<Result<Repo[]>> {
  return cloneRepos(plugin.folder, plugin.repos, plugin.files, plugin.name, progress);
}

export async function markInstalled(plugin: PendingPlugin): Promise<void> {
  await changeKnown(async known => {
    known[plugin.name] = synced(plugin.hash, plugin.stamp);
    await rm(plugin.folder, { recursive: true, force: true });
  });
}

export async function syncPluginsOnly(settings: Settings, timeoutMs: number, progress: Progress): Promise<Result<string[], Problem>> {
  const done = await syncPlugins(settings, timeoutMs, progress, true);
  if (!done.ok) return done;
  const { plugins, removed, deleted, warnings } = done.data;
  return ok([
    ...(plugins.length === 0 ? [] : [`plugins staged, waiting for orca sync to approve: ${plugins.map(p => `${p.name}@${p.hash}`).join(", ")}`]),
    ...deleted.map(name => `plugin ${name}: deleted on the server`),
    ...removed.map(({ name, backup }) => `plugin ${name}: deleted on another device and removed here; a copy is in ${backup}`),
    ...warnings,
  ]);
}

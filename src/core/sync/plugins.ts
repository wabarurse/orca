import { createHash } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fail, loadConfig, ok, paths, type Result } from "../../config";
import { withStorageLock } from "../lock";
import type { Repo } from "../host/manifest";
import { pluginHash } from "../plugins/loader";
import { type BundleFile, PLUGIN, PluginRow, PutPluginReply, bundleHash } from "./items";
import { cloneRepos } from "./repos";
import type { Progress } from "./events";
import { LIST_MS, STALL_MS, TRANSFER_MS, countedStream, inPool, manifestRepos, meter, stageBundle, type Meter } from "./stage";
import { call, readParsed, request, stallWatch, stamps, syncDir, syncLock, writeJson, type Problem, type Settings } from "./transport";

export { manifestRepos, stagingDir } from "./stage";
export type PendingPlugin = { name: string; hash: string; stamp: string; from: string; isNew: boolean; folder: string; size: number; repos: Repo[]; files: string[] };
type Outcome = { plugins: PendingPlugin[]; uploaded: string[]; warnings: string[] };
const PluginKnown = z.record(z.string(), z.object({ hash: z.string(), stamp: z.string() }));
type Known = z.infer<typeof PluginKnown>;

export const EXCLUDED = new Set(["node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".git"]);
const HashCache = z.record(z.string(), z.object({ size: z.number(), mtimeMs: z.number(), sha256: z.string() }));

const pluginsFile = (): string => join(syncDir(), "plugins.json");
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

export async function bundleFiles(dir: string): Promise<{ files: BundleFile[]; local: Map<string, string> }> {
  const skip: Skip = { repos: new Set((await manifestRepos(dir)).map(repo => repo.path.replace(/\/+$/, ""))), ignored: ignoreRules(await Bun.file(join(dir, ".gitignore")).text().catch(() => "")) };
  const cache = await readParsed(cacheFile(), HashCache) ?? {};
  const files: BundleFile[] = [], local = new Map<string, string>();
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
    }
  };
  await walk(dir, "");
  await writeJson(cacheFile(), cache);
  return { files, local };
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

type Upload = { settings: Settings; name: string; hash: string; stamp: string; files: BundleFile[]; local: Map<string, string>; progress: Progress };

async function upload(up: Upload): Promise<Result<"stored" | "older", Problem>> {
  const { settings, name, hash, stamp, files, local } = up, path = `/v1/plugins/${name}/${hash}`;
  for (let round = 0; round < 2; round++) {
    const reply = await call(settings, settings.server, "PUT", path, { stamp, files }, PutPluginReply, LIST_MS);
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

type Round = { settings: Settings; rows: PluginRow[]; known: Known; out: Outcome; approved: string[]; progress: Progress };

async function pushOne(round: Round, name: string, hash: string, bundle: { files: BundleFile[]; local: Map<string, string> }): Promise<Problem | null> {
  const row = round.rows.find(r => r.name === name) ?? null;
  const [stamp = ""] = await stamps(round.settings.device, 1, row === null ? [] : [row.stamp]);
  const sent = await upload({ settings: round.settings, name, hash, stamp, files: bundle.files, local: bundle.local, progress: round.progress });
  if (!sent.ok && sent.error.kind === "unreachable") return sent.error;
  if (!sent.ok) { round.out.warnings.push(`${name}: ${sent.error.message}`); return null; }
  round.known[name] = { hash, stamp };
  if (sent.data === "stored") round.out.uploaded.push(name);
  return null;
}

async function pushInstalled(round: Round): Promise<Result<Map<string, string>, Problem>> {
  const installed = new Map<string, string>();
  for (const name of (await readdir(paths.plugins).catch((): string[] => [])).filter(n => PLUGIN.test(n) && !round.settings.pluginsOff.includes(n))) {
    const dir = join(paths.plugins, name);
    if (!(await stat(dir).then(s => s.isDirectory(), () => false))) continue;
    round.progress({ kind: "step", text: `reading plugin ${name}` });
    const bundle = await bundleFiles(dir);
    if (bundle.files.length === 0) continue;
    const hash = bundleHash(bundle.files), row = round.rows.find(r => r.name === name) ?? null;
    installed.set(name, hash);
    if (round.known[name]?.hash === hash) continue;
    if (row?.hash === hash) { round.known[name] = { hash, stamp: row.stamp }; continue; }
    if (!round.approved.includes(`${name}@${await pluginHash(dir)}`)) continue;
    const stopped = await pushOne(round, name, hash, bundle);
    if (stopped !== null) return fail(stopped);
  }
  return ok(installed);
}

async function pullOne(round: Round, row: PluginRow, here: string | null): Promise<void> {
  const known = round.known[row.name];
  if (row.hash === here) { if (known?.hash !== here) round.known[row.name] = { hash: row.hash, stamp: row.stamp }; return; }
  if (known !== undefined && (known.hash === row.hash || row.stamp <= known.stamp)) return;
  const staged = await stageBundle(round.settings, row, round.progress);
  if (!staged.ok) { round.out.warnings.push(staged.error); return; }
  round.out.plugins.push({ name: row.name, hash: row.hash, stamp: row.stamp, from: row.from, isNew: here === null, folder: staged.data.folder, size: row.size, repos: staged.data.repos, files: staged.data.files });
}

export async function syncPlugins(settings: Settings, timeoutMs: number, progress: Progress): Promise<Result<Outcome, Problem>> {
  progress({ kind: "step", text: `listing plugins on ${settings.server}` });
  const rows = await call(settings, settings.server, "GET", "/v1/plugins", null, z.array(PluginRow), timeoutMs);
  if (!rows.ok) return fail({ ...rows.error, message: `listing plugins on ${settings.server}: ${rows.error.message}` });
  const config = await loadConfig();
  const round: Round = { settings, rows: rows.data, known: await readParsed(pluginsFile(), PluginKnown) ?? {}, out: { plugins: [], uploaded: [], warnings: [] }, approved: config.approved, progress };
  const installed = await pushInstalled(round);
  if (!installed.ok) return installed;
  for (const row of rows.data.filter(r => !settings.pluginsOff.includes(r.name))) await pullOne(round, row, installed.data.get(row.name) ?? null);
  await writeJson(pluginsFile(), round.known);
  return ok(round.out);
}

export async function cloneStaged(plugin: PendingPlugin, progress: Progress): Promise<Result<Repo[]>> {
  return cloneRepos(plugin.folder, plugin.repos, plugin.files, plugin.name, progress);
}

export async function markInstalled(plugin: PendingPlugin): Promise<void> {
  await withStorageLock(syncLock("plugins"), async () => {
    const known = await readParsed(pluginsFile(), PluginKnown) ?? {};
    known[plugin.name] = { hash: plugin.hash, stamp: plugin.stamp };
    await writeJson(pluginsFile(), known);
    await rm(plugin.folder, { recursive: true, force: true });
  });
}

export async function syncPluginsOnly(settings: Settings, timeoutMs: number, progress: Progress): Promise<Result<string[], Problem>> {
  const done = await syncPlugins(settings, timeoutMs, progress);
  return done.ok ? ok(done.data.plugins.map(p => `${p.name}@${p.hash}`)) : done;
}

import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { fail, loadConfig, ok, parseJson, paths, type Result } from "../../config";
import { withStorageLock } from "../lock";
import { MANIFEST_FILE, RepoRecord, type Repo } from "../host/manifest";
import { pluginHash } from "../plugins/loader";
import { type BundleFile, PLUGIN, PluginFiles, PluginRow, PutPluginReply, bundleHash } from "./items";
import { call, readParsed, request, stamps, syncDir, syncLock, writeJson, type Problem, type Settings } from "./transport";

export type PendingPlugin = { name: string; hash: string; stamp: string; from: string; isNew: boolean; folder: string; size: number; repos: Repo[] };
type Outcome = { plugins: PendingPlugin[]; uploaded: string[]; warnings: string[] };

export const EXCLUDED = new Set(["node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".git"]);
const TRANSFER_MS = 6 * 3_600_000, LIST_MS = 120_000, PARALLEL = 4;
const PluginKnown = z.record(z.string(), z.object({ hash: z.string(), stamp: z.string() }));
const HashCache = z.record(z.string(), z.object({ size: z.number(), mtimeMs: z.number(), sha256: z.string() }));
const ManifestRepos = z.object({ repos: z.array(RepoRecord).catch([]).default([]) });

const pluginsFile = (): string => join(syncDir(), "plugins.json");
const cacheFile = (): string => join(syncDir(), "file-hashes.json");
export const stagingDir = (): string => join(syncDir(), "plugins");
const inside = (root: string, rel: string): string | null => { const full = resolve(root, rel); return full.startsWith(`${resolve(root)}${sep}`) ? full : null; };

export async function manifestRepos(dir: string): Promise<Repo[]> {
  const raw = parseJson(await Bun.file(join(dir, MANIFEST_FILE)).text().catch(() => "{}"));
  const parsed = raw.ok ? ManifestRepos.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? parsed.data.repos : [];
}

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

export async function bundleFiles(dir: string): Promise<{ files: BundleFile[]; local: Map<string, string> }> {
  const repos = new Set((await manifestRepos(dir)).map(repo => repo.path.replace(/\/+$/, "")));
  const ignored = ignoreRules(await Bun.file(join(dir, ".gitignore")).text().catch(() => ""));
  const cache = await readParsed(cacheFile(), HashCache) ?? {};
  const files: BundleFile[] = [], local = new Map<string, string>();
  const walk = async (folder: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(folder, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const rel = `${prefix}${entry.name}`, full = join(folder, entry.name);
      if (entry.name.startsWith(".") || EXCLUDED.has(entry.name) || repos.has(rel) || ignored(rel, entry.name, entry.isDirectory())) continue;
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

async function inPool<T>(items: readonly T[], work: (item: T) => Promise<string | null>): Promise<string | null> {
  let next = 0, problem: string | null = null;
  const lane = async (): Promise<void> => {
    while (problem === null && next < items.length) {
      const item = items[next++];
      if (item === undefined) continue;
      const failed = await work(item);
      if (failed !== null) problem = failed;
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
  return problem;
}

async function upload(settings: Settings, name: string, hash: string, stamp: string, files: BundleFile[], local: Map<string, string>): Promise<Result<"stored" | "older", Problem>> {
  const path = `/v1/plugins/${name}/${hash}`;
  for (let round = 0; round < 2; round++) {
    const reply = await call(settings, settings.server, "PUT", path, { stamp, files }, PutPluginReply, LIST_MS);
    if (!reply.ok) return reply;
    if (reply.data.result !== "missing") return ok(reply.data.result);
    const sent = await inPool(reply.data.missing, async sha => {
      const source = local.get(sha);
      if (source === undefined) return `${name}: the server asked for an unknown file ${sha}`;
      const put = await request(settings, settings.server, "PUT", `/v1/blobs/${sha}`, Bun.file(source), TRANSFER_MS, false);
      return put.ok ? null : put.error.message;
    });
    if (sent !== null) return fail({ kind: "server", message: sent });
  }
  return fail({ kind: "server", message: `${name}: the server still lacks files after the upload` });
}

async function fetchBlob(settings: Settings, file: BundleFile, target: string): Promise<string | null> {
  const res = await request(settings, settings.server, "GET", `/v1/blobs/${file.sha256}`, null, TRANSFER_MS, false);
  if (!res.ok) return res.error.message;
  const body = res.data.body;
  if (body === null) return `${file.path}: empty reply`;
  await mkdir(dirname(target), { recursive: true });
  const sink = Bun.file(target).writer(), hash = createHash("sha256");
  let size = 0;
  try {
    const reader = body.getReader();
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const chunk: unknown = read.value;
      if (!(chunk instanceof Uint8Array)) return `${file.path}: unexpected reply`;
      size += chunk.byteLength;
      if (size > file.size) return `${file.path}: larger than announced`;
      hash.update(chunk);
      await sink.write(chunk);
    }
  } finally { await sink.end(); }
  if (hash.digest("hex") !== file.sha256) return `${file.path}: content does not match its sha256`;
  await chmod(target, file.mode);
  return null;
}

async function download(settings: Settings, row: PluginRow): Promise<Result<string>> {
  const folder = join(stagingDir(), `${row.name}@${row.hash}`);
  if (await Bun.file(join(folder, ".staged")).exists()) return ok(folder);
  const listed = await call(settings, settings.server, "GET", `/v1/plugins/${row.name}/${row.hash}`, null, PluginFiles, LIST_MS);
  if (!listed.ok) return fail(listed.error.message);
  if (bundleHash(listed.data.files) !== row.hash) return fail(`${row.name}@${row.hash}: the file list does not match its hash; not staged`);
  const temp = `${folder}.${crypto.randomUUID()}.tmp`;
  try {
    const first = new Map<string, string>(), copies: { from: string; to: string; mode: number }[] = [], fetches: { file: BundleFile; target: string }[] = [];
    for (const file of listed.data.files) {
      const target = inside(temp, file.path);
      if (target === null) return fail(`${row.name}: unsafe path ${file.path}`);
      const seen = first.get(file.sha256);
      if (seen === undefined) { first.set(file.sha256, target); fetches.push({ file, target }); }
      else copies.push({ from: seen, to: target, mode: file.mode });
    }
    const problem = await inPool(fetches, item => fetchBlob(settings, item.file, item.target));
    if (problem !== null) return fail(`${row.name}: ${problem}`);
    for (const copy of copies) { await mkdir(dirname(copy.to), { recursive: true }); await copyFile(copy.from, copy.to); await chmod(copy.to, copy.mode); }
    await Bun.write(join(temp, ".staged"), `${row.name}@${row.hash} from ${row.from}\n`);
    await rm(folder, { recursive: true, force: true });
    await rename(temp, folder);
    return ok(folder);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

async function git(args: string[]): Promise<{ code: number; out: string }> {
  const run = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: `${out}${err}`.trim() };
}

export async function cloneRepos(folder: string): Promise<Result<Repo[]>> {
  const repos = await manifestRepos(folder);
  for (const repo of repos) {
    const target = inside(folder, repo.path);
    if (target === null) return fail(`unsafe repo path ${repo.path}`);
    if ((await git(["-C", target, "rev-parse", "HEAD"])).out === repo.commit) continue;
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    const steps = [["-C", target, "init", "-q"], ["-C", target, "fetch", "-q", "--depth", "1", repo.url, repo.commit]];
    for (const step of steps) { const done = await git(step); if (done.code !== 0) return fail(`${repo.url}: ${done.out}`); }
    const checkout = await git(["-C", target, "checkout", "-q", "--detach", "FETCH_HEAD"]);
    if (checkout.code !== 0) return fail(`${repo.url}@${repo.commit}: ${checkout.out}`);
    if ((await git(["-C", target, "rev-parse", "HEAD"])).out !== repo.commit) return fail(`${repo.url}: checked out a different commit than ${repo.commit}`);
  }
  return ok(repos);
}

export async function syncPlugins(settings: Settings, timeoutMs: number): Promise<Result<Outcome, Problem>> {
  const rows = await call(settings, settings.server, "GET", "/v1/plugins", null, z.array(PluginRow), timeoutMs);
  if (!rows.ok) return rows;
  const config = await loadConfig(), knownPlugins = await readParsed(pluginsFile(), PluginKnown) ?? {};
  const installed = new Map<string, string>(), out: Outcome = { plugins: [], uploaded: [], warnings: [] };
  for (const name of (await readdir(paths.plugins).catch((): string[] => [])).filter(n => PLUGIN.test(n) && !settings.pluginsOff.includes(n))) {
    const dir = join(paths.plugins, name);
    if (!(await stat(dir).then(s => s.isDirectory(), () => false))) continue;
    const bundle = await bundleFiles(dir);
    if (bundle.files.length === 0) continue;
    const hash = bundleHash(bundle.files);
    installed.set(name, hash);
    const known = knownPlugins[name], row = rows.data.find(r => r.name === name);
    if (known?.hash === hash) continue;
    if (row?.hash === hash) { knownPlugins[name] = { hash, stamp: row.stamp }; continue; }
    if (!config.approved.includes(`${name}@${await pluginHash(dir)}`)) continue;
    const [stamp = ""] = await stamps(settings.device, 1, row === undefined ? [] : [row.stamp]);
    const sent = await upload(settings, name, hash, stamp, bundle.files, bundle.local);
    if (!sent.ok && sent.error.kind === "unreachable") return sent;
    if (!sent.ok) { out.warnings.push(`${name}: ${sent.error.message}`); continue; }
    knownPlugins[name] = { hash, stamp };
    if (sent.data === "stored") out.uploaded.push(name);
  }
  for (const row of rows.data.filter(r => !settings.pluginsOff.includes(r.name))) {
    const here = installed.get(row.name) ?? null, known = knownPlugins[row.name];
    if (row.hash === here) { if (known?.hash !== here) knownPlugins[row.name] = { hash: row.hash, stamp: row.stamp }; continue; }
    if (known !== undefined && (known.hash === row.hash || row.stamp <= known.stamp)) continue;
    const staged = await download(settings, row);
    if (!staged.ok) { out.warnings.push(staged.error); continue; }
    out.plugins.push({ name: row.name, hash: row.hash, stamp: row.stamp, from: row.from, isNew: here === null, folder: staged.data, size: row.size, repos: await manifestRepos(staged.data) });
  }
  await writeJson(pluginsFile(), knownPlugins);
  return ok(out);
}

export async function markInstalled(plugin: PendingPlugin): Promise<void> {
  await withStorageLock(syncLock("plugins"), async () => {
    const known = await readParsed(pluginsFile(), PluginKnown) ?? {};
    known[plugin.name] = { hash: plugin.hash, stamp: plugin.stamp };
    await writeJson(pluginsFile(), known);
    await rm(plugin.folder, { recursive: true, force: true });
  });
}

export async function syncPluginsOnly(settings: Settings, timeoutMs: number): Promise<string[]> {
  const done = await syncPlugins(settings, timeoutMs);
  if (!done.ok) throw new Error(done.error.message);
  return done.data.plugins.map(p => `${p.name}@${p.hash}`);
}

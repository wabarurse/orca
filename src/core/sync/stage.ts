import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, type Result } from "../../config";
import { MANIFEST_FILE, RepoRecord, type Repo } from "../host/manifest";
import { type BundleFile, PluginFiles, bundleHash, bundleProblem, type PluginRow } from "./items";
import { reposProblem } from "./repos";
import type { Direction, Progress } from "./events";
import { call, failureText, request, stallWatch, syncDir, type Settings, type Watch } from "./transport";

export const STAGE_MAX_BYTES = 2 * 1024 ** 3;
export const TRANSFER_MS = 6 * 3_600_000, LIST_MS = 120_000, STALL_MS = 60_000, PARALLEL = 4;
const StagedFile = z.object({ label: z.string(), files: z.array(z.string()) });
const ManifestRepos = z.object({ repos: z.array(RepoRecord).catch([]).default([]) });

export type Staged = { folder: string; files: string[]; repos: Repo[] };

export const stagingDir = (): string => join(syncDir(), "plugins");
const inside = (root: string, rel: string): string | null => { const full = resolve(root, rel); return full.startsWith(`${resolve(root)}${sep}`) ? full : null; };

export async function manifestRepos(dir: string): Promise<Repo[]> {
  const raw = parseJson(await Bun.file(join(dir, MANIFEST_FILE)).text().catch(() => "{}"));
  const parsed = raw.ok ? ManifestRepos.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? parsed.data.repos : [];
}

export async function inPool<T>(items: readonly T[], work: (item: T) => Promise<string | null>): Promise<string | null> {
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

export type Meter = { add: (bytes: number) => void; file: () => void; done: (error: string | null) => void };

export function meter(progress: Progress, name: string, hash: string, direction: Direction, total: { files: number; bytes: number }): Meter {
  let files = 0, bytes = 0;
  progress({ kind: "plugin.start", name, hash, direction, files: total.files, bytes: total.bytes });
  return {
    add: n => { bytes += n; progress({ kind: "plugin.bytes", name, direction, files, bytes }); },
    file: () => { files++; progress({ kind: "plugin.bytes", name, direction, files, bytes }); },
    done: error => { progress({ kind: "plugin.done", name, direction, files, bytes, error }); },
  };
}

export function countedStream(file: Blob, watch: Watch, count: Meter): ReadableStream<Uint8Array> {
  const reader = file.stream().getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const read = await reader.read();
      if (read.done) { controller.close(); return; }
      const chunk: unknown = read.value;
      if (!(chunk instanceof Uint8Array)) { controller.error(new Error("unexpected chunk")); return; }
      watch.poke();
      count.add(chunk.byteLength);
      controller.enqueue(chunk);
    },
    async cancel(reason) { await reader.cancel(reason); },
  });
}

async function writeBody(body: ReadableStream<Uint8Array>, file: BundleFile, target: string, watch: Watch, count: Meter): Promise<string | null> {
  const sink = Bun.file(target).writer(), hash = createHash("sha256"), reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const chunk: unknown = read.value;
      if (!(chunk instanceof Uint8Array)) return `${file.path}: unexpected reply`;
      size += chunk.byteLength;
      if (size > file.size) return `${file.path}: larger than announced`;
      watch.poke();
      count.add(chunk.byteLength);
      hash.update(chunk);
      await sink.write(chunk);
    }
  } finally { await sink.end(); }
  return size === file.size && hash.digest("hex") === file.sha256 ? null : `${file.path}: content does not match its sha256`;
}

async function fetchBlob(settings: Settings, file: BundleFile, target: string, count: Meter): Promise<string | null> {
  const watch = stallWatch(STALL_MS);
  try {
    const res = await request(settings, settings.server, "GET", `/v1/blobs/${file.sha256}`, null, TRANSFER_MS, false, watch);
    if (!res.ok) return `${file.path}: ${res.error.message}`;
    if (res.data.body === null) return `${file.path}: empty reply`;
    await mkdir(dirname(target), { recursive: true });
    const problem = await writeBody(res.data.body, file, target, watch, count).catch((error: unknown) => `${file.path}: ${failureText(error, TRANSFER_MS)}`);
    if (problem !== null) return problem;
    await chmod(target, file.mode & 0o777);
    count.file();
    return null;
  } finally { watch.stop(); }
}

async function readStaged(folder: string): Promise<Staged | null> {
  const raw = parseJson(await Bun.file(join(folder, ".staged")).text().catch(() => ""));
  const parsed = raw.ok ? StagedFile.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? { folder, files: parsed.data.files, repos: await manifestRepos(folder) } : null;
}

type Plan = { first: Map<string, string>; copies: { from: string; to: string; mode: number }[]; fetches: { file: BundleFile; target: string }[] };

function planFiles(temp: string, files: readonly BundleFile[]): Result<Plan> {
  const plan: Plan = { first: new Map(), copies: [], fetches: [] };
  for (const file of files) {
    const target = inside(temp, file.path);
    if (target === null) return fail(`unsafe path ${file.path}`);
    const seen = plan.first.get(file.sha256);
    if (seen === undefined) { plan.first.set(file.sha256, target); plan.fetches.push({ file, target }); }
    else plan.copies.push({ from: seen, to: target, mode: file.mode & 0o777 });
  }
  return ok(plan);
}

async function materialize(settings: Settings, temp: string, files: readonly BundleFile[], row: PluginRow, progress: Progress): Promise<string | null> {
  const plan = planFiles(temp, files);
  if (!plan.ok) return plan.error;
  const fetches = plan.data.fetches, bytes = fetches.reduce((sum, item) => sum + item.file.size, 0);
  const count = meter(progress, row.name, row.hash, "down", { files: fetches.length, bytes });
  const problem = await inPool(fetches, item => fetchBlob(settings, item.file, item.target, count));
  count.done(problem);
  if (problem !== null) return problem;
  for (const copy of plan.data.copies) { await mkdir(dirname(copy.to), { recursive: true }); await copyFile(copy.from, copy.to); await chmod(copy.to, copy.mode); }
  return null;
}

async function listBundle(settings: Settings, row: PluginRow): Promise<Result<BundleFile[]>> {
  const listed = await call(settings, settings.server, "GET", `/v1/plugins/${row.name}/${row.hash}`, null, PluginFiles, LIST_MS);
  if (!listed.ok) return fail(`${row.name}@${row.hash}: listing its files: ${listed.error.message}`);
  const files = listed.data.files, label = `${row.name}@${row.hash}`;
  if (bundleHash(files) !== row.hash) return fail(`${label}: the file list does not match its hash; not staged`);
  const problem = bundleProblem(files, STAGE_MAX_BYTES);
  return problem === null ? ok(files) : fail(`${label}: ${problem}; not staged`);
}

export async function stageBundle(settings: Settings, row: PluginRow, progress: Progress): Promise<Result<Staged>> {
  const folder = join(stagingDir(), `${row.name}@${row.hash}`);
  const staged = await readStaged(folder);
  if (staged !== null) return ok(staged);
  const files = await listBundle(settings, row);
  if (!files.ok) return files;
  const temp = `${folder}.${crypto.randomUUID()}.tmp`;
  try {
    const problem = await materialize(settings, temp, files.data, row, progress);
    if (problem !== null) return fail(`${row.name}: ${problem}`);
    const paths = files.data.map(file => file.path), repos = await manifestRepos(temp);
    const bad = reposProblem(repos, paths);
    if (bad !== null) return fail(`${row.name}: ${bad}; not staged`);
    await Bun.write(join(temp, ".staged"), JSON.stringify({ label: `${row.name}@${row.hash} from ${row.from}`, files: paths }));
    await rm(folder, { recursive: true, force: true });
    await rename(temp, folder);
    return ok({ folder, files: paths, repos });
  } catch (error) { return fail(`${row.name}: ${errorMessage(error)}`); }
  finally { await rm(temp, { recursive: true, force: true }); }
}

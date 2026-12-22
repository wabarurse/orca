import { constants, existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorMessage, fail, ok, parseJson, type Result } from "./result";
import { paths } from "./paths";

export type MigrationTotals = {
  lines: number;
  unparsed: number;
  kinds: Record<string, number>;
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  output: number;
};

export type MigrationBatch = { source: string; backup: string | null; totals: MigrationTotals; alreadyMerged: boolean };
export type MigrationReport = { dryRun: boolean; batches: MigrationBatch[] };

const ADDED: Record<string, null> = { traceId: null, spanId: null, parentSpanId: null, conversation: null, bubble: null };
const LEGACY_VERSION = 1;
const SETTLE_MS = 100;
const MAX_BATCHES = 20;
const TOKEN_FIELDS = ["input", "cachedInput", "cacheWriteInput", "output"] as const;

const sourceLines = (text: string): string[] => text.split("\n").filter(line => line.trim().length > 0);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function original(line: string): Record<string, unknown> {
  const parsed = parseJson(line);
  return parsed.ok && isRecord(parsed.data) ? parsed.data : { kind: "unparsed", raw: line };
}

export const convertLine = (line: string): string => JSON.stringify({ v: LEGACY_VERSION, ...ADDED, ...original(line) });

function emptyTotals(): MigrationTotals {
  return { lines: 0, unparsed: 0, kinds: {}, input: 0, cachedInput: 0, cacheWriteInput: 0, output: 0 };
}

function count(totals: MigrationTotals, record: Record<string, unknown>): void {
  totals.lines++;
  const kind = typeof record.kind === "string" ? record.kind : "(none)";
  if (kind === "unparsed" && typeof record.raw === "string") totals.unparsed++;
  totals.kinds[kind] = (totals.kinds[kind] ?? 0) + 1;
  const usage = record.usage;
  if (!isRecord(usage)) return;
  for (const field of TOKEN_FIELDS) {
    const value = usage[field];
    if (typeof value === "number") totals[field] += value;
  }
}

export function totalsOf(lines: readonly string[]): MigrationTotals {
  const totals = emptyTotals();
  for (const line of lines) count(totals, original(line));
  return totals;
}

function sameTotals(a: MigrationTotals, b: MigrationTotals): boolean {
  return Bun.deepEquals({ ...a, kinds: Object.entries(a.kinds).sort() }, { ...b, kinds: Object.entries(b.kinds).sort() });
}

function stripAdded(record: Record<string, unknown>, expected: Record<string, unknown>): Record<string, unknown> | null {
  const kept = { ...record };
  for (const [key, value] of [["v", LEGACY_VERSION], ...Object.entries(ADDED)] as const) {
    if (key in expected) continue;
    if (kept[key] !== value) return null;
    delete kept[key];
  }
  return kept;
}

export function verifyMigrated(source: readonly string[], migrated: string): Result<MigrationTotals> {
  const out = migrated.split("\n");
  if (out.at(-1) === "") out.pop();
  if (out.length !== source.length) return fail(`line count differs: usage.jsonl has ${source.length}, the migrated part ${out.length}`);
  const after = emptyTotals();
  for (const [index, line] of source.entries()) {
    const parsed = parseJson(out[index] ?? "");
    const record = parsed.ok && isRecord(parsed.data) ? parsed.data : null;
    const expected = original(line);
    const kept = record === null ? null : stripAdded(record, expected);
    if (kept === null || !Bun.deepEquals(kept, expected, true)) return fail(`line ${index + 1} differs after migration`);
    count(after, kept);
  }
  const before = totalsOf(source);
  if (!sameTotals(before, after)) return fail(`totals differ: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  return ok(before);
}

async function settle(file: string): Promise<void> {
  let last = -1;
  for (let check = 0; check < 20; check++) {
    const size = (await stat(file)).size;
    if (size === last) return;
    last = size;
    await Bun.sleep(SETTLE_MS);
  }
}

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function fileSize(file: string): Promise<number> {
  return existsSync(file) ? (await stat(file)).size : 0;
}

async function synced(file: string): Promise<void> {
  const handle = await open(file, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function backupOf(file: string): Promise<Result<string>> {
  await mkdir(paths.backups, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let n = 0; ; n++) {
    const backup = join(paths.backups, `usage.jsonl.${stamp}${n > 0 ? `-${n}` : ""}`);
    if (existsSync(backup)) continue;
    await copyFile(file, backup, constants.COPYFILE_EXCL);
    const [copied, from] = [await fileSize(backup), await fileSize(file)];
    return copied === from ? ok(backup) : fail(`backup ${backup} has ${copied} bytes, usage.jsonl ${from}`);
  }
}

async function migrateStaging(): Promise<Result<MigrationBatch | null>> {
  const staging = paths.legacyUsageStaging, traces = paths.traces;
  const before = await stat(staging);
  const backup = await backupOf(staging);
  if (!backup.ok) return backup;
  const lines = sourceLines(await readFile(staging, "utf8"));
  const body = Buffer.from(lines.map(line => convertLine(line) + "\n").join(""));
  const existing = await fileSize(traces);
  const batch = (alreadyMerged: boolean, totals: MigrationTotals): MigrationBatch => ({ source: paths.legacyUsage, backup: backup.data, totals, alreadyMerged });
  if (body.length > 0 && existing >= body.length && (await readRange(traces, existing - body.length, body.length)).equals(body)) {
    await rm(staging);
    return ok(batch(true, totalsOf(lines)));
  }
  const temp = `${traces}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    if (existing > 0) await copyFile(traces, temp);
    else await writeFile(temp, "", { mode: 0o600 });
    if (await fileSize(temp) !== existing) return fail(`${basename(traces)} changed while it was copied; nothing was migrated`);
    const separator = existing > 0 && (await readRange(traces, existing - 1, 1)).toString() !== "\n" ? "\n" : "";
    await appendFile(temp, separator + body.toString());
    await synced(temp);
    const start = existing + separator.length;
    const written = await readRange(temp, start, Math.max(0, await fileSize(temp) - start));
    const verified = verifyMigrated(lines, written.toString());
    if (!verified.ok) return fail(`verification failed: ${verified.error}`);
    const now = await stat(staging);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) return ok(null);
    await rename(temp, traces);
    await rm(staging);
    return ok(batch(false, verified.data));
  } finally { await rm(temp, { force: true }); }
}

async function removeTemps(): Promise<void> {
  const folder = dirname(paths.traces), prefix = `${basename(paths.traces)}.tmp-`;
  const entries = existsSync(folder) ? await readdir(folder) : [];
  for (const entry of entries) if (entry.startsWith(prefix)) await rm(join(folder, entry), { force: true });
}

async function failed(reason: string): Promise<string> {
  let kept = paths.legacyUsageStaging;
  if (existsSync(kept) && !existsSync(paths.legacyUsage)) { await rename(kept, paths.legacyUsage); kept = paths.legacyUsage; }
  const text = `${reason}; the original lines are kept in ${existsSync(kept) ? kept : paths.legacyUsage} and ${paths.backups}`;
  await mkdir(dirname(paths.tracesMigrationFailed), { recursive: true, mode: 0o700 });
  await writeFile(paths.tracesMigrationFailed, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
  return text;
}

async function dryRun(): Promise<Result<MigrationReport>> {
  const batches: MigrationBatch[] = [];
  for (const source of [paths.legacyUsageStaging, paths.legacyUsage]) {
    if (!existsSync(source)) continue;
    const lines = sourceLines(await readFile(source, "utf8"));
    const verified = verifyMigrated(lines, lines.map(line => convertLine(line) + "\n").join(""));
    if (!verified.ok) return fail(`${source}: ${verified.error}`);
    batches.push({ source, backup: null, totals: verified.data, alreadyMerged: false });
  }
  return ok({ dryRun: true, batches });
}

export async function migrateLocked(options: { dryRun: boolean; explicit: boolean }): Promise<Result<MigrationReport>> {
  if (options.dryRun) return dryRun();
  if (!existsSync(paths.legacyUsage) && !existsSync(paths.legacyUsageStaging)) return ok({ dryRun: false, batches: [] });
  if (existsSync(paths.tracesMigrationFailed)) {
    if (!options.explicit) return fail(`an earlier migration failed (${(await readFile(paths.tracesMigrationFailed, "utf8")).trim()}); run orca traces migrate`);
    await rm(paths.tracesMigrationFailed, { force: true });
  }
  try { return await migrateBatches(); }
  catch (error) { return fail(await failed(`migration stopped: ${errorMessage(error)}`)); }
}

async function migrateBatches(): Promise<Result<MigrationReport>> {
  const batches: MigrationBatch[] = [];
  await removeTemps();
  for (let round = 0; round < MAX_BATCHES; round++) {
    if (!existsSync(paths.legacyUsageStaging)) {
      if (!existsSync(paths.legacyUsage)) return ok({ dryRun: false, batches });
      await rename(paths.legacyUsage, paths.legacyUsageStaging);
    }
    await settle(paths.legacyUsageStaging);
    const batch = await migrateStaging();
    if (!batch.ok) return fail(await failed(batch.error));
    if (batch.data !== null) batches.push(batch.data);
  }
  return fail(`usage.jsonl was still being written after ${MAX_BATCHES} batches; ${batches.length} were migrated, run orca traces migrate again`);
}

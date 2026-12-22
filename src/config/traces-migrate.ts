import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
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

async function fileSize(file: string): Promise<number> {
  return existsSync(file) ? (await stat(file)).size : 0;
}

async function lastByte(file: string, size: number): Promise<string> {
  if (size === 0) return "";
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(1);
    await handle.read(buffer, 0, 1, size - 1);
    return buffer.toString();
  } finally { await handle.close(); }
}

async function linesFrom(file: string, offset: number): Promise<string[]> {
  if (!existsSync(file)) return [];
  const handle = await open(file, "r");
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.max(0, size - offset));
    await handle.read(buffer, 0, buffer.length, offset);
    const parts = buffer.toString("utf8").split("\n");
    parts.pop();
    return parts;
  } finally { await handle.close(); }
}

async function appendSynced(file: string, text: string): Promise<void> {
  const handle = await open(file, "a", 0o600);
  try {
    const bytes = Buffer.from(text);
    for (let written = 0; written < bytes.length;) written += (await handle.write(bytes, written)).bytesWritten;
    await handle.sync();
  } finally { await handle.close(); }
}

function missingLines(wanted: readonly string[], present: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of present) counts.set(line, (counts.get(line) ?? 0) + 1);
  return wanted.filter(line => {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    return left === 0;
  });
}

const BatchState = z.object({ ino: z.number(), offset: z.number().int().nonnegative(), backup: z.string() });
type BatchState = z.infer<typeof BatchState>;

async function batchState(ino: number): Promise<BatchState | null> {
  const text = await readFile(paths.tracesMigrationState, "utf8").catch(() => "");
  const json = parseJson(text);
  const parsed = json.ok ? BatchState.safeParse(json.data) : null;
  return parsed !== null && parsed.success && parsed.data.ino === ino ? parsed.data : null;
}

async function newBatch(ino: number): Promise<BatchState> {
  await mkdir(paths.backups, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backup = join(paths.backups, `usage.jsonl.${stamp}`);
  for (let n = 1; existsSync(backup); n++) backup = join(paths.backups, `usage.jsonl.${stamp}-${n}`);
  const state = { ino, offset: await fileSize(paths.traces), backup };
  await mkdir(dirname(paths.tracesMigrationState), { recursive: true, mode: 0o700 });
  await writeFile(paths.tracesMigrationState, JSON.stringify(state) + "\n", { mode: 0o600 });
  return state;
}

async function backedUp(source: string, backup: string, size: number): Promise<Result<string>> {
  if (await fileSize(backup) !== size || !existsSync(backup)) await copyFile(source, backup);
  const copied = await fileSize(backup);
  return copied === size ? ok(backup) : fail(`backup ${backup} has ${copied} bytes, usage.jsonl ${size}`);
}

async function migrateStaging(): Promise<Result<MigrationBatch | null>> {
  const staging = paths.legacyUsageStaging, traces = paths.traces;
  const before = await stat(staging);
  const state = await batchState(before.ino) ?? await newBatch(before.ino);
  const backup = await backedUp(staging, state.backup, before.size);
  if (!backup.ok) return backup;
  const lines = sourceLines(await readFile(staging, "utf8"));
  const converted = lines.map(convertLine);
  const verified = verifyMigrated(lines, converted.map(line => line + "\n").join(""));
  if (!verified.ok) return fail(`verification failed: ${verified.error}`);
  const missing = missingLines(converted, await linesFrom(traces, state.offset));
  if (missing.length > 0) {
    const size = await fileSize(traces);
    const separator = size > 0 && await lastByte(traces, size) !== "\n" ? "\n" : "";
    await appendSynced(traces, separator + missing.map(line => line + "\n").join(""));
  }
  const absent = missingLines(converted, await linesFrom(traces, state.offset)).length;
  if (absent > 0) return fail(`verification failed: ${absent} of ${converted.length} migrated lines are not in ${basename(traces)}`);
  const now = await stat(staging);
  if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) return ok(null);
  await rm(staging);
  await rm(paths.tracesMigrationState, { force: true });
  return ok({ source: paths.legacyUsage, backup: backup.data, totals: verified.data, alreadyMerged: missing.length === 0 });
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

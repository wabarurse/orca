import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { BUILD_ID } from "./build";
import { tryStorageLock } from "./lock";
import { paths } from "./paths";
import { migrateLocked } from "./traces-migrate";

export const TRACE_VERSION = 2;

export type TraceIds = {
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  conversation: string | null;
  agent: string | null;
  bubble: string | null;
};

export type TraceUsage = { input: number | null; cachedInput: number | null; cacheWriteInput: number | null; output: number | null; reasoning: number | null };

export type ModelTrace = TraceIds & {
  kind: "model";
  purpose: string | null;
  provider: string;
  account: string | null;
  model: string;
  effort: string | null;
  fast: boolean;
  ok: boolean;
  cancelled: boolean;
  durationMs: number;
  ttftMs: number | null;
  decodeTps: number | null;
  usage: TraceUsage | null;
  cacheTtl: string | null;
  contextTokens: number | null;
  stop: string | null;
  toolCalls: number;
  toolNames: string[];
  retries: number;
  errorKind: string | null;
  errorReason: string | null;
  httpStatus: number | null;
  oauthStatus: number | null;
};

export type ToolError = "unknown-tool" | "blocked" | "refused" | "failed" | "interrupted";

export type ToolTrace = TraceIds & {
  kind: "tool";
  tool: string;
  readOnly: boolean;
  ok: boolean;
  error: ToolError | null;
  durationMs: number;
  resultBytes: number;
  truncated: boolean;
  savedToFile: boolean;
};

export type RetryTrace = TraceIds & { kind: "retry"; provider: string; event: unknown };

export type AgentTrace = TraceIds & {
  kind: "agent";
  role: string;
  status: "done" | "cancelled" | "failed";
  durationMs: number;
  modelCalls: number;
  toolCalls: number;
};

export type TraceLine = ModelTrace | ToolTrace | RetryTrace | AgentTrace;

export const TRACE_LOCK_WAIT_MS = 1_500;

let chain: Promise<void> = Promise.resolve();
const warned = new Set<string>();

const warn = (key: string, text: string): void => {
  if (warned.has(key)) return;
  warned.add(key);
  try { console.warn(`orca: ${text}`); } catch {}
};

export async function waitForTraceLock(waitMs: number): Promise<(() => Promise<void>) | null> {
  await mkdir(dirname(paths.tracesLock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = await tryStorageLock(paths.tracesLock, null);
    if (release !== null || Date.now() >= deadline) return release;
    await Bun.sleep(10);
  }
}

export const migrationPending = (): boolean => existsSync(paths.legacyUsage) || existsSync(paths.legacyUsageStaging);

export async function migrationProblem(): Promise<string | null> {
  const text = await readFile(paths.tracesMigrationFailed, "utf8").catch(() => "");
  return text.trim().length > 0 ? text.trim() : null;
}

async function migrateFirst(): Promise<void> {
  const release = await waitForTraceLock(TRACE_LOCK_WAIT_MS);
  if (release === null) return;
  try {
    const migrated = await migrateLocked({ dryRun: false, explicit: false });
    if (!migrated.ok) warn("migration", `usage.jsonl was not migrated: ${migrated.error}`);
  } finally { await release(); }
}

async function append(text: string): Promise<void> {
  if (migrationPending() && existsSync(paths.tracesMigrationFailed)) warn("failed", `usage.jsonl is not migrated after a failure; run orca traces migrate (${paths.tracesMigrationFailed})`);
  else if (migrationPending()) await migrateFirst().catch((error: unknown) => { warn("migration", `usage.jsonl was not migrated: ${String(error)}`); });
  await mkdir(dirname(paths.traces), { recursive: true, mode: 0o700 });
  await appendFile(paths.traces, text, { mode: 0o600 });
}

export function traceEvent(line: TraceLine): Promise<void> {
  const text = JSON.stringify({ v: TRACE_VERSION, at: new Date().toISOString(), ...line, build: BUILD_ID }) + "\n";
  const next = chain.then(() => append(text)).catch(() => { warn("append", "trace recording unavailable; execution continues"); });
  chain = next;
  return next;
}

export const flushTraces = (): Promise<void> => chain;

import { errorMessage, fail, ok, type Result } from "../../config";
import { listConversations, readConversation } from "../conversations";
import { daemonPid, readStatus } from "../daemon/channel";
import { tryStorageLock, withStorageLock } from "../lock";
import { listRuns, live } from "../runner/runs";
import { describeCounts, listServerBubbles, observeScope, readManifest, readSettings, retireOldMisc, silent, syncLock, syncOne, syncPluginsOnly, type Settings } from "./client";
import { USER_SCOPE } from "./items";

export const IDLE_MS = 5 * 60_000;
const CHECK_MS = 30_000, MAX_BACKOFF_MS = 3_600_000, TIMEOUT_MS = 60_000;

export type Activity = { busy: boolean; lastMs: number };

const time = (text: string | null): number => { const ms = text === null ? NaN : Date.parse(text); return Number.isFinite(ms) ? ms : 0; };

export async function activity(bubble: string): Promise<Activity> {
  let busy = false, lastMs = 0;
  for (const chat of (await listConversations()).filter(c => c.bubble === bubble)) {
    const status = await readStatus(chat.id);
    if (status?.state === "turn" && await daemonPid(chat.id) !== null) busy = true;
    lastMs = Math.max(lastMs, time(status?.since ?? null));
    for (const run of (await listRuns(chat.id)).filter(r => r.agent !== "orchestrator")) {
      if (live(run)) busy = true;
      lastMs = Math.max(lastMs, time(run.endedAt), time(run.startedAt));
    }
  }
  return { busy, lastMs };
}

export const idleEnough = (state: Activity, now: number, first: boolean): boolean => !state.busy && (first || now - state.lastMs >= IDLE_MS);

async function dueScopes(settings: Settings, conversation: string, bubble: string | null, state: Activity, first: boolean): Promise<string[]> {
  const now = Date.now(), due: string[] = [];
  for (const scope of [...(bubble === null ? [] : [bubble]), USER_SCOPE].filter(s => !settings.off.includes(s))) {
    const pending = await observeScope(settings, scope, conversation);
    if (pending === null || !idleEnough(state, now, first)) continue;
    if (first || pending > 0 || now - (await readManifest(scope)).checkedAt >= IDLE_MS) due.push(scope);
  }
  return due;
}

async function syncDue(settings: Settings, conversation: string, due: readonly string[], log: (text: string) => void): Promise<Result<null, string>> {
  const retired = await retireOldMisc(settings, TIMEOUT_MS);
  if (!retired.ok) return fail(retired.error.message);
  const rows = await listServerBubbles(settings, TIMEOUT_MS);
  if (!rows.ok) return fail(`listing bubbles on ${settings.server}: ${rows.error.message}`);
  for (const scope of due) {
    const release = await tryStorageLock(syncLock(scope), conversation);
    if (release === null) continue;
    try {
      const result = await syncOne(settings, scope, rows.data, TIMEOUT_MS, silent);
      if (result.error !== null) return fail(result.error);
      if (result.outcome !== "unchanged") log(`sync ${result.name}: ${result.outcome} ↑ ${describeCounts(result.pushed)} ↓ ${describeCounts(result.pulled)}\n`);
      for (const warning of result.warnings) log(`sync: ${warning}\n`);
    } finally { await release(); }
  }
  return ok(null);
}

type Gate = { started: boolean };

async function autoOnce(gate: Gate, conversation: string, log: (text: string) => void): Promise<Result<null, string>> {
  const settings = await readSettings();
  if (settings === null) return ok(null);
  const bubble = (await readConversation(conversation))?.bubble ?? null;
  const state = bubble === null ? { busy: false, lastMs: 0 } : await activity(bubble);
  const due = await dueScopes(settings, conversation, bubble, state, !gate.started);
  gate.started = gate.started || !state.busy;
  if (due.length === 0) return ok(null);
  const synced = await syncDue(settings, conversation, due, log);
  if (!synced.ok) return synced;
  const staged = await withStorageLock(syncLock("plugins"), () => syncPluginsOnly(settings, TIMEOUT_MS, silent));
  if (!staged.ok) return fail(staged.error.message);
  if (staged.data.length > 0) log(`sync: plugins staged, waiting for orca sync to approve: ${staged.data.join(", ")}\n`);
  return ok(null);
}

export function autoSync(conversation: string, log: (text: string) => void): () => Promise<void> {
  const gate: Gate = { started: false };
  let next = 0, backoff = CHECK_MS, running = false;
  return async () => {
    if (running || Date.now() < next) return;
    running = true;
    const done = await autoOnce(gate, conversation, log).catch((error: unknown) => fail(errorMessage(error)));
    running = false;
    if (done.ok) { backoff = CHECK_MS; next = Date.now() + CHECK_MS; return; }
    log(`sync: ${done.error}; retrying in ${Math.round(backoff / 1000)} s\n`);
    next = Date.now() + backoff;
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };
}

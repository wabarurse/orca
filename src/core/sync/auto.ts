import { errorMessage, fail, ok, type Result } from "../../config";
import { listConversations, readConversation } from "../conversations";
import { daemonPid, readStatus } from "../daemon/channel";
import { tryStorageLock, withStorageLock } from "../lock";
import { listRuns, live } from "../runner/runs";
import { describeCounts, listServerBubbles, observeScope, readManifest, readSettings, recordedRemovals, retireOldMisc, silent, syncBubbleDeletions, syncLock, syncOne, syncPluginsOnly, type ScopeResult, type Settings } from "./client";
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

type Gate = { started: boolean; kept: Set<string>; bubbles: Set<string>; plugins: Set<string> };

function say(lines: readonly string[], said: ReadonlySet<string>, log: (text: string) => void): Set<string> {
  for (const line of lines.filter(text => !said.has(text))) log(`sync: ${line}\n`);
  return new Set(lines);
}

async function dueScopes(settings: Settings, conversation: string, bubble: string | null, state: Activity, gate: Gate): Promise<string[]> {
  const first = !gate.started;
  const now = Date.now(), due: string[] = [];
  for (const scope of [...(bubble === null ? [] : [bubble]), USER_SCOPE].filter(s => !settings.off.includes(s))) {
    const pending = await observeScope(settings, scope, conversation);
    if (pending === null || !idleEnough(state, now, first)) continue;
    if (first || (pending > 0 && !gate.kept.has(scope)) || now - (await readManifest(scope)).checkedAt >= IDLE_MS) due.push(scope);
  }
  return due;
}

function report(result: ScopeResult, gate: Gate, log: (text: string) => void): void {
  const repeated = result.outcome === "kept" && gate.kept.has(result.scope);
  if (result.outcome === "kept") gate.kept.add(result.scope); else gate.kept.delete(result.scope);
  if (repeated) return;
  if (result.outcome !== "unchanged") log(`sync ${result.name}: ${result.outcome} ↑ ${describeCounts(result.pushed)} ↓ ${describeCounts(result.pulled)}\n`);
  for (const warning of result.warnings) log(`sync: ${warning}\n`);
}

async function syncDue(settings: Settings, conversation: string, due: readonly string[], gate: Gate, log: (text: string) => void): Promise<Result<null, string>> {
  const retired = await retireOldMisc(settings, TIMEOUT_MS);
  if (!retired.ok) return fail(retired.error.message);
  const rows = await listServerBubbles(settings, TIMEOUT_MS);
  if (!rows.ok) return fail(`listing bubbles on ${settings.server}: ${rows.error.message}`);
  const { results, warnings } = await syncBubbleDeletions(settings, rows.data, { progress: silent, waitMs: 0, auto: true });
  gate.bubbles = say([...results.filter(r => r.outcome === "deleted").map(r => `bubble ${r.name}: deleted on the server`), ...results.flatMap(r => r.warnings), ...warnings], gate.bubbles, log);
  for (const scope of due.filter(id => !results.some(r => r.scope === id && r.outcome !== "unchanged"))) {
    const release = await tryStorageLock(syncLock(scope), conversation);
    if (release === null) continue;
    try {
      const result = await syncOne(settings, scope, rows.data, TIMEOUT_MS, silent);
      if (result.error !== null) return fail(result.error);
      report(result, gate, log);
    } finally { await release(); }
  }
  const undone = results.find(r => r.error !== null)?.error ?? null;
  return undone === null ? ok(null) : fail(undone);
}

async function autoOnce(gate: Gate, conversation: string, log: (text: string) => void): Promise<Result<null, string>> {
  const settings = await readSettings();
  if (settings === null) return ok(null);
  const bubble = (await readConversation(conversation))?.bubble ?? null;
  const state = bubble === null ? { busy: false, lastMs: 0 } : await activity(bubble);
  const due = await dueScopes(settings, conversation, bubble, state, gate);
  gate.started = gate.started || !state.busy;
  if (due.length === 0 && Object.keys(await recordedRemovals()).length === 0) return ok(null);
  const synced = await syncDue(settings, conversation, due, gate, log);
  if (!synced.ok) return synced;
  const staged = await withStorageLock(syncLock("plugins"), () => syncPluginsOnly(settings, TIMEOUT_MS, silent));
  if (!staged.ok) return fail(staged.error.message);
  gate.plugins = say(staged.data, gate.plugins, log);
  return ok(null);
}

export function autoSync(conversation: string, log: (text: string) => void): () => Promise<void> {
  const gate: Gate = { started: false, kept: new Set(), bubbles: new Set(), plugins: new Set() };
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

import type { Row } from "../core/plugins/types";
import type { RunRecord } from "../core/runner/runs";
import { groupHeading } from "./archive";

export type Clock = { now: number; offset: (at: number) => number };

const DAY_MS = 86_400_000, MINUTE_MS = 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ACTIVE = "Active", TODAY = "Today", YESTERDAY = "Yesterday", EARLIER = "Earlier";

export const localClock = (now: number): Clock => ({ now, offset: at => -new Date(at).getTimezoneOffset() });

export type AgentRun = { run: RunRecord; running: boolean; logAt: number | null };

const instant = (iso: string | null): number | null => {
  const at = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? at : null;
};

const latest = (times: (number | null)[]): number | null => times.reduce((best, at) => at !== null && (best === null || at > best) ? at : best, null);

function lastUsed({ run, running, logAt }: AgentRun): number | null {
  const started = latest([instant(run.pidSince), instant(run.startedAt)]);
  return instant(run.endedAt) ?? (running ? started : latest([started, logAt]));
}

const local = (at: number, clock: Clock): Date => new Date(at + clock.offset(at) * MINUTE_MS);
const two = (n: number): string => String(n).padStart(2, "0");

function dayLabel(at: number, clock: Clock): string {
  const then = local(at, clock), today = local(clock.now, clock);
  const ago = Math.floor(today.getTime() / DAY_MS) - Math.floor(then.getTime() / DAY_MS);
  if (ago <= 0) return TODAY;
  if (ago === 1) return YESTERDAY;
  const date = `${WEEKDAYS[then.getUTCDay()] ?? ""} ${then.getUTCDate()} ${MONTHS[then.getUTCMonth()] ?? ""}`;
  return then.getUTCFullYear() === today.getUTCFullYear() ? date : `${date} ${then.getUTCFullYear()}`;
}

function clockTime(at: number, clock: Clock): string {
  const then = local(at, clock);
  return `${two(then.getUTCHours())}:${two(then.getUTCMinutes())}`;
}

const modelNote = (run: RunRecord): string =>
  run.model === null && run.effort === null ? "" : ` · ${run.model ?? "default"}${run.effort !== null ? ` ${run.effort}` : ""}`;

type Listed = AgentRun & { used: number | null };

function newestFirst(a: Listed, b: Listed): number {
  if (a.running !== b.running) return a.running ? -1 : 1;
  if (a.used === null || b.used === null) return a.used === b.used ? a.run.agent.localeCompare(b.run.agent) : a.used === null ? 1 : -1;
  return a.used !== b.used ? b.used - a.used : a.run.agent.localeCompare(b.run.agent);
}

const dayOf = (item: Listed, clock: Clock): string => item.used === null ? EARLIER : dayLabel(item.used, clock);
const groupOf = (item: Listed, clock: Clock): string => item.running ? ACTIVE : dayOf(item, clock);

function when(item: Listed, clock: Clock): string[] {
  if (item.used === null) return [];
  const day = dayOf(item, clock), time = clockTime(item.used, clock);
  return [item.running && day !== TODAY ? `${day} ${time}` : time];
}

function agentRow(item: Listed, clock: Clock): Row {
  const { run, running } = item;
  return { id: run.agent, name: run.agent, status: run.state === "running" && !running ? "exited" : run.state,
    info: [...when(item, clock), `${run.bundle}${modelNote(run)}`, run.lastTool ?? "-"].join(" · "),
    tone: running ? "good" : run.state === "failed" ? "bad" : "dim" };
}

export function agentRows(runs: AgentRun[], clock: Clock): Row[] {
  const listed = runs.map((item): Listed => ({ ...item, used: lastUsed(item) })).sort(newestFirst);
  return listed.flatMap((item, i) => {
    const group = groupOf(item, clock), above = listed[i - 1];
    return above !== undefined && groupOf(above, clock) === group ? [agentRow(item, clock)] : [groupHeading(group), agentRow(item, clock)];
  });
}

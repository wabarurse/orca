import type { Row } from "../core/plugins/types";
import type { RunRecord } from "../core/runner/runs";
import { groupHeading } from "./archive";

export type Clock = { now: number; offset: (at: number) => number };

const DAY_MS = 86_400_000, MINUTE_MS = 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ACTIVE = "Active", TODAY = "Today", YESTERDAY = "Yesterday";

export const localClock = (now: number): Clock => ({ now, offset: at => -new Date(at).getTimezoneOffset() });

const instant = (iso: string | null): number => {
  const at = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? at : 0;
};

const lastUsed = (run: Pick<RunRecord, "startedAt" | "endedAt" | "pidSince">): number =>
  run.endedAt !== null ? instant(run.endedAt) : Math.max(instant(run.pidSince), instant(run.startedAt));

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

type Listed = { run: RunRecord; running: boolean; used: number };

function newestFirst(a: Listed, b: Listed): number {
  if (a.running !== b.running) return a.running ? -1 : 1;
  return a.used !== b.used ? b.used - a.used : a.run.agent.localeCompare(b.run.agent);
}

const groupOf = (item: Listed, clock: Clock): string => item.running ? ACTIVE : dayLabel(item.used, clock);

function agentRow({ run, running, used }: Listed, clock: Clock): Row {
  const day = dayLabel(used, clock), time = clockTime(used, clock);
  return { id: run.agent, name: run.agent, status: run.state === "running" && !running ? "exited" : run.state,
    info: `${run.bundle}${modelNote(run)} · ${run.lastTool ?? "-"} · ${running && day !== TODAY ? `${day} ${time}` : time}`,
    tone: running ? "good" : run.state === "failed" ? "bad" : "dim" };
}

export function agentRows(runs: RunRecord[], live: (run: RunRecord) => boolean, clock: Clock): Row[] {
  const listed = runs.map((run): Listed => ({ run, running: live(run), used: lastUsed(run) })).sort(newestFirst);
  return listed.flatMap((item, i) => {
    const group = groupOf(item, clock), above = listed[i - 1];
    return above !== undefined && groupOf(above, clock) === group ? [agentRow(item, clock)] : [groupHeading(group), agentRow(item, clock)];
  });
}

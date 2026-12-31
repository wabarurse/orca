import type { Row, Section, Tone } from "../core/plugins/types";
import { isGroup } from "./archive";
import { bold, dim, fit, pastel, plainText, sanitize, visibleLength, wordWrap } from "./components";
import { pickRows, type PickState } from "./pick";

export type WorkTab = { id: string; title: string; count: number | null; native: boolean };
export type WorkView = { tabs: WorkTab[]; active: number; rows: Row[]; index: number; top: number; pick: PickState | null; details: Section[]; detailTop: number; status: string; error: string | null };

const tone = (t: Tone, s: string): string => t === "good" ? `\x1b[${pastel.green}m${s}\x1b[0m` : t === "warn" ? `\x1b[${pastel.yellow}m${s}\x1b[0m`
  : t === "bad" ? `\x1b[${pastel.red}m${s}\x1b[0m` : t === "dim" ? dim(s) : s;

function pickPane(pick: PickState, cols: number, room: number): string[] {
  const title = wordWrap(plainText(pick.title), cols).slice(0, Math.max(1, Math.min(3, room - 2))).map(l => bold(fit(l, cols)));
  return [...title, ...pickRows(pick, cols, Math.max(1, room - title.length))].slice(0, Math.max(1, room));
}

const tableRow = (row: Row, selected: boolean, text: string): string => `${selected ? bold("› ") : "  "}${tone(row.tone, selected ? bold(text) : text)}`;
const selectable = (rows: Row[]): number => rows.filter(row => !isGroup(row)).length;

const TABLE_TOP = 3;
const EDGE = 2;
const DETAIL_ROWS = 9;
const tableRoom = (rows: number): number => Math.max(3, Math.floor(rows / 3), Math.min(Math.floor(rows / 2), rows - TABLE_TOP - 2 - DETAIL_ROWS));
const tableLines = (view: Pick<WorkView, "rows" | "error">, rows: number): number => view.error !== null ? 1 : Math.max(1, Math.min(view.rows.length, tableRoom(rows)));
const detailRoom = (view: Pick<WorkView, "rows" | "error">, rows: number): number => Math.max(0, rows - TABLE_TOP - tableLines(view, rows) - 2);

export function workTop(view: Pick<WorkView, "rows" | "index" | "top">, rows: number): number {
  const room = tableRoom(rows), edge = Math.min(EDGE, Math.floor((room - 1) / 2));
  const top = Math.max(view.index + edge - room + 1, Math.min(view.top, view.index - edge));
  return Math.max(0, Math.min(top, view.rows.length - room));
}

function stickyHeading(view: Pick<WorkView, "rows" | "index" | "top">): Row | null {
  if (view.index === view.top || isGroup(view.rows[view.top]) || isGroup(view.rows[view.top + 1])) return null;
  return view.rows.slice(0, view.top).findLast(isGroup) ?? null;
}

export function stepRow(rows: Row[], index: number, dir: -1 | 1): number {
  for (let at = index + dir; at >= 0 && at < rows.length; at += dir) if (!isGroup(rows[at])) return at;
  return index;
}

export function settleRow(rows: Row[], index: number): number {
  const at = Math.max(0, Math.min(index, rows.length - 1));
  if (!isGroup(rows[at])) return at;
  const below = stepRow(rows, at, 1);
  return below !== at ? below : stepRow(rows, at, -1);
}

export function wheelWork(view: Pick<WorkView, "rows" | "index" | "details" | "detailTop" | "error">, dir: -1 | 1, row: number | null, rows: number): { index: number; detailTop: number } {
  if (row === null || row < TABLE_TOP + tableLines(view, rows)) return { index: stepRow(view.rows, view.index, dir), detailTop: view.detailTop };
  const lines = view.details.reduce((sum, section) => sum + section.lines.length + 2, 0);
  const last = Math.max(0, lines - 1 - detailRoom(view, rows));
  return { index: view.index, detailTop: Math.max(0, Math.min(last, view.detailTop + dir)) };
}

export function renderWork(view: WorkView, cols: number, rows: number): string[] {
  const labels = view.tabs.map((tab, i) => {
    const label = `${tab.title}${tab.count === null ? "" : ` ${tab.count}`}`;
    return { native: tab.native, text: i === view.active ? bold(`[${label}]`) : dim(label) };
  });
  const tabLine = [true, false].map(native => labels.filter(label => label.native === native).map(label => label.text).join("   ")).filter(group => group.length > 0).join(`  ${dim("|")}  `);
  const listed = selectable(view.rows);
  const position = listed > 0 ? `${selectable(view.rows.slice(0, view.index + 1))} of ${listed}` : "";
  const head = fit(`${tabLine}${" ".repeat(Math.max(1, cols - visibleLength(tabLine) - position.length))}${dim(position)}`, cols);
  const nameW = Math.max(10, Math.floor(cols * 0.45)), statusW = cols >= 60 ? 14 : 8;
  const infoW = Math.max(0, cols - nameW - statusW - 6);
  const line = (name: string, status: string, info: string): string => `${fit(name, nameW).padEnd(nameW)}  ${fit(status, statusW).padEnd(statusW)}  ${fit(info, infoW)}`;
  const sticky = stickyHeading(view);
  const shown = view.rows.slice(view.top, view.top + tableRoom(rows)).map((row, i) => i === 0 && sticky !== null ? sticky : row);
  const table = view.error !== null ? [tone("bad", fit(view.error, cols))] : view.rows.length === 0 ? [dim("nothing here")]
    : shown.map((row, i) => isGroup(row) ? bold(fit(sanitize(row.name), cols))
      : tableRow(row, view.top + i === view.index, line(sanitize(row.name), sanitize(row.status), sanitize(row.info))));
  const selected = view.rows[view.index];
  const rule = dim(fit(`── ${selected === undefined ? "" : sanitize(selected.name)} ${"─".repeat(cols)}`, cols));
  const detailLines = view.details.flatMap(section => [bold(sanitize(section.title)), ...section.lines.map(l => `  ${sanitize(l)}`), ""]);
  const fixed = [head, "", dim(line("NAME", "STATUS", "INFO")), ...table, rule];
  const room = detailRoom(view, rows);
  const details = view.pick !== null ? pickPane(view.pick, cols, room)
    : detailLines.slice(view.detailTop, view.detailTop + room).map(l => fit(l, cols));
  const filler = Array.from({ length: Math.max(0, room - details.length) }, () => "");
  return [...fixed, ...details, ...filler, fit(view.status, cols)].slice(0, rows);
}

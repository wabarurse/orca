import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { z } from "zod";
import { parseJson, paths } from "../config";
import { readBubble } from "../core/bubbles";
import { pendingConfirms } from "../core/confirm";
import type { Conversation } from "../core/conversations";
import { daemonPid, readStatus } from "../core/daemon/channel";
import { listRuns, live } from "../core/runner/runs";
import { readSeen, readViewer } from "../core/viewer";
import { dim, fit, noColour, pastel, sanitize, selectionMarks, visibleLength, type Key, type screens, type TextInput } from "./components";

export type OrcState = "running" | "waiting" | "idle";

export type Orc = {
  id: string;
  name: string;
  directory: string;
  bubble: string | null;
  state: OrcState;
  agents: number;
  questions: number;
  at: number;
  last: string;
  current: boolean;
  open: boolean;
};

export type Probe = { busy: boolean; agents: number; questions: number; at: number; seen: number | null };

export function orcState(probe: Probe): OrcState {
  if (probe.questions > 0) return "waiting";
  if (probe.busy || probe.agents > 0) return "running";
  return probe.seen !== null && probe.at > probe.seen ? "waiting" : "idle";
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

export function ago(ms: number): string {
  if (ms < MINUTE) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}

export function stateText(orc: Orc): string {
  switch (orc.state) {
    case "waiting": return orc.questions > 1 ? `${orc.questions} questions for you` : "waiting on you";
    case "running": return orc.agents > 0 ? `${plural(orc.agents, "agent")} running` : "working";
    case "idle": return "idle";
  }
}

const TAIL_BYTES = 16_384;
const LAST_CHARS = 200;
const TextBlock = z.object({ type: z.string(), text: z.string().catch("") });
const Line = z.object({
  type: z.literal("message"),
  inbox: z.array(z.object({ from: z.string(), text: z.string() })).catch([]),
  message: z.object({ role: z.string(), content: z.union([z.string(), z.array(TextBlock)]).catch("") }),
});

function lineText(raw: string): string {
  const json = parseJson(raw);
  const parsed = json.ok ? Line.safeParse(json.data) : null;
  if (parsed === null || !parsed.success) return "";
  const { message, inbox } = parsed.data;
  if (message.role === "assistant") {
    const content = message.content;
    return typeof content === "string" ? content : content.filter(block => block.type === "text").map(block => block.text).join(" ");
  }
  return inbox.filter(m => m.from === "user").map(m => m.text).join(" ");
}

export async function lastMessage(conversation: string): Promise<string> {
  const file = Bun.file(paths.transcript(conversation, "orchestrator"));
  const text = await file.slice(Math.max(0, file.size - TAIL_BYTES)).text().catch(() => "");
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const found = lineText(lines[i] ?? "").replace(/\s+/g, " ").trim();
    if (found.length > 0) return found.slice(0, LAST_CHARS);
  }
  return "";
}

async function lastActivity(conversation: Conversation): Promise<number> {
  const created = Date.parse(conversation.createdAt);
  const fallback = Number.isNaN(created) ? 0 : created;
  return stat(paths.transcript(conversation.id, "orchestrator")).then(found => Math.max(found.mtimeMs, fallback), () => fallback);
}

export async function transcriptTime(conversation: string): Promise<number> {
  return stat(paths.transcript(conversation, "orchestrator")).then(found => found.mtimeMs, () => 0);
}

async function bubbleName(conversation: Conversation): Promise<string | null> {
  if (conversation.noBubble || conversation.bubble === null) return null;
  return (await readBubble(conversation.bubble))?.name ?? conversation.bubble;
}

export async function loadOrc(conversation: Conversation, current: string, withLast: boolean): Promise<Orc> {
  const id = conversation.id;
  const [status, pid, runs, confirms, seen, at, viewer, bubble, last] = await Promise.all([readStatus(id), daemonPid(id), listRuns(id), pendingConfirms(id), readSeen(id),
    lastActivity(conversation), readViewer(id), bubbleName(conversation), withLast ? lastMessage(id) : Promise.resolve("")]);
  const agents = runs.filter(run => run.agent !== "orchestrator" && live(run)).length;
  const busy = status !== null && status.state === "turn" && pid !== null;
  const mine = id === current;
  const state = orcState({ busy, agents, questions: confirms.length, at, seen: mine ? at : seen });
  return { id, name: conversation.name, directory: conversation.directory, bubble, state, agents, questions: confirms.length, at, last,
    current: mine, open: !mine && viewer !== null && viewer.pid !== process.pid };
}

export async function loadOrcs(conversations: Conversation[], current: string, withLast: boolean): Promise<Orc[]> {
  return Promise.all(conversations.map(conversation => loadOrc(conversation, current, withLast)));
}

export type PaletteEntry = { kind: "orc"; orc: Orc } | { kind: "divider"; text: string };

const words = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(word => word.length > 0);
const haystack = (orc: Orc, directory: string): string => [orc.name, orc.directory === directory ? "" : orc.directory, orc.bubble ?? "", orc.id, orc.last].join("\n").toLowerCase();
const recentFirst = (a: Orc, b: Orc): number => b.at !== a.at ? b.at - a.at : a.name.localeCompare(b.name);

export const OTHER_FOLDERS = "other folders";

export function paletteEntries(orcs: Orc[], directory: string, query: string): PaletteEntry[] {
  const wanted = words(query);
  const found = orcs.filter(orc => wanted.every(word => haystack(orc, directory).includes(word))).sort(recentFirst);
  const here = found.filter(orc => orc.directory === directory);
  const there = wanted.length > 0 ? found.filter(orc => orc.directory !== directory) : [];
  const listed = (list: Orc[]): PaletteEntry[] => list.map(orc => ({ kind: "orc", orc }));
  return [...listed(here), ...(there.length > 0 ? [{ kind: "divider" as const, text: OTHER_FOLDERS }, ...listed(there)] : [])];
}

export const paletteOrcs = (entries: PaletteEntry[]): Orc[] => entries.flatMap(entry => entry.kind === "orc" ? [entry.orc] : []);

export type Palette = { input: TextInput; orcs: Orc[]; directory: string; index: number; query: string };

export type PaletteAction =
  | { kind: "close" }
  | { kind: "move"; by: number }
  | { kind: "open" }
  | { kind: "tab" }
  | { kind: "new" }
  | { kind: "rename" }
  | { kind: "delete" }
  | { kind: "type" };

const PAGE = 8;
const CHORDS = new Map<string, PaletteAction>([["o", { kind: "tab" }], ["n", { kind: "new" }], ["r", { kind: "rename" }], ["d", { kind: "delete" }], ["k", { kind: "close" }]]);
const MOVES = new Map<string, number>([["up", -1], ["down", 1], ["pageup", -PAGE], ["pagedown", PAGE]]);

export function paletteAction(key: Key): PaletteAction {
  if (key.name === "escape") return { kind: "close" };
  if (key.name === "enter") return { kind: "open" };
  const by = MOVES.get(key.name);
  if (by !== undefined) return { kind: "move", by };
  const plain = key.shift !== true && key.alt !== true && key.cmd !== true;
  const chord = key.ctrl === true && plain ? CHORDS.get(key.name) : undefined;
  return chord ?? { kind: "type" };
}

export function paletteSelected(palette: Palette): Orc | null {
  return paletteOrcs(paletteEntries(palette.orcs, palette.directory, palette.query))[palette.index] ?? null;
}

export function paletteMove(palette: Palette, by: number): Palette {
  const count = paletteOrcs(paletteEntries(palette.orcs, palette.directory, palette.query)).length;
  return { ...palette, index: Math.max(0, Math.min(count - 1, palette.index + by)) };
}

export function paletteFilter(palette: Palette, query: string): Palette {
  return { ...palette, query, index: 0 };
}

export function paletteRefresh(palette: Palette, orcs: Orc[]): Palette {
  const selected = paletteSelected(palette);
  const listed = paletteOrcs(paletteEntries(orcs, palette.directory, palette.query));
  const at = listed.findIndex(orc => orc.id === selected?.id);
  return { ...palette, orcs, index: at !== -1 ? at : Math.min(palette.index, Math.max(0, listed.length - 1)) };
}

const paint = (colour: string, text: string): string => noColour() ? text : `\x1b[${colour}m${text}\x1b[39m`;
const boldText = (text: string): string => `\x1b[1m${text}\x1b[22m`;
const light = (text: string): string => paint(pastel.lightBlue, text);
const rail = (text: string): string => paint(pastel.blue, text);

export function shortFolder(directory: string, home: string = homedir()): string {
  return home.length > 1 && (directory === home || directory.startsWith(`${home}/`)) ? `~${directory.slice(home.length)}` : directory;
}

const GLYPHS: Record<OrcState, { mark: string; colour: string }> = {
  waiting: { mark: "◆", colour: pastel.yellow },
  running: { mark: "●", colour: pastel.green },
  idle: { mark: "○", colour: pastel.grey },
};

const pad = (text: string, width: number): string => {
  const shown = fit(text, width);
  return shown + " ".repeat(Math.max(0, width - visibleLength(shown)));
};

const THIS_TAB = "this tab", OPEN_ELSEWHERE = "open";
const MIN_NAME_COLS = 6, MAX_STATE_COLS = 24;

export function fitTail(text: string, cols: number): string {
  if (visibleLength(text) <= cols) return text;
  if (cols <= 1) return "…".slice(0, Math.max(0, cols));
  const chars = [...text];
  let tail = "";
  for (let i = chars.length - 1; i >= 0 && visibleLength(`…${chars[i] ?? ""}${tail}`) <= cols; i--) tail = `${chars[i] ?? ""}${tail}`;
  return `…${tail}`;
}

type Columns = { name: number; state: number; mark: number; age: number };

const whereText = (orc: Orc, directory: string): string => orc.directory === directory ? stateText(orc) : shortFolder(orc.directory);
const markText = (orc: Orc): string => orc.current ? THIS_TAB : orc.open ? OPEN_ELSEWHERE : "";
const ageText = (orc: Orc, now: number): string => ago(Math.max(0, now - orc.at));
const widest = (texts: string[]): number => texts.reduce((most, text) => Math.max(most, visibleLength(text)), 0);

export function paletteColumns(orcs: Orc[], directory: string, inner: number, now: number): Columns {
  const age = widest(orcs.map(orc => ageText(orc, now)));
  const mark = widest(orcs.map(markText));
  const fixed = 4 + 2 + (mark > 0 ? 2 + mark : 0) + 1 + age;
  const state = Math.min(widest(orcs.map(orc => whereText(orc, directory))), MAX_STATE_COLS, Math.max(0, inner - fixed - MIN_NAME_COLS));
  return { name: Math.max(1, inner - fixed - state), state, mark, age };
}

function orcRow(orc: Orc, selected: boolean, directory: string, columns: Columns, now: number): string {
  const glyph = GLYPHS[orc.state];
  const name = pad(sanitize(orc.name), columns.name);
  const state = paint(orc.state === "idle" || orc.directory !== directory ? pastel.grey : glyph.colour, pad(orc.directory === directory ? stateText(orc) : fitTail(shortFolder(orc.directory), columns.state), columns.state));
  const quiet = (text: string): string => selected ? paint(pastel.grey, text) : dim(text);
  const markShown = pad(markText(orc), columns.mark);
  const mark = columns.mark === 0 ? "" : `  ${orc.current ? light(markShown) : quiet(markShown)}`;
  const age = quiet(ageText(orc, now).padStart(columns.age));
  const body = `${selected ? light("▌") : " "} ${paint(glyph.colour, glyph.mark)} ${selected ? boldText(name) : name}  ${state}${mark} ${age}`;
  const row = pad(body, columns.name + columns.state + (columns.mark > 0 ? columns.mark + 2 : 0) + columns.age + 7);
  if (!selected) return row;
  const marks = selectionMarks();
  return `${marks.on}${row.replaceAll("\x1b[0m", `\x1b[0m${marks.on}`)}${marks.off}`;
}

function windowed(entries: PaletteEntry[], selected: string | null, room: number): PaletteEntry[] {
  const at = Math.max(0, entries.findIndex(entry => entry.kind === "orc" && entry.orc.id === selected));
  const start = Math.max(0, Math.min(at - room + 2, entries.length - room));
  return entries.slice(start, start + room);
}

export const PALETTE_COLS = 80;
export const SEARCH_HINT = "search names, folders, last messages";
const FOOTER_KEYS: [string, string][] = [["enter", "open here"], ["^O", "new tab"], ["^N", "new"], ["^R", "rename"], ["^D", "delete"], ["esc", ""]];

export type PaletteView = { rows: string[]; width: number; cursor: { row: number; col: number } | null };

export function paletteView(palette: Palette, cols: number, rows: number, now: number, note: string | null): PaletteView {
  const width = Math.max(24, Math.min(PALETTE_COLS, cols - 4));
  const inner = width - 2;
  const side = (text: string): string => `${rail("│")}${pad(text, inner)}${rail("│")}`;
  const rule = (left: string, right: string): string => rail(`${left}${"─".repeat(inner)}${right}`);
  const title = ` orcs · ${shortFolder(palette.directory)} `;
  const tag = " recent first ";
  const titleShown = fit(title, Math.max(1, inner - 2 - tag.length));
  const fill = Math.max(0, inner - 1 - visibleLength(titleShown) - tag.length - 1);
  const top = `${rail("┌─")}${boldText(light(titleShown))}${rail("─".repeat(fill))}${dim(tag)}${rail("─┐")}`;
  const typed = palette.input.render(Math.max(1, inner - 4), 1);
  const shownQuery = palette.input.value.length === 0 ? dim(SEARCH_HINT) : typed.rows[0] ?? "";
  const search = side(` ${light("›")} ${shownQuery}`);
  const entries = paletteEntries(palette.orcs, palette.directory, palette.query);
  const selected = paletteSelected(palette);
  const room = Math.max(2, Math.min(15, rows - 10));
  const columns = paletteColumns(paletteOrcs(entries), palette.directory, inner, now);
  const list = entries.length === 0
    ? [side(dim(palette.query.trim().length > 0 ? `   no orc matches "${palette.query.trim()}" · ^N starts a new one` : "   no orcs here yet · ^N starts one"))]
    : windowed(entries, selected?.id ?? null, room).map(entry => entry.kind === "divider"
      ? side(dim(` ── ${entry.text} ${"─".repeat(Math.max(0, inner - 6 - entry.text.length))}`))
      : `${rail("│")}${orcRow(entry.orc, entry.orc.id === selected?.id, palette.directory, columns, now)}${rail("│")}`);
  const keys = FOOTER_KEYS.map(([key, label]) => `${light(key)}${label.length > 0 ? ` ${dim(label)}` : ""}`).join("  ");
  const footer = side(` ${note !== null && note.length > 0 ? paint(pastel.yellow, sanitize(note)) : keys}`);
  return {
    rows: [top, search, rule("├", "┤"), ...list, rule("├", "┤"), footer, rule("└", "┘")],
    width,
    cursor: { row: 1, col: 1 + 3 + (palette.input.value.length === 0 ? 0 : typed.col) },
  };
}

export function paletteOverlay(palette: Palette, cols: number, rows: number, now: number, note: string | null, typing: boolean): screens.ScreenOverlay {
  const view = paletteView(palette, cols, rows, now, note);
  const left = Math.max(0, Math.floor((cols - view.width) / 2));
  const right = Math.max(0, cols - left - view.width);
  const blank = " ".repeat(Math.max(0, cols));
  const box = view.rows.map(row => `${" ".repeat(left)}${row}${" ".repeat(right)}`);
  const top = Math.max(1, Math.min(2, rows - box.length - 2));
  return {
    rows: [blank, ...box, blank],
    top,
    left: 0,
    width: Math.max(cols, view.width),
    cursor: typing && view.cursor !== null ? { row: view.cursor.row + 1, col: view.cursor.col + left } : null,
  };
}

export function waitingLine(orcs: Orc[], current: string, cols: number): string | null {
  const names = orcs.filter(orc => orc.id !== current && orc.state === "waiting").sort(recentFirst).map(orc => sanitize(orc.name));
  if (names.length === 0) return null;
  const shown = names.length <= 3 ? names : [...names.slice(0, 2), `${names.length - 2} others`];
  const list = shown.length === 1 ? boldText(shown[0] ?? "") : `${shown.slice(0, -1).map(boldText).join(", ")} and ${boldText(shown.at(-1) ?? "")}`;
  const line = `${paint(pastel.yellow, "◆")} ${list} ${names.length === 1 ? "is" : "are"} waiting on you · ${light("Ctrl+K")}`;
  return fit(line, cols);
}

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { blockHeader, renderBlock, renderParts } from "../core/blocks";
import type { BlockLine, EventDisplay, Fold, Tone } from "../core/plugins/types";
import { RESULT_MARK, storedView, TOOL_MARK, toolView, type ToolView } from "../core/toolview";
import { clock, phaseText } from "../core/spans";
import type { AgentEvent, BlockEntry, Entry, OpenSpan, SpanKind, ToolCall, ToolOutcome } from "../core/types";
import { z } from "zod";
import { RESET, dim, expandTabs, fit, LINK_CLOSE, linkOpen, noColour, pastel, railMark, renderMarkdown, sanitize, type InlineLinks, type screens, shimmer, swimming, userFill, visibleLength, wordWrap, type TextInput } from "./components";
import { readLoginText, type LoginLine } from "../api/auth/login-text";

type Item = screens.ScreenItem;
type Call = { call: ToolCall; outcome: ToolOutcome | null };
export type Piece = { kind: "text"; text: string } | { kind: "call"; call: Call } | { kind: "user"; text: string } | { kind: "from"; from: string; text: string } | { kind: "note"; text: string } | { kind: "block"; block: BlockEntry };

const InputRecord = z.record(z.string(), z.unknown());
const inputRecord = (input: unknown): Record<string, unknown> => { const parsed = InputRecord.safeParse(input); return parsed.success ? parsed.data : {}; };

const REFERENCE = /^\[orca reference: /;
const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`;
const red = (s: string): string => `\x1b[${pastel.red}m${s}\x1b[0m`;

const blockText = (content: MessageParam["content"]): string => typeof content === "string" ? content
  : content.map(block => block.type === "text" ? block.text : "").filter(text => text.length > 0).join("\n");

export function pieces(entries: Entry[], agents: ReadonlySet<string>): Piece[] {
  const out: Piece[] = [];
  const calls = new Map<string, Call>();
  for (const entry of entries) {
    if (entry.type === "summary") { out.push({ kind: "note", text: "older conversation summarized (rolling memory)" }); continue; }
    if (entry.type === "replies") { for (const m of entry.messages) if (!agents.has(m.from)) out.push({ kind: "from", from: m.from, text: m.text }); continue; }
    if (entry.type === "block") { out.push({ kind: "block", block: entry }); continue; }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      if (typeof message.content === "string") { out.push({ kind: "text", text: message.content }); continue; }
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim().length > 0) out.push({ kind: "text", text: block.text });
        if (block.type === "tool_use") { const call = { call: { id: block.id, name: block.name, input: block.input }, outcome: null }; calls.set(block.id, call); out.push({ kind: "call", call }); }
      }
      continue;
    }
    if (typeof message.content !== "string") for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const call = calls.get(block.tool_use_id);
      if (call !== undefined) call.outcome = { id: block.tool_use_id, ok: block.is_error !== true, text: typeof block.content === "string" ? block.content : (block.content ?? []).map(b => b.type === "text" ? b.text : "[image]").join("\n") };
    }
    for (const m of entry.inbox) {
      if (m.from === "user") out.push({ kind: "user", text: m.text + m.images.map(id => ` [image ${id}]`).join("") });
      else if (!agents.has(m.from)) out.push({ kind: "from", from: m.from, text: m.text });
    }
    if (entry.inbox.length === 0 && typeof message.content === "string" && !REFERENCE.test(message.content) && !message.content.startsWith("Continue the existing request")) {
      const text = blockText(message.content);
      if (text.length > 0) out.push({ kind: "note", text: text.slice(0, 200) });
    }
  }
  return out;
}

const viewOf = (c: Call): ToolView => c.outcome === null ? { ...toolView(c.call.name, c.call.input, { ok: false, text: "" }, c.call.id), summary: "running", failed: false } : toolView(c.call.name, c.call.input, c.outcome, c.call.id);

export function callRows(v: ToolView, cols: number): string[] {
  return [fit(`${v.failed ? red(TOOL_MARK) : TOOL_MARK} ${bold(sanitize(v.tool))}`, cols), dim(fit(`${RESULT_MARK}${sanitize(v.summary)}`, cols))];
}

export function tally(views: ToolView[]): string {
  const counts = new Map<string, number>();
  for (const v of views) { const name = v.tool.split("(")[0] ?? v.tool; counts.set(name, (counts.get(name) ?? 0) + 1); }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ×${n}`).join(", ");
}

export type ViewState = { cols: number; open: Set<string>; folds: Map<string, Fold> };

export const TOOLS_MARK = "⚒";
export const FROM_MARK = "✉";

export const USER_ROWS = 10;

export function userItem(text: string, key: string, state: { cols: number; open: Set<string> }): Item {
  const width = Math.max(10, Math.floor(state.cols * 0.78) - 4);
  const rows = text.split(/\r\n?|\n/).flatMap(line => { const wrapped = wordWrap(sanitize(expandTabs(line)), width); return wrapped.length > 0 ? wrapped : [""]; });
  const more = Math.max(0, rows.length - USER_ROWS);
  const open = more > 0 && state.open.has(key);
  return { kind: "user", key, gap: true, rows: more > 0 && !open ? rows.slice(0, USER_ROWS) : rows, fill: userFill(), open, more };
}

export type CustomBoxes = (block: BlockEntry, width: number) => screens.CustomBox | null;
export type BlockView = { displays: Map<string, EventDisplay<unknown>>; cache: Map<string, string[]> };
export const noCustomBoxes: CustomBoxes = () => null;

const TONES: Record<Tone, string> = { normal: "", good: pastel.green, warn: pastel.yellow, bad: pastel.red, dim: "2" };

export function blockRow(line: BlockLine): string {
  return line.map(s => {
    const codes = [...(s.bold ? ["1"] : []), ...(noColour() && s.tone !== "dim" ? [] : TONES[s.tone].length > 0 ? [TONES[s.tone]] : [])];
    const styled = codes.length > 0 ? `\x1b[${codes.join(";")}m${s.text}\x1b[0m` : s.text;
    return s.link === null ? styled : `${linkOpen(s.link)}${styled}${LINK_CLOSE}`;
  }).join("");
}

export const BLOCK_INSET = 4;

export function blockItem(block: BlockEntry, key: string, cols: number, view: BlockView, custom: CustomBoxes = noCustomBoxes): Item {
  const width = Math.max(6, Math.max(10, cols - 2) - BLOCK_INSET);
  const slot = view.displays.get(block.kind) ?? null;
  const cacheKey = `${block.uuid}:${width}:${slot === null ? "-" : "+"}`;
  const rows = view.cache.get(cacheKey) ?? (block.parts !== null && block.parts.length > 0 ? renderParts(block, width) : renderBlock(block, slot, width)).lines.map(blockRow);
  view.cache.set(cacheKey, rows);
  return { kind: "block", key, gap: true, title: blockHeader(block), rows, custom: custom(block, width) };
}

export const noBlockView = (): BlockView => ({ displays: new Map(), cache: new Map() });

type Solo = Exclude<Piece, { kind: "call" }>;
export type Block = { kind: "piece"; key: string; piece: Solo } | { kind: "calls"; key: string; calls: Call[] };

export function blocks(list: Piece[]): Block[] {
  const out: Block[] = [];
  let run: Call[] = [];
  const flush = (): void => {
    const first = run[0];
    if (first === undefined) return;
    out.push({ kind: "calls", key: `calls-${first.call.id}`, calls: run });
    run = [];
  };
  list.forEach((piece, index) => {
    if (piece.kind === "call") { run.push(piece.call); return; }
    flush();
    out.push({ kind: "piece", key: `p-${index}`, piece });
  });
  flush();
  return out;
}

function callItems(key: string, run: Call[], state: ViewState, width: number): Item[] {
  const views = run.map(viewOf);
  const failed = views.filter(v => v.failed).length;
  const out: Item[] = [{ kind: "fold", key, gap: true, title: `${TOOLS_MARK} ${run.length} tool call${run.length === 1 ? "" : "s"} · ${tally(views)}`, failed: failed > 0 ? ` · ${failed} failed` : "", open: state.open.has(key), rows: views.flatMap(v => callRows(v, width - 2)), opens: null }];
  const groups = new Map<string, { fold: Fold; rows: string[] }>();
  for (const c of run) {
    const fold = state.folds.get(c.call.name);
    if (fold === undefined || c.outcome === null) continue;
    const stored = storedView(c.call.id);
    const found = stored !== undefined && stored.fold.length > 0 ? stored.fold : fold.items(inputRecord(c.call.input), { ok: c.outcome.ok, text: c.outcome.text });
    if (found.length === 0) continue;
    const group = groups.get(c.call.name) ?? { fold, rows: [] };
    group.rows.push(...found);
    groups.set(c.call.name, group);
  }
  for (const [tool, group] of groups) {
    const groupKey = `${key}-${tool}`;
    out.push({ kind: "fold", key: groupKey, gap: false, title: `+ ${group.fold.title(group.rows.length)}`, failed: "", open: state.open.has(groupKey), rows: group.rows.map(r => `● ${sanitize(r)}  open`), opens: group.fold.opens });
  }
  return out;
}

export function blockItems(block: Block, state: ViewState, view: BlockView = noBlockView(), custom: CustomBoxes = noCustomBoxes, links: InlineLinks | null = null): Item[] {
  const width = Math.max(10, state.cols - 2);
  if (block.kind === "calls") return callItems(block.key, block.calls, state, width);
  const { key, piece } = block;
  if (piece.kind === "block") return [blockItem(piece.block, `b-${piece.block.id}`, state.cols, view, custom)];
  if (piece.kind === "user") return [userItem(piece.text, key, state)];
  if (piece.kind === "text") return [{ kind: "rows", key, gap: true, rows: renderMarkdown(piece.text, width, undefined, links) }];
  if (piece.kind === "from") return [{ kind: "fold", key, gap: true, title: `${FROM_MARK} from agent ${piece.from}`, failed: "", open: state.open.has(key), rows: renderMarkdown(piece.text, width - 2, undefined, links), opens: null }];
  return [{ kind: "rows", key, gap: true, rows: [dim(fit(`· ${sanitize(piece.text)}`, width))] }];
}

export function items(list: Piece[], state: ViewState, view: BlockView = noBlockView()): Item[] {
  return blocks(list).flatMap(block => blockItems(block, state, view));
}

const sameCall = (a: Call, b: Call | undefined): boolean => b !== undefined && a.call.id === b.call.id
  && (a.outcome === null ? b.outcome === null : b.outcome !== null && a.outcome.ok === b.outcome.ok && a.outcome.text === b.outcome.text);

function sameBlock(a: Block, b: Block): boolean {
  if (a === b) return true;
  if (a.kind === "calls") return b.kind === "calls" && a.calls.length === b.calls.length && a.calls.every((call, i) => sameCall(call, b.calls[i]));
  if (b.kind === "calls") return false;
  const [x, y] = [a.piece, b.piece];
  if (x.kind === "block" || y.kind === "block") return x.kind === "block" && y.kind === "block" && x.block.uuid === y.block.uuid;
  if (x.kind !== y.kind || x.text !== y.text) return false;
  return x.kind !== "from" || y.kind !== "from" || x.from === y.from;
}

export class ItemCache {
  private cols = 0;
  private folds: Map<string, Fold> | null = null;
  private custom: CustomBoxes = noCustomBoxes;
  private links: InlineLinks | null = null;
  private readonly kept = new Map<string, { block: Block; items: Item[]; open: boolean[]; missed: boolean }>();

  reset(): void { this.kept.clear(); }

  render(list: Block[], state: ViewState, view: BlockView = noBlockView(), custom: CustomBoxes = noCustomBoxes, links: InlineLinks | null = null): Item[] {
    if (state.cols !== this.cols || state.folds !== this.folds || custom !== this.custom || links !== this.links) {
      this.kept.clear();
      this.cols = state.cols;
      this.folds = state.folds;
      this.custom = custom;
      this.links = links;
    }
    const out: Item[] = [];
    for (const block of list) {
      const old = this.kept.get(block.key);
      if (old !== undefined && !old.missed && sameBlock(old.block, block) && old.items.every((item, i) => state.open.has(item.key) === old.open[i])) { out.push(...old.items); continue; }
      const before = links?.misses() ?? 0;
      const made = blockItems(block, state, view, custom, links);
      this.kept.set(block.key, { block, items: made, open: made.map(item => state.open.has(item.key)), missed: (links?.misses() ?? 0) !== before });
      out.push(...made);
    }
    return out;
  }

  prune(list: Block[]): void {
    const keys = new Set(list.map(block => block.key));
    for (const key of this.kept.keys()) if (!keys.has(key)) this.kept.delete(key);
  }
}

export const EARLIER_KEY = "earlier";

export function earlierItem(hidden: number, cols: number): Item {
  return { kind: "rows", key: EARLIER_KEY, gap: false, rows: [dim(fit(`↑ ${hidden} earlier item${hidden === 1 ? "" : "s"} · scroll up to load them`, Math.max(10, cols - 2)))] };
}

const SWIMMING: ReadonlySet<SpanKind> = new Set<SpanKind>(["model", "prep"]);
const WAITING: ReadonlySet<SpanKind> = new Set<SpanKind>(["wait-worker", "wait-inbox", "wait-process"]);

export function tail(events: AgentEvent[], lastDurableText: string, cols: number, now: number, busy: boolean, links: InlineLinks | null = null): string[] {
  let text = "";
  const running = new Map<string, ToolCall>();
  const open = new Map<string, OpenSpan>();
  for (const event of events) {
    if (event.kind === "text") text += event.text;
    if (event.kind === "tool_start") { running.set(event.call.id, event.call); text = ""; }
    if (event.kind === "tool_end") running.delete(event.call.id);
    if (event.kind === "span_start") open.set(event.span.id, event.span);
    if (event.kind === "span_end") open.delete(event.span.id);
  }
  const width = Math.max(10, cols - 2);
  const shown = text.trim().length > 0 && text.trim() !== lastDurableText.trim() ? renderMarkdown(text, width, undefined, links) : [];
  const calls = [...running.values()].map(call => {
    const span = open.get(call.id);
    const elapsed = span === undefined ? "" : ` (${clock(now - Date.parse(span.startedAt))})`;
    return shimmer(fit(`${TOOL_MARK} ${toolView(call.name, call.input, { ok: true, text: "" }, call.id).tool}${elapsed}`, width), now);
  });
  if (!busy) return shown;
  const phase = [...open.values()].filter(span => span.kind !== "tool").at(-1) ?? null;
  const thinking = phase !== null && SWIMMING.has(phase.kind);
  const activity = thinking ? [fit(swimming(clock(now - Date.parse(phase.startedAt)), now), width)]
    : phase !== null && WAITING.has(phase.kind) ? []
    : phase !== null ? [dim(shimmer(fit(phaseText(phase, now), width), now))]
    : calls.length === 0 && shown.length === 0 ? [fit(swimming(null, now), width)] : [];
  return [...shown, ...calls, ...activity];
}

export const errorText = (line: string): string => noColour() ? line : `\x1b[${pastel.red}m${line}\x1b[0m`;

export type Composer = { prompt: string; input: TextInput };
export type ComposerBox = { rows: string[]; row: number; col: number; cursor: boolean; bodyTop: number; bodyLeft: number; bodyRows: number };

const composerPrompt = (prompt: string, cols: number): string => fit(sanitize(prompt), Math.max(0, Math.max(4, cols - 4) - 4));

export function composerWidth(prompt: string, cols: number): number {
  return Math.max(1, Math.max(4, cols - 4) - visibleLength(composerPrompt(prompt, cols)));
}

export function composerRows(c: Composer, counts: string, right: string, cols: number, maxRows: number): ComposerBox {
  const inner = Math.max(4, cols - 4);
  const prompt = composerPrompt(c.prompt, cols);
  const indent = visibleLength(prompt);
  const lay = c.input.render(composerWidth(c.prompt, cols), maxRows);
  const body = lay.rows.map((r, i) => {
    const text = fit((i === 0 ? prompt : " ".repeat(indent)) + r, inner);
    const mark = i === 0 && lay.above ? dim("↑") : i === lay.rows.length - 1 && lay.below ? dim("↓") : " ";
    return `${railMark("│")} ${text}${" ".repeat(Math.max(0, inner - visibleLength(text)))}${mark}${railMark("│")}`;
  });
  const tail = right.length > 0 && visibleLength(counts) + right.length + 3 <= inner ? right : "";
  const status = counts.length > 0 || tail.length > 0 ? fit(counts, inner - (tail.length > 0 ? tail.length + 3 : 0)) : "";
  const gap = " ".repeat(Math.max(0, inner - visibleLength(status) - tail.length));
  const bottom = status.length > 0 || tail.length > 0 ? `${railMark("│")} ${dim(`${status}${gap}${tail}`)} ${railMark("│")}` : railMark(`└${"─".repeat(cols - 2)}┘`);
  return { rows: [railMark(`┌${"─".repeat(cols - 2)}┐`), ...body, bottom], row: 1 + lay.row, col: 2 + indent + lay.col, cursor: lay.cursor, bodyTop: 1, bodyLeft: 2 + indent, bodyRows: body.length };
}

const spaces = (row: string): number => row.length - row.trimStart().length;
const rowHeight = (row: string, cols: number): number => wordWrap(row.trimStart(), cols - spaces(row)).length;
const rowsHeight = (rows: string[], cols: number): number => rows.reduce((sum, row) => sum + rowHeight(row, cols), 0);
export const noticeHeight = (notice: screens.ScreenNotice, cols: number): number => Math.min(notice.max ?? Number.MAX_SAFE_INTEGER, rowsHeight(notice.rows, cols));

function loginPaint({ kind, text }: LoginLine): string {
  switch (kind) {
    case "code": {
      const lit = noColour() ? text : `\x1b[${pastel.lightBlue}m${text}${RESET}`;
      return text.startsWith("http") ? `${linkOpen(text)}${lit}${LINK_CLOSE}` : lit;
    }
    case "note": case "wait": return dim(text);
    case "title": return bold(text);
    case "step": case "blank": return text;
  }
}

export function signInRows(text: string, cols: number, room: number): string[] {
  const all = readLoginText(text);
  const without = (...kinds: LoginLine["kind"][]): LoginLine[] => all.filter(line => !kinds.includes(line.kind));
  const drawn = (lines: LoginLine[]): string[] => lines.filter((line, at) => line.kind !== "blank" || lines[at - 1]?.kind !== "blank")
    .map(line => " ".repeat(line.indent) + loginPaint(line));
  const tries = [all, without("note"), without("note", "blank")].map(drawn);
  return tries.find(rows => rowsHeight(rows, cols) <= room) ?? tries.at(-1) ?? [];
}

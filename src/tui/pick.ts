import type { PickOptions } from "../core/plugins/types";
import type { Key } from "./components";
import { bold, dim, fit, plainText, selectionMarks } from "./components";

export type PickState = { title: string; options: string[]; current: number | null; index: number; digits: boolean; query: string };
export type PickStep = { kind: "move"; state: PickState } | { kind: "done"; index: number | null } | { kind: "ignored" };

const inRange = (n: number | null | undefined, count: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < count;

export function pickStart(title: string, options: string[], opts: PickOptions | undefined): PickState {
  const current = inRange(opts?.current, options.length) ? opts.current : null;
  return { title, options, current, index: current ?? 0, digits: opts?.digits === true, query: "" };
}

const SEARCH_PAGE = 8;

export function pickMatches(options: string[], query: string): number[] {
  const words = query.toLowerCase().split(/\s+/).filter(word => word.length > 0);
  return options.flatMap((option, index) => {
    const text = plainText(option).toLowerCase();
    return words.every(word => text.includes(word)) ? [index] : [];
  });
}

export function pickFilter(state: PickState, query: string): PickState {
  const matches = pickMatches(state.options, query);
  const index = matches.includes(state.index) ? state.index : matches[0] ?? state.index;
  return { ...state, query, index };
}

export function searchKey(state: PickState, key: Key): PickStep {
  const matches = pickMatches(state.options, state.query);
  const at = matches.indexOf(state.index);
  const move = (by: number): PickStep => {
    const index = matches[Math.max(0, Math.min(matches.length - 1, at + by))];
    return { kind: "move", state: index === undefined ? state : { ...state, index } };
  };
  const plain = key.shift !== true && key.alt !== true && key.cmd !== true;
  if (key.name === "escape") return { kind: "done", index: null };
  if (key.name === "enter") return at === -1 ? { kind: "move", state } : { kind: "done", index: state.index };
  if (key.name === "up" || (key.ctrl === true && plain && key.name === "p")) return move(-1);
  if (key.name === "down" || (key.ctrl === true && plain && key.name === "n")) return move(1);
  if (key.name === "pageup") return move(-SEARCH_PAGE);
  if (key.name === "pagedown") return move(SEARCH_PAGE);
  return { kind: "ignored" };
}

export function searchHint(state: PickState): string {
  const found = pickMatches(state.options, state.query).length;
  const filter = state.query.trim().length > 0 ? `   ${found} of ${state.options.length} match${found === 1 ? "" : "es"}` : "";
  return `${state.title}${filter}   ↑↓ enter   esc cancels`;
}

export function pickKey(state: PickState, key: Key): PickStep {
  const last = state.options.length - 1;
  const move = (index: number): PickStep => ({ kind: "move", state: { ...state, index: Math.max(0, Math.min(last, index)) } });
  if (key.name === "escape") return { kind: "done", index: null };
  if (key.name === "enter") return { kind: "done", index: state.options.length === 0 ? null : state.index };
  if (key.name === "up" || (key.name === "char" && key.text === "k")) return move(state.index - 1);
  if (key.name === "down" || (key.name === "char" && key.text === "j")) return move(state.index + 1);
  if (key.name === "home") return move(0);
  if (key.name === "end") return move(last);
  if (state.digits && key.name === "char" && key.text !== undefined && /^[1-9]$/.test(key.text)) {
    const index = Number(key.text) - 1;
    return index <= last ? { kind: "done", index } : { kind: "ignored" };
  }
  return { kind: "ignored" };
}

export function pickHint(state: PickState): string {
  const digits = state.digits && state.options.length > 0 ? ` · 1-${Math.min(9, state.options.length)} picks` : "";
  return `${state.title}   ↑↓ enter${digits}   esc cancels`;
}

const highlight = (s: string): string => { const marks = selectionMarks(); return `\x1b[1m${marks.on}${s}${marks.off}\x1b[0m`; };

export function pickRows(state: PickState, cols: number, max: number): string[] {
  if (state.options.length === 0) return [dim("  no choices")];
  const matches = pickMatches(state.options, state.query);
  const count = matches.length;
  if (count === 0) return [dim("  no matches")];
  const position = Math.max(0, matches.indexOf(state.index));
  const room = Math.max(1, count > max ? max - 1 : max);
  const start = Math.max(0, Math.min(position - room + 1, count - room));
  const marks = state.current !== null;
  const width = String(Math.min(count, 9)).length;
  const rows = matches.slice(start, start + room).map(at => {
    const digit = state.digits ? `${at < 9 ? String(at + 1).padStart(width) : " ".repeat(width)} ` : "";
    const text = `${digit}${marks ? `${at === state.current ? "●" : " "} ` : ""}${plainText(state.options[at] ?? "")}`;
    return at === state.index ? fit(`${bold("❯")} ${highlight(fit(text, Math.max(1, cols - 2)))}`, cols) : fit(`  ${text}`, cols);
  });
  return count > room ? [...rows, dim(`${position + 1} of ${count}`)] : rows;
}

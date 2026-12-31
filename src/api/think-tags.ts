import { z } from "zod";

const OPEN = "<think>";
const CLOSE = "</think>";
const unsentReasoning = z.object({ type: z.literal("thinking"), signature: z.string() });
const chatSignature = z.object({ provider: z.string().min(1).refine(provider => provider !== "codex") });

export type ThinkSplit = { feed: (delta: string) => void; end: () => void; thinking: () => string; text: () => string };
type State = { thinking: string; text: string; pending: string; inside: boolean; opened: boolean; onText: (text: string) => void };

export function chatReasoning(item: unknown): boolean {
  const block = unsentReasoning.safeParse(item);
  if (!block.success) return false;
  try { return chatSignature.safeParse(JSON.parse(block.data.signature)).success; }
  catch { return false; }
}

function heldBack(text: string, tag: string): number {
  for (let size = Math.min(tag.length - 1, text.length); size > 0; size--) if (tag.startsWith(text.slice(-size))) return size;
  return 0;
}

function emit(state: State, part: string): void {
  if (part === "") return;
  if (state.inside) { state.thinking += part; return; }
  state.text += part;
  state.onText(part);
}

function wanted(state: State): string | null {
  if (state.inside) return CLOSE;
  return state.text.trim() === "" ? OPEN : null;
}

function step(state: State, rest: string): string | null {
  const tag = wanted(state);
  const at = tag === null ? -1 : rest.indexOf(tag);
  if (tag === null || (!state.inside && at >= 0 && rest.slice(0, at).trim() !== "")) { emit(state, rest); return null; }
  if (at < 0) {
    const hold = heldBack(rest, tag);
    emit(state, rest.slice(0, rest.length - hold));
    state.pending = rest.slice(rest.length - hold);
    return null;
  }
  emit(state, rest.slice(0, at));
  if (!state.inside && state.thinking !== "") state.thinking += "\n\n";
  state.opened = true;
  state.inside = !state.inside;
  return rest.slice(at + tag.length);
}

function settle(state: State): void {
  emit(state, state.pending);
  state.pending = "";
  const orphan = state.text.indexOf(CLOSE);
  if (state.opened || orphan < 0 || state.text.includes(OPEN)) return;
  state.thinking = state.text.slice(0, orphan);
  state.text = state.text.slice(orphan + CLOSE.length);
}

export function thinkSplit(enabled: boolean, onText: (text: string) => void): ThinkSplit {
  const state: State = { thinking: "", text: "", pending: "", inside: false, opened: false, onText };
  return {
    feed(delta) {
      if (!enabled) { emit(state, delta); return; }
      let rest: string | null = state.pending + delta;
      state.pending = "";
      while (rest !== null) rest = step(state, rest);
    },
    end() { if (enabled) settle(state); },
    thinking: () => state.thinking.trim(),
    text: () => state.thinking.trim() === "" ? state.text : state.text.replace(/^\s+/, ""),
  };
}

import { RGBA, TextAttributes, type TextChunk } from "@opentui/core";
import { z } from "zod";
import { fit, noColour, plainText, RESET } from "../components";
import type { InlineComponent, InlineProps, InlineView } from "./api";
import { asPlugin } from "./faults";
import { late, timed } from "./mount";

export const INLINE_RENDER_MS = 20;
export const INLINE_COLUMNS = 60;

export const STRIKES = 3;
export const STRIKE_MS = 60_000;

export type InlineHandlers = Pick<InlineView, "onClick" | "onHover">;
export type DrawnInline = { ok: true; text: string; handlers: InlineHandlers; ms: number } | { ok: false; error: string; slow: boolean; ms: number };

const isFunction = (value: unknown): boolean => typeof value === "function";
const isChunk = (value: unknown): boolean => typeof value === "object" && value !== null && "__isChunk" in value && "text" in value && typeof value.text === "string";
const View = z.object({
  spans: z.array(z.union([z.string(), z.custom<TextChunk>(isChunk)])),
  onClick: z.custom<NonNullable<InlineView["onClick"]>>(isFunction).nullable().default(null),
  onHover: z.custom<NonNullable<InlineView["onHover"]>>(isFunction).nullable().default(null),
});

const ATTRIBUTES: [number, number][] = [[TextAttributes.BOLD, 1], [TextAttributes.DIM, 2], [TextAttributes.ITALIC, 3], [TextAttributes.UNDERLINE, 4], [TextAttributes.INVERSE, 7], [TextAttributes.STRIKETHROUGH, 9]];

const colourCode = (colour: unknown, base: number): string[] => {
  if (!(colour instanceof RGBA)) return [];
  const [r, g, b] = colour.toInts();
  return [`${String(base)};2;${String(r)};${String(g)};${String(b)}`];
};

function sgr(chunk: TextChunk, colour: boolean): string {
  const attributes = chunk.attributes ?? 0;
  const codes = [
    ...ATTRIBUTES.filter(([bit]) => (attributes & bit) !== 0).map(([, code]) => String(code)),
    ...(colour ? [...colourCode(chunk.fg, 38), ...colourCode(chunk.bg, 48)] : []),
  ];
  return codes.length === 0 ? "" : `\x1b[${codes.join(";")}m`;
}

export function inlineText(spans: (string | TextChunk)[], colour: boolean): string {
  let out = "", used = 0;
  for (const span of spans) {
    const chunk: TextChunk = typeof span === "string" ? { __isChunk: true, text: span } : span;
    const room = INLINE_COLUMNS - used;
    const text = plainText(chunk.text).replaceAll(" ", "\u00a0");
    if (room <= 0 || text === "") continue;
    const shown = Bun.stringWidth(text) > room ? fit(text, room) : text;
    used += Bun.stringWidth(Bun.stripANSI(shown));
    out += `${sgr(chunk, colour)}${shown}${RESET}`;
  }
  return out;
}

export function drawInline(component: InlineComponent, props: InlineProps): DrawnInline {
  const drawn = timed(() => asPlugin(props.plugin.name, () => component(props)));
  if (!drawn.ok) return { ok: false, error: drawn.error, slow: false, ms: drawn.ms };
  if (drawn.ms > INLINE_RENDER_MS) return { ok: false, error: late(drawn.ms, INLINE_RENDER_MS), slow: true, ms: drawn.ms };
  const view = View.safeParse(drawn.value);
  if (!view.success) return { ok: false, error: "did not return an inline view ({ spans, onClick, onHover })", slow: false, ms: drawn.ms };
  const text = inlineText(view.data.spans, !noColour());
  if (text === "") return { ok: false, error: "returned no text", slow: false, ms: drawn.ms };
  return { ok: true, text, handlers: { onClick: view.data.onClick, onHover: view.data.onHover }, ms: drawn.ms };
}

export class Strikes {
  private readonly at = new Map<string, number[]>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  add(slot: string): void { this.at.set(slot, [...this.recent(slot), this.now()]); }

  out(slot: string): boolean { return this.recent(slot).length >= STRIKES; }

  private recent(slot: string): number[] {
    const since = this.now() - STRIKE_MS;
    return (this.at.get(slot) ?? []).filter(at => at > since);
  }
}

import { cells, INLINE_LINK } from "./text";

const ESCAPE = /\x1b\]8;([^;\x07\x1b]*);([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b\[[0-9;:?<>]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
const BARE_URL = /https?:\/\/[^\s<>"'`\x1b]+/g;
export const OPENABLE = /^(?:https?:\/\/|mailto:)\S+$/i;
export const PLUGIN_LINK = /^[a-z][a-z0-9+.-]{1,31}:\S+$/i;

export type LinkSpan = { url: string; start: number; end: number };

type Piece = { kind: "escape"; text: string; link: string | null | undefined; inline: boolean } | { kind: "cell"; text: string; x: number; width: number };

function pieces(row: string): Piece[] {
  const out: Piece[] = [];
  let x = 0, i = 0;
  while (i < row.length) {
    ESCAPE.lastIndex = i;
    const m = row[i] === "\x1b" ? ESCAPE.exec(row) : null;
    if (m !== null) { out.push({ kind: "escape", text: m[0], link: m[2] === undefined ? undefined : m[2] === "" ? null : m[2], inline: m[1] === INLINE_LINK }); i += m[0].length; continue; }
    let j = row.indexOf("\x1b", i + 1);
    if (j === -1) j = row.length;
    for (const c of cells(row, i, j)) { out.push({ kind: "cell", text: c.text, x, width: c.width }); x += c.width; }
    i = j;
  }
  return out;
}

type Open = { url: string; start: number; inline: boolean };

const clickable = (open: Open): boolean => open.inline ? PLUGIN_LINK.test(open.url) : OPENABLE.test(open.url);

function osc8Spans(row: string): LinkSpan[] {
  const spans: LinkSpan[] = [];
  let open: Open | null = null, x = 0;
  const close = (at: Open | null): void => { if (at !== null && x > at.start && clickable(at)) spans.push({ url: at.url, start: at.start, end: x }); };
  for (const piece of pieces(row)) {
    if (piece.kind === "cell") { x = piece.x + piece.width; continue; }
    if (piece.link === undefined) continue;
    close(open);
    open = piece.link === null ? null : { url: piece.link, start: x, inline: piece.inline };
  }
  close(open);
  return spans;
}

function bareSpans(plain: string): LinkSpan[] {
  return [...plain.matchAll(BARE_URL)].map(m => {
    const url = m[0].replace(/[.,;:!?)\]}]+$/, ""), start = Bun.stringWidth(plain.slice(0, m.index));
    return { url, start, end: start + Bun.stringWidth(url) };
  });
}

export function linkSpanAt(row: string, col: number): LinkSpan | undefined {
  const inside = (s: LinkSpan): boolean => col >= s.start && col < s.end;
  return osc8Spans(row).find(inside) ?? bareSpans(Bun.stripANSI(row)).find(inside);
}

export function linkAt(row: string, col: number): string | undefined {
  return linkSpanAt(row, col)?.url;
}

export function underlineSpan(row: string, span: LinkSpan): string {
  let out = "", inside = false;
  for (const piece of pieces(row)) {
    if (piece.kind === "escape") { out += piece.text; if (inside && piece.text.startsWith("\x1b[")) out += "\x1b[4m"; continue; }
    const within = piece.x >= span.start && piece.x < span.end;
    if (within && !inside) { out += "\x1b[4m"; inside = true; }
    if (!within && inside) { out += "\x1b[24m"; inside = false; }
    out += piece.text;
  }
  return inside ? `${out}\x1b[24m` : out;
}

import type { ScreenHeader } from "./screen-view";
import { visibleLength, wordWrap } from "./text";

const SIDES = 4;
const BORDER_ROWS = 1;
const SEPARATOR = " · ";

export const HEADER_GAP = "  ";

export type HeaderPiece = { text: string; style: "name" | "where" | "account" };

type Group = { parts: string[]; style: HeaderPiece["style"] };

function groupLines(parts: readonly string[], width: number): string[] {
  const lines: string[] = [];
  let line: string | null = null;
  for (const part of parts) {
    const joined: string = line === null ? part : line + SEPARATOR + part;
    if (visibleLength(joined) <= width) { line = joined; continue; }
    if (line !== null) lines.push(line);
    const broken = wordWrap(part, width);
    lines.push(...broken.slice(0, -1));
    line = broken.at(-1) ?? "";
  }
  return line === null ? lines : [...lines, line];
}

const rowText = (row: readonly HeaderPiece[]): string => row.map(piece => piece.text).join(HEADER_GAP);

export function headerRows(header: ScreenHeader, cols: number): HeaderPiece[][] {
  const width = Math.max(1, cols - SIDES);
  const groups: Group[] = [
    { parts: [header.name], style: "name" },
    { parts: [header.directory, ...(header.bubble === null ? [] : [header.bubble])], style: "where" },
    { parts: header.account === null ? [] : header.account.split(SEPARATOR), style: "account" },
  ];
  const rows: HeaderPiece[][] = [];
  for (const group of groups) {
    const added = groupLines(group.parts, width).map((text): HeaderPiece => ({ text, style: group.style }));
    const last = rows.at(-1);
    if (last !== undefined && added.length === 1 && visibleLength(rowText([...last, ...added])) <= width) last.push(...added);
    else rows.push(...added.map(piece => [piece]));
  }
  return rows;
}

export const headerHeight = (header: ScreenHeader, cols: number): number => headerRows(header, cols).length + BORDER_ROWS;

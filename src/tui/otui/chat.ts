import { BoxRenderable, RGBA, ScrollBoxRenderable, StyledText, TextAttributes, TextRenderable, type MouseEvent, type RenderContext, type TextChunk } from "@opentui/core";
import { CollapsiblePanelRenderable, CollapsibleRootRenderable, CollapsibleTriggerRenderable } from "@tuiparts/core/collapsible";
import { CODE_ROW, HEADER_GAP, headerHeight, headerRows, type HeaderPiece, linkAt, linkSpanAt, noColour, OPENABLE, type screens, underlineSpan, type LinkSpan } from "../components";
import { applySgr, styledRows } from "./ansi";

type Spot = { row: number; span: LinkSpan };
const sameSpot = (a: Spot | null, b: Spot | null): boolean => a?.row === b?.row && a?.span.start === b?.span.start && a?.span.url === b?.span.url;
const pluginUrl = (spot: Spot | null): string | null => spot === null || OPENABLE.test(spot.span.url) ? null : spot.span.url;

export const COLOURS = {
  light: "#afd7ff",
  mid: "#87afd7",
  dark: "#5f87af",
  text: "#d0d0d0",
  muted: "#949494",
  faint: "#808080",
  surface: "#303030",
  red: "#ffafaf",
  ink: "#1c1c1c",
};

const chunk = (text: string, fg: string, attributes = TextAttributes.NONE, bg: string | null = null): TextChunk => ({
  __isChunk: true,
  text,
  fg: RGBA.fromHex(fg),
  ...(bg === null ? {} : { bg: RGBA.fromHex(bg) }),
  attributes,
});

const styled = (chunks: TextChunk[]): StyledText => new StyledText(chunks);

const HEADER_COLOURS: Record<HeaderPiece["style"], string> = { name: COLOURS.light, where: COLOURS.faint, account: COLOURS.mid };

const headerChunks = (row: HeaderPiece[]): TextChunk[] => row.map((piece, i) =>
  chunk(`${i === 0 ? "" : HEADER_GAP}${piece.text}`, HEADER_COLOURS[piece.style], piece.style === "name" ? TextAttributes.BOLD : TextAttributes.NONE));

const SGR = /^\x1b\[([0-9;:]*)m$/;

export function fillColour(fill: string | null): RGBA | null {
  if (fill === null) return null;
  const match = SGR.exec(fill);
  const params = match === null ? undefined : match[1];
  if (params === undefined) return null;
  return applySgr({ fg: null, bg: null, attributes: TextAttributes.NONE, link: null }, params).bg;
}

export function sourceAt(text: TextRenderable, at: { x: number; y: number }): { row: number; col: number } {
  const line = at.y - text.y, info = text.lineInfo;
  const row = info.lineSources[line];
  if (row === undefined) return { row: line, col: at.x - text.x };
  let col = at.x - text.x;
  for (let i = line - 1; i >= 0 && info.lineSources[i] === row; i--) col += info.lineWidthCols[i] ?? 0;
  return { row, col };
}

export type Segment = { code: boolean; rows: string[] };

export function segments(rows: readonly string[]): Segment[] {
  const out: Segment[] = [];
  for (const row of rows) {
    const code = row.startsWith(CODE_ROW);
    const text = code ? row.slice(CODE_ROW.length) : row;
    const last = out.at(-1);
    if (last !== undefined && last.code === code) last.rows.push(text);
    else out.push({ code, rows: [text] });
  }
  return out;
}

type Built = { item: screens.ScreenItem; node: BoxRenderable };

const sameRows = (a: string[], b: string[]): boolean => a === b || (a.length === b.length && a.every((row, i) => row === b[i]));

function sameItem(a: screens.ScreenItem, b: screens.ScreenItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key || a.gap !== b.gap || !sameRows(a.rows, b.rows)) return false;
  if (a.kind === "user" && b.kind === "user") return a.fill === b.fill && a.open === b.open && a.more === b.more;
  if (a.kind === "block" && b.kind === "block") return a.title === b.title && a.custom?.key === b.custom?.key;
  if (a.kind !== "fold" || b.kind !== "fold") return true;
  return a.title === b.title && a.failed === b.failed && a.open === b.open && a.opens === b.opens;
}

export type ChatEvents = { action: (action: screens.ScreenAction) => void; now: () => number };

export const SCROLL_HOLD_MS = 5000;

export class ChatView {
  readonly root: BoxRenderable;
  private readonly header: BoxRenderable;
  private readonly info: TextRenderable;
  private readonly side: TextRenderable;
  private readonly overlay: TextRenderable;
  private readonly body: ScrollBoxRenderable;
  private readonly tail: BoxRenderable;
  private readonly welcome: BoxRenderable;
  private readonly welcomeArt: TextRenderable;
  private readonly notices: BoxRenderable;
  private noticed: { notice: screens.ScreenNotice; node: BoxRenderable | TextRenderable }[] = [];
  private readonly footer: TextRenderable;
  private footerHeight = 1;
  private built: { key: string; item: Built }[] = [];
  private headerSig = "";
  private pressed: { x: number; y: number } | null = null;
  private scrolledAt = Number.NEGATIVE_INFINITY;
  private tailSig = "";
  private anchors = true;
  private settled = false;

  constructor(private readonly ctx: RenderContext, private readonly events: ChatEvents) {
    this.root = new BoxRenderable(ctx, { flexDirection: "column", width: "100%", height: "100%" });
    this.header = new BoxRenderable(ctx, { border: ["left", "right", "bottom"], borderStyle: "single", borderColor: COLOURS.light, paddingX: 1, flexDirection: "row", flexShrink: 0 });
    this.info = new TextRenderable(ctx, { content: "", flexGrow: 1, flexShrink: 1, wrapMode: "none" });
    this.side = new TextRenderable(ctx, { content: "", flexShrink: 0, wrapMode: "none" });
    this.header.add(this.info);
    this.header.add(this.side);
    this.overlay = new TextRenderable(ctx, { content: "", position: "absolute", left: 0, top: 0, zIndex: 10, wrapMode: "none", selectable: false, visible: false, bg: RGBA.defaultBackground() });
    this.body = new ScrollBoxRenderable(ctx, {
      flexGrow: 1,
      stickyScroll: true,
      stickyStart: "bottom",
      scrollY: true,
      scrollX: false,
      contentOptions: { flexDirection: "column" },
      verticalScrollbarOptions: { visible: false },
    });
    this.body.onMouseScroll = (event: MouseEvent) => {
      this.hold();
      if (event.scroll?.direction === "up") this.nearTop();
    };
    this.tail = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
    this.welcome = new BoxRenderable(ctx, { flexGrow: 1, justifyContent: "center", alignItems: "center", visible: false });
    this.welcomeArt = new TextRenderable(ctx, { content: "", wrapMode: "none", fg: COLOURS.muted });
    this.welcome.add(this.welcomeArt);
    this.notices = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, overflow: "hidden" });
    this.notices.onMouseScroll = (event: MouseEvent) => {
      const direction = event.scroll?.direction;
      if (direction === "up" || direction === "down") this.scroll(direction);
    };
    this.footer = new TextRenderable(ctx, { content: "", wrapMode: "none", flexShrink: 0, selectable: false });
    this.footer.onMouseDown = (event: MouseEvent) => { this.footerMouse("down", event); };
    this.footer.onMouseDrag = (event: MouseEvent) => { this.footerMouse("drag", event); };
    this.footer.onMouseUp = (event: MouseEvent) => { this.footerMouse("up", event); };
    this.footer.onMouseDragEnd = (event: MouseEvent) => { this.footerMouse("up", event); };
    this.footer.onMouseScroll = (event: MouseEvent) => {
      const direction = event.scroll?.direction;
      if (direction === "up" || direction === "down") this.events.action({ kind: "wheel", dir: direction === "up" ? -1 : 1, row: event.y - this.footer.y });
    };
    this.body.add(this.tail);
    this.root.add(this.header);
    this.root.add(this.body);
    this.root.add(this.welcome);
    this.root.add(this.notices);
    this.root.add(this.footer);
    this.root.add(this.overlay);
  }

  show(screen: screens.ChatScreen, cols: number): void {
    this.showHeader(screen.header, cols);
    this.showOverlay(screen.overlay);
    this.showItems(screen.items, screen.tail);
    const empty = screen.items.length === 0 && screen.tail.length === 0 && screen.welcome.length > 0;
    this.welcome.visible = empty;
    this.body.visible = !empty;
    this.welcomeArt.content = styledRows(screen.welcome);
    this.footer.content = styledRows(screen.footer);
    this.footerHeight = Math.max(1, screen.footer.length);
    this.footer.height = this.footerHeight;
    const margin = this.ctx.height >= 8 ? 1 : 0;
    this.body.marginBottom = margin;
    if (screen.header !== null) this.header.height = Math.min(headerHeight(screen.header, cols), Math.max(2, this.ctx.height - this.footerHeight - margin - 1));
    const above = screen.header === null ? 0 : headerHeight(screen.header, cols);
    this.showNotices(screen.notices, Math.max(1, this.ctx.height - this.footerHeight - above - 1));
    this.nearTop();
  }

  private noticeNode(rows: string[]): BoxRenderable | TextRenderable {
    if (rows.every(row => row.length > 0 && !row.startsWith(" "))) return this.text(rows, "word");
    const box = new BoxRenderable(this.ctx, { flexDirection: "column", overflow: "hidden" });
    for (const row of rows) box.add(this.indented(row));
    return box;
  }

  private indented(row: string): BoxRenderable {
    if (row.length === 0) return new BoxRenderable(this.ctx, { height: 1, flexShrink: 0 });
    const line = new BoxRenderable(this.ctx, { flexShrink: 0, paddingLeft: row.length - row.trimStart().length });
    const text = this.text([row.trimStart()], "word");
    line.onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.target !== line) return;
      this.ctx.startSelection(text, text.x, event.y);
      event.preventDefault();
    };
    line.add(text);
    return line;
  }

  private showNotices(next: screens.ScreenNotice[], maxRows: number): void {
    this.notices.maxHeight = maxRows;
    const kept = this.noticed.filter(({ notice }) => next.some(n => n.key === notice.key && n.max === notice.max && sameRows(n.rows, notice.rows)));
    for (const old of this.noticed) if (!kept.includes(old)) old.node.destroyRecursively();
    this.noticed = next.map((notice, index) => {
      const same = kept.find(old => old.notice.key === notice.key);
      if (same !== undefined) return same;
      const node = this.noticeNode(notice.rows);
      node.flexShrink = notice.max === null ? 1 : 0;
      if (notice.max === null) node.minHeight = 1;
      else node.maxHeight = notice.max;
      this.notices.add(node, index);
      return { notice, node };
    });
  }

  private footerMouse(phase: "down" | "drag" | "up", event: MouseEvent): void {
    if (event.button !== 0) return;
    this.events.action({ kind: "input", phase, row: event.y - this.footer.y, col: event.x - this.footer.x });
  }

  footerRows(): number {
    return this.footerHeight;
  }

  scroll(by: "up" | "down" | "page-up" | "page-down" | "home" | "end"): void {
    const page = Math.max(1, this.body.height - 1);
    if (by === "end") { this.scrolledAt = Number.NEGATIVE_INFINITY; this.body.stickyScroll = true; } else this.hold();
    if (by === "home") {
      this.anchors = false;
      this.events.action({ kind: "earlier", all: true });
      this.anchors = true;
      this.body.scrollTo(0);
    } else if (by === "end") this.body.scrollTo(this.body.scrollHeight);
    else this.body.scrollBy(by === "up" ? -1 : by === "down" ? 1 : by === "page-up" ? -page : page);
    if (by === "up" || by === "page-up") this.nearTop();
  }

  private nearTop(): void {
    if (this.settled && this.body.scrollTop <= this.body.height) this.events.action({ kind: "earlier", all: false });
  }

  private hold(): void {
    this.scrolledAt = this.events.now();
    this.body.stickyScroll = false;
  }

  private showHeader(header: screens.ScreenHeader | null, cols: number): void {
    this.header.visible = header !== null;
    if (header === null) return;
    const sig = JSON.stringify([header, cols]);
    if (sig === this.headerSig) return;
    this.headerSig = sig;
    const rows = headerRows(header, cols);
    const [first] = rows;
    const account = rows.length === 1 ? first?.find(piece => piece.style === "account") : undefined;
    const info = account === undefined ? rows : rows.map(row => row.filter(piece => piece !== account));
    this.info.content = styled(info.flatMap((row, i) => [...(i === 0 ? [] : [chunk("\n", COLOURS.faint)]), ...headerChunks(row)]));
    this.side.visible = account !== undefined;
    this.side.content = styled(account === undefined ? [] : [chunk(HEADER_GAP, COLOURS.mid), ...headerChunks([account])]);
  }

  private showOverlay(overlay: screens.ScreenOverlay | null): void {
    this.overlay.visible = overlay !== null;
    if (overlay === null) return;
    this.overlay.content = styledRows(overlay.rows);
    this.overlay.left = overlay.left;
    this.overlay.top = overlay.top;
    this.overlay.width = overlay.width;
    this.overlay.height = overlay.rows.length;
  }

  private showItems(items: screens.ScreenItem[], tail: string[]): void {
    const next: { key: string; item: Built }[] = [];
    const previous = new Map(this.built.map(entry => [entry.key, entry.item]));
    const kept = new Set<Built>();
    for (const item of items) {
      const old = previous.get(item.key);
      if (old !== undefined && sameItem(old.item, item)) { next.push({ key: item.key, item: old }); kept.add(old); previous.delete(item.key); continue; }
      next.push({ key: item.key, item: { item, node: this.build(item) } });
    }
    for (const stale of previous.values()) stale.node.destroyRecursively();
    const same = next.length === this.built.length && next.every((entry, i) => this.built[i]?.item === entry.item);
    if (!same) {
      const release = this.place(next, kept);
      this.settled = false;
      this.body.afterLayout(() => { release(); this.settled = true; });
    }
    this.built = next;
    const tailSig = tail.join("\n");
    if ((!same || tailSig !== this.tailSig) && !this.body.stickyScroll && this.events.now() - this.scrolledAt >= SCROLL_HOLD_MS) {
      this.body.stickyScroll = true;
      this.body.scrollTo(Number.MAX_SAFE_INTEGER);
    }
    if (tailSig !== this.tailSig || this.tail.getChildren().length === 0) {
      for (const child of this.tail.getChildren()) child.destroyRecursively();
      this.tail.add(this.rows(tail));
    }
    this.tailSig = tailSig;
    this.tail.visible = tail.length > 0;
  }

  private place(next: { key: string; item: Built }[], kept: Set<Built>): () => void {
    const before = this.built.map(entry => entry.item).filter(built => kept.has(built));
    const after = next.map(entry => entry.item).filter(built => kept.has(built));
    if (!before.every((built, i) => built === after[i])) {
      for (const child of this.body.getChildren()) if (child !== this.tail) this.body.remove(child);
      for (const entry of next) this.body.insertBefore(entry.item.node, this.tail);
      return () => {};
    }
    const first = after[0];
    const pushed = first !== undefined && next.findIndex(entry => entry.item === first) > this.built.findIndex(entry => entry.item === first);
    const release = pushed && this.anchors ? this.body.anchor(first.node) : () => {};
    let following: BoxRenderable = this.tail;
    for (const entry of next.toReversed()) {
      if (!kept.has(entry.item)) this.body.insertBefore(entry.item.node, following);
      following = entry.item.node;
    }
    return release;
  }

  private build(item: screens.ScreenItem): BoxRenderable {
    const box = new BoxRenderable(this.ctx, { flexDirection: "column", marginTop: item.gap ? 1 : 0, flexShrink: 0 });
    if (item.kind === "rows") box.add(this.rows(item.rows));
    else if (item.kind === "user") box.add(this.user(item));
    else if (item.kind === "block") box.add(this.block(item));
    else box.add(this.fold(item));
    return box;
  }

  private rows(rows: string[]): BoxRenderable | TextRenderable {
    const parts = segments(rows);
    const first = parts[0];
    if (parts.length === 1 && first !== undefined && !first.code) return this.text(first.rows);
    const box = new BoxRenderable(this.ctx, { flexDirection: "column", flexShrink: 0 });
    for (const part of parts) box.add(part.code ? this.code(part.rows) : this.text(part.rows));
    return box;
  }

  private code(rows: string[]): BoxRenderable {
    const bar = new BoxRenderable(this.ctx, { border: ["left"], borderStyle: "single", borderColor: noColour() ? COLOURS.text : COLOURS.dark, paddingLeft: 1, flexShrink: 0 });
    const text = this.text(rows);
    bar.onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.target !== bar) return;
      this.ctx.startSelection(text, text.x, event.y);
      event.preventDefault();
    };
    bar.add(text);
    return bar;
  }

  private hoverPlugin(spot: Spot | null): void {
    const url = pluginUrl(spot);
    if (url !== null) this.events.action({ kind: "hover", url });
  }

  private text(rows: string[], wrapMode: "char" | "word" = "char"): TextRenderable {
    const text = new TextRenderable(this.ctx, { content: styledRows(rows), wrapMode, selectable: true });
    let hovered: Spot | null = null;
    const hover = (next: Spot | null): void => {
      if (sameSpot(next, hovered)) return;
      hovered = next;
      this.hoverPlugin(next);
      text.content = styledRows(next === null ? rows : rows.map((row, i) => i === next.row ? underlineSpan(row, next.span) : row));
    };
    text.onMouseMove = (event: MouseEvent) => {
      const at = sourceAt(text, event);
      const row = rows[at.row];
      const span = row === undefined ? undefined : linkSpanAt(row, at.col);
      hover(span === undefined ? null : { row: at.row, span });
    };
    text.onMouseOut = () => { hover(null); };
    text.onMouseDown = (event: MouseEvent) => { this.pressed = { x: event.x, y: event.y }; };
    text.onMouseUp = (event: MouseEvent) => { this.click(event, () => {
      const at = sourceAt(text, event);
      const row = rows[at.row];
      if (row === undefined) return;
      const url = linkAt(row, at.col);
      if (url !== undefined) this.events.action({ kind: "link", url });
    }); };
    return text;
  }

  private user(item: Extract<screens.ScreenItem, { kind: "user" }>): BoxRenderable {
    const line = new BoxRenderable(this.ctx, { flexDirection: "row", justifyContent: "flex-end", marginY: 1, flexShrink: 0 });
    const block = new BoxRenderable(this.ctx, { backgroundColor: fillColour(item.fill) ?? COLOURS.surface, paddingX: 2, paddingY: 1, width: "78%", flexShrink: 0 });
    block.add(new TextRenderable(this.ctx, { content: item.rows.join("\n"), fg: COLOURS.text, wrapMode: "word", selectable: true }));
    if (item.more > 0) {
      const label = item.open ? "▾ show less" : `▸ ${item.more} more line${item.more === 1 ? "" : "s"}`;
      const toggle = new TextRenderable(this.ctx, { content: styled([chunk(label, COLOURS.muted)]), wrapMode: "none" });
      toggle.onMouseDown = (event: MouseEvent) => { this.pressed = { x: event.x, y: event.y }; };
      toggle.onMouseUp = (event: MouseEvent) => { this.click(event, () => { this.hold(); this.events.action({ kind: "toggle", key: item.key }); }); };
      block.add(toggle);
    }
    line.add(block);
    return line;
  }

  private block(item: Extract<screens.ScreenItem, { kind: "block" }>): BoxRenderable {
    const frame = new BoxRenderable(this.ctx, { border: true, borderStyle: "single", borderColor: COLOURS.dark, title: ` ${item.title} `, titleColor: COLOURS.mid, titleAlignment: "left",
      paddingX: 1, flexDirection: "column", flexShrink: 0, marginRight: 1 });
    const drawn = item.custom === null ? null : item.custom.mount(this.ctx);
    frame.add(drawn ?? this.rows(item.rows));
    return frame;
  }

  private fold(item: Extract<screens.ScreenItem, { kind: "fold" }>): CollapsibleRootRenderable {
    const root = new CollapsibleRootRenderable(this.ctx, { flexDirection: "column", open: item.open, onOpenChange: () => { this.hold(); this.events.action({ kind: "toggle", key: item.key }); } });
    const head = new BoxRenderable(this.ctx, { flexDirection: "row" });
    const trigger = new CollapsibleTriggerRenderable(this.ctx, { store: root.store, flexDirection: "row" });
    trigger.add(new TextRenderable(this.ctx, { content: styled([chunk(item.open ? "▾ " : "▸ ", COLOURS.faint), chunk(item.title, COLOURS.muted)]), wrapMode: "none" }));
    head.add(trigger);
    if (item.failed.length > 0) head.add(new TextRenderable(this.ctx, { content: styled([chunk(item.failed, COLOURS.red)]), wrapMode: "none" }));
    root.add(head);
    const panel = new CollapsiblePanelRenderable(this.ctx, { store: root.store, flexDirection: "column", paddingLeft: 2 });
    const opens = item.opens;
    if (opens === null) panel.add(this.rows(item.rows));
    else item.rows.forEach((row, index) => { panel.add(this.opener(row, opens, index)); });
    root.add(panel);
    return root;
  }

  private opener(row: string, tab: screens.OpenTab, index: number): TextRenderable {
    const text = new TextRenderable(this.ctx, { content: styledRows([row]), wrapMode: "none", selectable: true });
    text.onMouseDown = (event: MouseEvent) => { this.pressed = { x: event.x, y: event.y }; };
    text.onMouseUp = (event: MouseEvent) => { this.click(event, () => { this.events.action({ kind: "open", tab, index }); }); };
    return text;
  }

  private click(event: MouseEvent, then: () => void): void {
    const down = this.pressed;
    this.pressed = null;
    if (down !== null && down.x === event.x && down.y === event.y) then();
  }
}

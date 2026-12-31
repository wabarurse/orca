import { bold, BoxRenderable, fg, StyledText, TextRenderable, underline, type BoxComponent, type Components, type InlineComponent, type Row, type TabComponent, type TextChunk, type Theme, type UiKey } from "orca/ui";
import type { ExampleHostContract } from "./contract";

const GOAL = 10;

const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - text.length));

function meter(done: number, total: number, width: number, theme: Theme): TextChunk[] {
  const cells = Math.max(4, Math.min(30, width));
  const filled = total <= 0 ? 0 : Math.round(Math.min(1, done / total) * cells);
  return [fg(theme.tones.good)("█".repeat(filled)), fg(theme.faint)("░".repeat(cells - filled)), fg(theme.muted)(` ${String(done)}/${String(total)}`)];
}

type Noted = ExampleHostContract["sends"]["example-host/noted"]["payload"];

const noted: BoxComponent<Noted> = ({ ctx, data, width, theme }) => {
  const box = new BoxRenderable(ctx, { flexDirection: "column", width });
  const columns = [["id", data.id], ["by", data.by], ["total", String(data.total)]];
  const widths = columns.map(([head, value]) => Math.max(head?.length ?? 0, value?.length ?? 0));
  box.add(new TextRenderable(ctx, { content: new StyledText([bold(fg(theme.accent)(`◆ ${data.text}`))]), wrapMode: "word" }));
  box.add(new TextRenderable(ctx, { content: new StyledText([fg(theme.muted)(columns.map(([head], i) => pad(head ?? "", widths[i] ?? 0)).join("  "))]) }));
  box.add(new TextRenderable(ctx, { content: new StyledText([fg(theme.text)(columns.map(([, value], i) => pad(value ?? "", widths[i] ?? 0)).join("  "))]) }));
  box.add(new TextRenderable(ctx, { content: new StyledText([fg(theme.muted)("goal "), ...meter(data.total, GOAL, width - 12, theme)]) }));
  return box;
};

const stepOf = (key: UiKey): number => key.name === "down" || key.text === "j" ? 1 : key.name === "up" || key.text === "k" ? -1 : 0;

function listLines(state: { rows: Row[]; index: number; error: string | null }, theme: Theme): TextChunk[] {
  if (state.error !== null) return [fg(theme.tones.bad)(state.error)];
  if (state.rows.length === 0) return [fg(theme.muted)("no notes yet")];
  return state.rows.flatMap((row, i) => [fg(i === state.index ? theme.accent : theme.text)(`${i === state.index ? "▶" : " "} ${pad(row.id, 4)} ${row.name}`), fg(theme.faint)(`  ${row.status}\n`)]);
}

const board: TabComponent = ({ ctx, width, height, theme, actions }) => {
  const state: { rows: Row[]; index: number; error: string | null } = { rows: [], index: 0, error: null };
  const root = new BoxRenderable(ctx, { flexDirection: "column", width, height, paddingX: 1 });
  const title = new TextRenderable(ctx, { content: "" });
  const list = new TextRenderable(ctx, { content: "", flexGrow: 1 });
  root.add(title);
  root.add(list);
  list.onMouseDown = event => {
    const at = event.y - list.y - 1;
    if (at >= 0 && at < state.rows.length) { state.index = at; paint(); }
  };
  const paint = (): void => {
    title.content = new StyledText([bold(fg(theme.accent)(`notes board · ${String(state.rows.length)} of ${String(GOAL)}  `)), ...meter(state.rows.length, GOAL, 20, theme)]);
    list.content = new StyledText([fg(theme.text)("\n"), ...listLines(state, theme)]);
    ctx.requestRender();
  };
  const load = (): void => {
    actions.rows("notes").then(rows => {
      if (rows.ok) { state.rows = rows.data; state.error = null; } else state.error = rows.error;
      state.index = Math.max(0, Math.min(state.index, state.rows.length - 1));
      paint();
    }, (error: unknown) => { state.error = String(error); paint(); });
  };
  paint();
  load();
  return {
    node: root,
    hint: "j/k or click move · d drop",
    key: key => {
      const step = stepOf(key);
      if (step !== 0) { state.index = Math.max(0, Math.min(state.rows.length - 1, state.index + step)); paint(); return true; }
      const row = state.rows[state.index];
      if (key.text !== "d" || row === undefined) return false;
      actions.command("drop", row.id).then(load, load);
      return true;
    },
    resize: (w, h) => { root.width = w; root.height = h; paint(); },
    refresh: load,
    dispose: null,
  };
};

const note: InlineComponent = ({ label, target, theme }) => ({
  spans: [fg(theme.accent)("◆ "), underline(fg(theme.text)(label))],
  onClick: actions => {
    actions.tool("note", { action: "list" }).then(listed => {
      const line = listed.ok ? listed.data.split("\n").find(row => row.startsWith(`${target}: `)) : undefined;
      actions.note(line ?? `no note ${target}`);
    }, (error: unknown) => { actions.note(String(error)); });
  },
  onHover: hint => { hint(`click to show note ${target}`); },
});

export const components: Components<ExampleHostContract> = { boxes: { "example-host/noted": noted }, tabs: { board }, inline: { note } };

import { describe, expect, test } from "bun:test";
import { selectionMarks, TextInput } from "./components";
import { newTabCommand, openInNewTab } from "./new-tab";
import { ago, OTHER_FOLDERS, orcState, paletteAction, paletteEntries, paletteFilter, paletteMove, paletteOverlay, paletteRefresh, paletteSelected, paletteView, shortFolder, stateText, waitingLine, type Orc, type Palette } from "./orcs";

const NOW = Date.UTC(2026, 11, 17, 12);
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;

const orc = (id: string, name: string, directory: string, minutesAgo: number, more: Partial<Pick<Orc, "state" | "agents" | "questions" | "last" | "current" | "open" | "bubble">> = {}): Orc => ({
  id, name, directory, bubble: more.bubble ?? null, state: more.state ?? "idle", agents: more.agents ?? 0, questions: more.questions ?? 0,
  at: NOW - minutesAgo * MINUTE, last: more.last ?? "", current: more.current ?? false, open: more.open ?? false,
});

const HERE = "/work/orca", THERE = "/work/phoebe";
const ORCS = [
  orc("c-00000001", "orca", HERE, 0, { state: "running", agents: 2, current: true }),
  orc("c-00000002", "rex-runner", HERE, 300),
  orc("c-00000003", "orca-plugins", HERE, 4, { state: "waiting", questions: 1 }),
  orc("c-00000004", "slow-queries", THERE, 1, { last: "the orca plugin index is slow" }),
  orc("c-00000005", "delete-chat-feedback", HERE, 22, { state: "waiting", questions: 2 }),
];

const names = (list: ReturnType<typeof paletteEntries>): string[] => list.map(entry => entry.kind === "orc" ? entry.orc.name : `-- ${entry.text}`);
const palette = (query: string): Palette => ({ input: new TextInput({ multiline: false }, query), orcs: ORCS, directory: HERE, index: 0, query });

describe("the orcs palette", () => {
  test("with no query it lists this folder's orcs only, most recent first", () => {
    expect(names(paletteEntries(ORCS, HERE, ""))).toEqual(["orca", "orca-plugins", "delete-chat-feedback", "rex-runner"]);
  });

  test("typing searches names, folders and last messages in every folder; other folders come after their divider", () => {
    expect(names(paletteEntries(ORCS, HERE, "orca"))).toEqual(["orca", "orca-plugins", `-- ${OTHER_FOLDERS}`, "slow-queries"]);
    expect(names(paletteEntries(ORCS, HERE, "phoebe"))).toEqual([`-- ${OTHER_FOLDERS}`, "slow-queries"]);
    expect(names(paletteEntries(ORCS, HERE, "RUNNER"))).toEqual(["rex-runner"]);
    expect(names(paletteEntries(ORCS, HERE, "plugin slow"))).toEqual([`-- ${OTHER_FOLDERS}`, "slow-queries"]);
    expect(names(paletteEntries(ORCS, HERE, "c-00000005"))).toEqual(["delete-chat-feedback"]);
    expect(paletteEntries(ORCS, HERE, "nothing like it")).toEqual([]);
  });

  test("↑↓ move over orcs only, skipping the divider and stopping at the ends; a new query starts at the top", () => {
    const start = palette("orca");
    expect(paletteSelected(start)?.name).toBe("orca");
    const down = paletteMove(paletteMove(start, 1), 1);
    expect(paletteSelected(down)?.name).toBe("slow-queries");
    expect(paletteSelected(paletteMove(down, 5))?.name).toBe("slow-queries");
    expect(paletteSelected(paletteMove(down, -9))?.name).toBe("orca");
    expect(paletteSelected(paletteFilter(down, "rex"))?.name).toBe("rex-runner");
  });

  test("a refresh keeps the selected orc selected even when the order changes", () => {
    const on = paletteMove(palette(""), 2);
    expect(paletteSelected(on)?.name).toBe("delete-chat-feedback");
    const moved = ORCS.map(o => o.name === "delete-chat-feedback" ? { ...o, at: NOW } : o);
    expect(paletteSelected(paletteRefresh(on, moved))?.name).toBe("delete-chat-feedback");
    expect(paletteSelected(paletteRefresh(on, ORCS.filter(o => o.name !== "delete-chat-feedback")))?.name).toBe("rex-runner");
  });

  test("its keys: Enter opens here, Ctrl+O a new tab, Ctrl+N new, Ctrl+R rename, Ctrl+D delete, Esc or Ctrl+K close; anything else is typed", () => {
    expect(paletteAction({ name: "enter" })).toEqual({ kind: "open" });
    expect(paletteAction({ name: "o", ctrl: true })).toEqual({ kind: "tab" });
    expect(paletteAction({ name: "n", ctrl: true })).toEqual({ kind: "new" });
    expect(paletteAction({ name: "r", ctrl: true })).toEqual({ kind: "rename" });
    expect(paletteAction({ name: "d", ctrl: true })).toEqual({ kind: "delete" });
    expect(paletteAction({ name: "escape" })).toEqual({ kind: "close" });
    expect(paletteAction({ name: "k", ctrl: true })).toEqual({ kind: "close" });
    expect(paletteAction({ name: "up" })).toEqual({ kind: "move", by: -1 });
    expect(paletteAction({ name: "down" })).toEqual({ kind: "move", by: 1 });
    expect(paletteAction({ name: "char", text: "o" })).toEqual({ kind: "type" });
    expect(paletteAction({ name: "o", ctrl: true, shift: true })).toEqual({ kind: "type" });
    expect(paletteAction({ name: "backspace" })).toEqual({ kind: "type" });
  });

  test("it draws a box titled with the folder: a state dot, name, state, this tab marker and age per row, and the keys at the bottom", () => {
    const view = paletteView(palette(""), 100, 30, NOW, null);
    const rows = view.rows.map(row => Bun.stripANSI(row));
    expect(view.width).toBe(80);
    expect(rows.every(row => Bun.stringWidth(row) === 80)).toBe(true);
    expect(rows[0]).toContain(`orcs · ${HERE}`);
    expect(rows[0]).toContain("recent first");
    expect(rows[1]).toContain("search names, folders, last messages");
    expect(rows[3]).toMatch(/▌ ● orca\s+2 agents running\s+this tab\s+now│$/);
    expect(rows[4]).toMatch(/◆ orca-plugins\s+waiting on you\s+4m│$/);
    expect(rows[5]).toMatch(/◆ delete-chat-feedback\s+2 questions for you\s+22m│$/);
    expect(rows[6]).toMatch(/○ rex-runner\s+idle\s+5h│$/);
    expect(rows.at(-2)).toContain("enter open here  ^O new tab  ^N new  ^R rename  ^D delete  esc");
    expect(view.cursor).toEqual({ row: 1, col: 4 });
  });

  test("an idle orc's age shows once, in the age column, not again in its state", () => {
    const row = Bun.stripANSI(paletteView(palette(""), 100, 30, NOW, null).rows[6] ?? "");
    expect(row.match(/5h/g)?.length).toBe(1);
  });

  test("the selected row is highlighted to its last cell, the age included, with nothing dimmed inside it", () => {
    const row = paletteView(palette(""), 100, 30, NOW, null).rows[3] ?? "";
    const marks = selectionMarks();
    const inside = row.slice(row.indexOf(marks.on), row.lastIndexOf(marks.off));
    expect(Bun.stripANSI(inside)).toMatch(/▌ ● orca .* now$/);
    expect(inside).not.toContain("\x1b[2m");
    expect(inside.split("\x1b[0m").slice(1).every(part => part.startsWith(marks.on))).toBe(true);
  });

  test("the name column takes the room the other columns leave; only what does not fit is cut", () => {
    const long = "migrate the settings page from legacy forms";
    const orcs = [orc("c-00000009", long, HERE, 90), orc("c-00000008", "short", HERE, 5, { current: true })];
    const rows = paletteView({ ...palette(""), orcs }, 100, 30, NOW, null).rows.map(row => Bun.stripANSI(row));
    expect(rows.find(row => row.includes("migrate"))).toMatch(new RegExp(`○ ${long}\\s+idle\\s+1h│$`));
    const longer = `${long} and every other page we still have in the old admin`;
    const cut = paletteView({ ...palette(""), orcs: [orc("c-00000009", longer, HERE, 90)] }, 100, 30, NOW, null).rows.map(row => Bun.stripANSI(row));
    const shown = cut.find(row => row.includes("migrate")) ?? "";
    expect(shown).toContain("…  idle");
    expect(Bun.stringWidth(shown)).toBe(80);
    expect(shown.indexOf("…")).toBeGreaterThan(60);
  });

  test("a long folder of another folder's orc is cut from the left and never squeezes the names", () => {
    const far = "/private/var/folders/x7/abcdefghijklmnopqrstuvwxyz/T/tmp.AbCdEfGh/orca-tui-palette-other-QwErTy";
    const orcs = [orc("c-00000011", "older", HERE, 3, { last: "migration" }), orc("c-00000012", "faraway", far, 9, { last: "migration" })];
    const rows = paletteView({ ...palette("migration"), orcs }, 100, 30, NOW, null).rows.map(row => Bun.stripANSI(row));
    const row = rows.find(shown => shown.includes("faraway")) ?? "";
    expect(row).toMatch(/○ faraway\s+…[^\s]*palette-other-QwErTy\s+9m│$/);
    expect(Bun.stringWidth(row)).toBe(80);
  });

  test("the overlay covers every cell of its rows, across the whole width, with the box centered", () => {
    const overlay = paletteOverlay(palette(""), 100, 30, NOW, null, true);
    expect(overlay.left).toBe(0);
    expect(overlay.width).toBe(100);
    expect(overlay.rows.every(row => Bun.stringWidth(row) === 100)).toBe(true);
    expect(Bun.stripANSI(overlay.rows[1] ?? "").indexOf("┌")).toBe(10);
    expect(overlay.cursor).toEqual({ row: 2, col: 14 });
    expect(paletteOverlay(palette(""), 100, 30, NOW, null, false).cursor).toBeNull();
  });

  test("a search shows other folders' orcs under a divider with their folder instead of their state, and a note replaces the keys", () => {
    const rows = paletteView(palette("orca"), 100, 30, NOW, "delete orca? y/n").rows.map(row => Bun.stripANSI(row));
    expect(rows.some(row => row.includes(`── ${OTHER_FOLDERS} ──`))).toBe(true);
    expect(rows.find(row => row.includes("slow-queries"))).toContain(THERE);
    expect(rows.at(-2)).toContain("delete orca? y/n");
    expect(Bun.stripANSI(paletteView(palette("zzz"), 100, 30, NOW, null).rows[3] ?? "")).toContain(`no orc matches "zzz" · ^N starts a new one`);
  });
});

describe("an orc's state", () => {
  test("questions wait on you first, then a turn or live agents run, then a reply newer than the last time a TUI showed it waits; else idle", () => {
    expect(orcState({ busy: true, agents: 1, questions: 1, at: 5, seen: 9 })).toBe("waiting");
    expect(orcState({ busy: true, agents: 0, questions: 0, at: 9, seen: 5 })).toBe("running");
    expect(orcState({ busy: false, agents: 2, questions: 0, at: 9, seen: 5 })).toBe("running");
    expect(orcState({ busy: false, agents: 0, questions: 0, at: 9, seen: 5 })).toBe("waiting");
    expect(orcState({ busy: false, agents: 0, questions: 0, at: 5, seen: 9 })).toBe("idle");
    expect(orcState({ busy: false, agents: 0, questions: 0, at: 9, seen: null })).toBe("idle");
  });

  test("its text and age", () => {
    expect(stateText(orc("c-1", "a", HERE, 0, { state: "running", agents: 1 }))).toBe("1 agent running");
    expect(stateText(orc("c-1", "a", HERE, 0, { state: "running" }))).toBe("working");
    expect(stateText(orc("c-1", "a", HERE, 0, { state: "waiting" }))).toBe("waiting on you");
    expect(stateText(orc("c-1", "a", HERE, 0, { state: "waiting", questions: 3 }))).toBe("3 questions for you");
    expect(stateText(orc("c-1", "a", HERE, 3 * 24 * 60 + 5))).toBe("idle");
    expect([ago(10_000), ago(5 * MINUTE), ago(3 * 60 * MINUTE), ago(9 * DAY)]).toEqual(["now", "5m", "3h", "9d"]);
    expect(shortFolder("/Users/me/Documents/orca", "/Users/me")).toBe("~/Documents/orca");
    expect(shortFolder("/Users/meow/x", "/Users/me")).toBe("/Users/meow/x");
  });
});

describe("the waiting line above the composer", () => {
  const plain = (line: string | null): string | null => line === null ? null : Bun.stripANSI(line);

  test("it names the other orcs that wait on you, most recent first, and points at Ctrl+K", () => {
    expect(plain(waitingLine(ORCS, "c-00000001", 120))).toBe("◆ orca-plugins and delete-chat-feedback are waiting on you · Ctrl+K");
    expect(plain(waitingLine(ORCS.slice(0, 3), "c-00000001", 120))).toBe("◆ orca-plugins is waiting on you · Ctrl+K");
    const many = [...ORCS, orc("c-00000006", "sixth", HERE, 1, { state: "waiting" }), orc("c-00000007", "seventh", HERE, 2, { state: "waiting" })];
    expect(plain(waitingLine(many, "c-00000001", 120))).toBe("◆ sixth, seventh and 2 others are waiting on you · Ctrl+K");
  });

  test("it is left out when no other orc waits, and the open orc never counts", () => {
    expect(waitingLine(ORCS.slice(0, 2), "c-00000001", 120)).toBeNull();
    expect(waitingLine([orc("c-00000003", "orca-plugins", HERE, 4, { state: "waiting" })], "c-00000003", 120)).toBeNull();
  });
});

describe("opening an orc in a new terminal tab", () => {
  const which = (name: string): string | null => `/bin/${name}`;
  const argv = ["/bin/orca", "open", "c-00000003"];

  test("inside tmux it opens a tmux window, inside Rex a Rex window, elsewhere nothing", () => {
    expect(newTabCommand(argv, HERE, { TMUX: "/tmp/tmux-1/default,1,0", REX_SESSION: "s" }, which)).toEqual({ argv: ["/bin/tmux", "new-window", "-c", HERE, ...argv], where: "a new tmux window" });
    expect(newTabCommand(argv, HERE, { REX_SESSION: "main" }, which)).toEqual({ argv: ["/bin/rex", "--autostart=false", "run", "-s", "main", "-c", HERE, "--shell=none", "--", ...argv], where: "a new Rex window" });
    expect(newTabCommand(argv, HERE, { TMUX: "" }, which)).toBeNull();
    expect(newTabCommand(argv, HERE, { TMUX: "x" }, () => null)).toBeNull();
  });

  test("it says where it opened, or why it could not", async () => {
    const ran: string[][] = [];
    expect(await openInNewTab(argv, HERE, { TMUX: "x" }, which, async command => { ran.push(command); return { code: 0, error: "" }; })).toEqual({ ok: true, data: "opened in a new tmux window" });
    expect(ran).toEqual([["/bin/tmux", "new-window", "-c", HERE, ...argv]]);
    expect(await openInNewTab(argv, HERE, { TMUX: "x" }, which, async () => ({ code: 1, error: "no server" }))).toEqual({ ok: false, error: "could not open a new tmux window: no server" });
    const none = await openInNewTab(argv, HERE, {}, which, async () => ({ code: 0, error: "" }));
    expect(none.ok).toBe(false);
  });
});

import { describeCounts, type Progress, type ScopeResult, type SyncEvent } from "../core/sync/client";

type Out = (text: string) => void;
export type Screen = { out: Out; err: Out; tty: boolean; columns: () => number; now: () => number };
export type SyncView = { progress: Progress; out: Out; err: Out; idle: () => void; finish: (failed: boolean) => void };
type Transfer = { files: number; bytes: number; total: { files: number; bytes: number }; startedMs: number };

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const CLEAR = "\r\x1b[2K";
const TICK_MS = 100;

export const formatBytes = (n: number): string => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : n >= 1024 ? `${Math.ceil(n / 1024)} KiB` : `${n} B`;
export function formatElapsed(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 120_000) return `${Math.round(ms / 1000)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const outcome = (r: ScopeResult): string => {
  const up = Object.keys(r.pushed).length > 0, down = Object.keys(r.pulled).length > 0;
  switch (r.outcome) {
    case "removed": return "removed (deleted everywhere)";
    case "deleted": return "deleted on the server";
    case "kept": return "deleted elsewhere, kept";
    case "failed": return "failed";
    case "unchanged": return "unchanged";
    case "synced": return up && down ? "pushed + pulled" : up ? "pushed" : "pulled";
  }
};

export function scopeLine(r: ScopeResult): string {
  const moved = [Object.keys(r.pushed).length > 0 ? `↑ ${describeCounts(r.pushed)}` : "", Object.keys(r.pulled).length > 0 ? `↓ ${describeCounts(r.pulled)}` : ""].filter(s => s !== "").join(" · ");
  return `${r.name.padEnd(20)} ${outcome(r).padEnd(16)} ${r.error ?? moved}`.trimEnd();
}

const verb = (direction: "up" | "down", done: boolean): string => direction === "up" ? (done ? "uploaded" : "uploading") : (done ? "downloaded" : "downloading");
const amount = (t: Transfer): string => `${t.files}/${plural(t.total.files, "file")}, ${formatBytes(t.bytes)} of ${formatBytes(t.total.bytes)}${t.total.bytes > 0 ? ` (${Math.floor(100 * t.bytes / t.total.bytes)}%)` : ""}`;

type State = {
  screen: Screen; startedMs: number; scopes: Map<string, number>; transfers: Map<string, Transfer>;
  status: string; sinceMs: number; shown: boolean; frame: number; timer: ReturnType<typeof setInterval> | null;
};

function draw(s: State): void {
  if (!s.screen.tty || s.status === "") return;
  const text = `${FRAMES[s.frame % FRAMES.length] ?? "-"} ${s.status} · ${formatElapsed(s.screen.now() - s.sinceMs)}`;
  const width = Math.max(20, s.screen.columns() - 1);
  s.screen.err(`${CLEAR}${text.length > width ? `${text.slice(0, width - 1)}…` : text}`);
  s.shown = true;
}

function clear(s: State): void {
  if (s.shown) s.screen.err(CLEAR);
  s.shown = false;
}

function stop(s: State): void {
  if (s.timer !== null) clearInterval(s.timer);
  s.timer = null;
  clear(s);
  s.status = "";
}

function write(s: State, to: Out, text: string): void {
  clear(s);
  to(text);
  if (text.endsWith("\n")) draw(s);
}

const line = (s: State, to: Out, text: string): void => { write(s, to, `${text}\n`); };
const plain = (s: State, text: string): void => { if (!s.screen.tty) line(s, s.screen.err, text); };
const took = (s: State, fromMs: number | undefined): string => formatElapsed(s.screen.now() - (fromMs ?? s.screen.now()));

function doing(s: State, text: string, fresh: boolean): void {
  if (fresh) s.sinceMs = s.screen.now();
  s.status = text;
  if (s.screen.tty && s.timer === null) {
    s.timer = setInterval(() => { s.frame++; draw(s); }, TICK_MS);
    s.timer.unref();
  }
  draw(s);
}

function onScope(s: State, event: Extract<SyncEvent, { kind: `scope.${string}` }>): void {
  switch (event.kind) {
    case "scope.start": s.scopes.set(event.scope, s.screen.now()); doing(s, `${event.name}: reading local changes`, true); return;
    case "scope.plan": {
      const text = `${event.name}: ↑ ${event.push} to push · ↓ ${event.pull} new on the server`;
      doing(s, text, true);
      if (event.push + event.pull > 0) plain(s, text);
      return;
    }
    case "scope.batch": doing(s, `${event.name}: ↑ ${event.pushed} pushed · ↓ ${event.pulled} pulled`, false); return;
    case "scope.done": {
      const r = event.result;
      s.status = "";
      line(s, r.outcome === "unchanged" ? s.screen.err : s.screen.out, `${scopeLine(r)}  (${took(s, s.scopes.get(r.scope))})`);
      return;
    }
  }
}

function onPlugin(s: State, event: Extract<SyncEvent, { kind: `plugin.${string}` }>): void {
  const key = `${event.direction}:${event.name}`, transfer = s.transfers.get(key);
  switch (event.kind) {
    case "plugin.start": {
      const fresh: Transfer = { files: 0, bytes: 0, total: { files: event.files, bytes: event.bytes }, startedMs: s.screen.now() };
      s.transfers.set(key, fresh);
      doing(s, `${verb(event.direction, false)} ${event.name}@${event.hash.slice(0, 8)}: ${amount(fresh)}`, true);
      plain(s, `${verb(event.direction, false)} ${event.name}@${event.hash.slice(0, 8)}: ${plural(event.files, "file")}, ${formatBytes(event.bytes)}`);
      return;
    }
    case "plugin.bytes":
      if (transfer === undefined) return;
      transfer.files = event.files;
      transfer.bytes = event.bytes;
      s.status = `${verb(event.direction, false)} ${event.name}: ${amount(transfer)}`;
      return;
    case "plugin.done": {
      const time = took(s, transfer?.startedMs);
      s.transfers.delete(key);
      s.status = "";
      line(s, s.screen.err, event.error === null ? `${verb(event.direction, true)} ${event.name}: ${plural(event.files, "file")}, ${formatBytes(event.bytes)}  (${time})`
        : `${verb(event.direction, false)} ${event.name} failed after ${time}: ${event.error}`);
      return;
    }
  }
}

function onRepo(s: State, event: Extract<SyncEvent, { kind: `repo.${string}` }>): void {
  const where = `${event.url} @ ${event.commit.slice(0, 12)}`;
  switch (event.kind) {
    case "repo.start": doing(s, `cloning ${where} for ${event.plugin}`, true); plain(s, `cloning ${where} for ${event.plugin}`); return;
    case "repo.done":
      s.status = "";
      line(s, s.screen.err, event.error === null ? `cloned ${where}  (${took(s, s.sinceMs)})` : `cloning ${event.url} failed after ${took(s, s.sinceMs)}: ${event.error}`);
      return;
  }
}

function onEvent(s: State, event: SyncEvent): void {
  switch (event.kind) {
    case "connect": line(s, s.screen.err, `syncing with ${event.server} as ${event.device}`); doing(s, `listing bubbles on ${event.server}`, true); return;
    case "step": doing(s, event.text, true); plain(s, event.text); return;
    case "wait": doing(s, event.text, true); line(s, s.screen.err, event.text); return;
    case "scope.start": case "scope.plan": case "scope.batch": case "scope.done": onScope(s, event); return;
    case "plugin.start": case "plugin.bytes": case "plugin.done": onPlugin(s, event); return;
    case "repo.start": case "repo.done": onRepo(s, event); return;
  }
}

export function syncView(screen: Screen): SyncView {
  const now = screen.now();
  const s: State = { screen, startedMs: now, scopes: new Map(), transfers: new Map(), status: "", sinceMs: now, shown: false, frame: 0, timer: null };
  return {
    progress: event => { onEvent(s, event); },
    out: text => { write(s, screen.out, text); },
    err: text => { write(s, screen.err, text); },
    idle: () => { stop(s); },
    finish: failed => { stop(s); screen.err(`sync ${failed ? "failed" : "finished"} in ${formatElapsed(screen.now() - s.startedMs)}\n`); },
  };
}

function terminalColumns(): number {
  const columns = process.stderr.columns, fallback = Number(process.env.COLUMNS ?? "80");
  return Number.isFinite(columns) && columns > 0 ? columns : Number.isFinite(fallback) && fallback > 0 ? fallback : 80;
}

export const terminalScreen = (out: Out, err: Out): Screen =>
  ({ out, err, tty: process.stderr.isTTY && process.env.TERM !== "dumb", columns: terminalColumns, now: Date.now });

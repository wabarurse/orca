import { basename } from "node:path";
import { createInterface } from "node:readline";
import { applyPlan, planRows, quietProgress, scanStorage, type CleanProgress, type Outcome } from "../../core/clean";
import { discardPlan, loadPlan, PLAN_FRESH_MS, planFresh, savePlan, type Plan, type Suggestion } from "../../core/clean-plan";
import { pastel } from "../../tui/components";

export type CleanRow = { path: string; disposition: string; bytes: number };
export type ReportMode = "preview" | "confirm" | "removed";
export type CleanIO = { colour: boolean; confirm: ((table: string) => Promise<boolean>) | null; progress: CleanProgress };
export type CleanOps = {
  scan: (progress: CleanProgress) => Promise<Plan>;
  apply: (plan: Plan, progress: CleanProgress) => Promise<Outcome[]>;
  load: () => Promise<Plan | null>;
  save: (plan: Plan) => Promise<void>;
  discard: () => Promise<void>;
  now: () => number;
};
export const realOps: CleanOps = { scan: progress => scanStorage(progress), apply: applyPlan, load: loadPlan, save: savePlan, discard: discardPlan, now: Date.now };

export function terminalProgress(stream: { isTTY: boolean; columns: number; write: (text: string) => unknown }, colour: boolean): CleanProgress {
  if (!stream.isTTY) return quietProgress;
  const paint = (code: string, text: string): string => colour && text.length > 0 ? `\x1b[${code}m${text}\x1b[0m` : text;
  let drawn = false;
  return {
    step(label, done, total) {
      const text = `${label} ${done}/${total}…`, width = 20;
      const filled = total > 0 ? Math.round(width * done / total) : 0;
      const bar = paint(pastel.cyan, "━".repeat(filled)) + paint(pastel.grey, "━".repeat(width - filled));
      const room = Math.max(0, (stream.columns > 0 ? stream.columns : 80) - 1);
      stream.write(`\r\x1b[2K${room >= text.length + width + 2 ? `  ${bar} ${paint("2", text)}` : text.slice(0, room)}`);
      drawn = true;
    },
    end() { if (drawn) stream.write("\r\x1b[2K"); drawn = false; },
  };
}

export function askYes(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<boolean> {
  const lines = createInterface({ input, output, terminal: false });
  output.write(question);
  return new Promise(resolve => {
    let answered = false;
    lines.once("line", line => {
      answered = true;
      if (Reflect.get(input, "isTTY") !== true) output.write(`${line}\n`);
      lines.close();
      resolve(["y", "Y"].includes(line.trim()));
    });
    lines.once("close", () => { if (!answered) { output.write("\n"); resolve(false); } });
  });
}

function kind(disposition: string): string | null {
  if (/^(removed|would remove): archived /.test(disposition)) return "archived items";
  if (/conversation "/.test(disposition)) return "deleted conversations";
  if (/of finished agent /.test(disposition)) return "finished agents' transcripts";
  if (/worktree .* of a finished worker/.test(disposition)) return "finished workers' worktrees";
  if (/worktree/.test(disposition)) return "archived worktrees";
  if (/tool output/.test(disposition)) return "old tool outputs";
  if (/bubble "|notebook page/.test(disposition)) return "bubbles and notebook pages";
  if (/scratch/.test(disposition)) return "build scratch";
  return null;
}
const kept = (disposition: string): boolean => /^(kept|partial):/.test(disposition);

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit] ?? ""}`;
}

function removable(rows: CleanRow[]): Map<string, { items: number; bytes: number }> {
  const groups = new Map<string, { items: number; bytes: number }>();
  for (const row of rows) {
    const what = kind(row.disposition);
    if (what === null || kept(row.disposition)) continue;
    const group = groups.get(what) ?? { items: 0, bytes: 0 };
    group.items++;
    group.bytes += row.bytes;
    groups.set(what, group);
  }
  return groups;
}

function suggestionLines(suggestions: Suggestion[], now: number, dim: (text: string) => string, bold: (text: string) => string): string[] {
  if (suggestions.length === 0) return [];
  const lines = ["", `  ${bold("suggested")}${dim(" (orca clean never removes these; run the command to)")}`];
  for (const entry of suggestions) {
    const idle = Math.max(0, Math.floor((now - Date.parse(entry.lastActivity)) / 86_400_000));
    if (entry.kind === "chat") lines.push(`  ${entry.conversation} ${JSON.stringify(entry.name)} ${dim(`${formatBytes(entry.bytes)}, last active ${String(idle)} days ago, ${entry.why}`)}`);
    else lines.push(`  ${entry.path} ${dim(`(${entry.why})`)}`);
    lines.push(`    ${entry.command}`);
  }
  return lines;
}

function keptLines(held: CleanRow[], dim: (text: string) => string, yellow: (text: string) => string): string[] {
  if (held.length === 0) return [];
  const shown = held.slice(0, 3).map(row => `${basename(row.path)} ${dim(`(${row.disposition.replace(/^(kept|partial):\s*/, "").split(";")[0] ?? ""})`)}`);
  return ["", `  ${yellow("kept")} ${shown.join(dim(" · "))}${held.length > 3 ? dim(` · +${held.length - 3} more`) : ""}`];
}

export function cleanReport(rows: CleanRow[], mode: ReportMode, colour: boolean, suggestions: Suggestion[] = [], now: number = Date.now()): string {
  const apply = mode === "removed";
  const style = (code: string) => (text: string): string => colour ? `\x1b[${code}m${text}\x1b[0m` : text;
  const dim = style("2"), bold = style("1"), green = style(pastel.green), yellow = style(pastel.yellow);
  const pad = (text: string, width: number): string => text.padEnd(width);
  const right = (text: string, width: number): string => text.padStart(width);
  const count = (n: number): string => n.toLocaleString("en-US");
  const groups = removable(rows);
  const held = rows.filter(row => kept(row.disposition));
  const lines: string[] = [];
  if (groups.size === 0) lines.push(`${green("✓")} nothing to clean`);
  else {
    const total = [...groups.values()].reduce((sum, g) => ({ items: sum.items + g.items, bytes: sum.bytes + g.bytes }), { items: 0, bytes: 0 });
    lines.push(dim(`  ${pad(apply ? "REMOVED" : "WHAT", 30)}${right("ITEMS", 7)}${right("SIZE", 10)}`));
    for (const [what, g] of [...groups].sort((a, b) => b[1].bytes - a[1].bytes)) lines.push(`  ${pad(what, 30)}${right(count(g.items), 7)}${right(formatBytes(g.bytes), 10)}`);
    lines.push(dim(`  ${"─".repeat(47)}`));
    lines.push(`  ${bold(`${pad(apply ? "freed" : "total", 30)}${right(count(total.items), 7)}${right(formatBytes(total.bytes), 10)}`)}`);
  }
  lines.push(...keptLines(held, dim, yellow));
  const suggested = suggestionLines(suggestions, now, dim, bold);
  if (mode === "confirm" && suggested.length > 0) lines.unshift(...suggested.slice(1), "");
  if (mode === "preview") lines.push(...suggested);
  if (mode === "preview" && groups.size > 0) lines.push("", `${dim("  ")}${bold("orca clean")}${dim(` will remove exactly these items (plan saved for ${String(PLAN_FRESH_MS / 60_000)} min)`)}`);
  return lines.join("\n");
}

async function stagedPlan(ops: CleanOps, progress: CleanProgress): Promise<Plan> {
  const saved = await ops.load();
  return saved !== null && planFresh(saved, ops.now()) ? saved : ops.scan(progress);
}

export async function cleanCommand(apply: boolean, io: CleanIO, ops: CleanOps = realOps): Promise<string> {
  if (!apply) {
    const plan = await ops.scan(io.progress);
    await ops.save(plan);
    return cleanReport(planRows(plan, false), "preview", io.colour, plan.suggestions, ops.now());
  }
  const plan = await stagedPlan(ops, io.progress);
  const rows = planRows(plan, false);
  if (removable(rows).size === 0) { await ops.discard(); return cleanReport(rows, "preview", io.colour, plan.suggestions, ops.now()); }
  if (io.confirm !== null && !await io.confirm(cleanReport(rows, "confirm", io.colour, plan.suggestions, ops.now()))) return "nothing removed";
  const done = await ops.apply(plan, io.progress);
  await ops.discard();
  return cleanReport(done, "removed", io.colour);
}

export async function cleanJson(apply: boolean, progress: CleanProgress, ops: CleanOps = realOps): Promise<string> {
  if (!apply) {
    const plan = await ops.scan(progress);
    await ops.save(plan);
    const rows = planRows(plan, false);
    const suggested = plan.suggestions.map(entry => ({ path: entry.path, disposition: `suggested: ${entry.why}`, bytes: entry.bytes, action: "suggested", command: entry.command }));
    return JSON.stringify([...plan.items.map((entry, index) => ({ ...rows[index], action: entry.action })), ...suggested], null, 2);
  }
  const plan = await stagedPlan(ops, progress);
  const done = await ops.apply(plan, progress);
  await ops.discard();
  return JSON.stringify(done, null, 2);
}

export async function runClean(args: string[], out: (text: string) => void): Promise<number> {
  if (args.length > 3 || args.some(arg => !["--preview", "--apply", "--dry-run", "--json", "--yes", "-y"].includes(arg))) { out("usage: orca clean [--preview] [--yes] [--json]\n"); return 2; }
  const apply = !args.includes("--preview") && !args.includes("--dry-run");
  const yes = args.includes("--yes") || args.includes("-y");
  const colour = process.env.NO_COLOR === undefined;
  const progress = terminalProgress({ isTTY: process.stderr.isTTY, columns: process.stderr.columns, write: text => process.stderr.write(text) }, process.stderr.isTTY && colour);
  if (args.includes("--json")) {
    if (apply && !yes) { out("clean --json cannot ask before removing: add --yes, or --preview to only list\n"); return 2; }
    out(`${await cleanJson(apply, progress)}\n`);
    return 0;
  }
  const confirm = async (table: string): Promise<boolean> => { out(`${table}\n`); return askYes("Delete these? [y/N] ", process.stdin, process.stderr); };
  out(`${await cleanCommand(apply, { colour: process.stdout.isTTY && colour, confirm: yes ? null : confirm, progress })}\n`);
  return 0;
}

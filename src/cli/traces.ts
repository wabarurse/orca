import { batchingText, readBatching } from "./trace-batching";
import { migrateLocked, migrationPending, migrationProblem, paths, waitForTraceLock, type MigrationReport, type MigrationTotals } from "../config";

export const TRACES_USAGE = "orca traces [path|migrate [--dry-run] [--json]|batching [--json]]";

const MIGRATE_WAIT_MS = 600_000;

function totalsText(totals: MigrationTotals): string {
  const kinds = Object.entries(totals.kinds).sort(([a], [b]) => a.localeCompare(b)).map(([kind, n]) => `${kind} ${n}`).join(", ");
  return `${totals.lines} lines (${kinds}); unparsed ${totals.unparsed}; tokens input ${totals.input}, cachedInput ${totals.cachedInput}, cacheWriteInput ${totals.cacheWriteInput}, output ${totals.output}`;
}

function reportText(report: MigrationReport): string {
  if (report.batches.length === 0) return `nothing to migrate: no ${paths.legacyUsage}\n`;
  const verb = report.dryRun ? "would migrate" : "migrated";
  return report.batches.map(batch => [
    `${verb} ${batch.source}${batch.alreadyMerged ? " (already in traces.jsonl from an interrupted run)" : ""}`,
    `  ${totalsText(batch.totals)}`,
    ...(batch.backup !== null ? [`  backup ${batch.backup}`] : []),
  ].join("\n")).join("\n") + `\n${report.dryRun ? "verified in memory; nothing was written" : `verified; now in ${paths.traces}`}\n`;
}

async function batching(flags: string[], out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const unknown = flags.find(arg => arg !== "--json");
  if (unknown !== undefined) { err(`orca: unknown flag ${unknown}\nusage: ${TRACES_USAGE}\n`); return 2; }
  const rows = await readBatching(paths.traces);
  out(flags.includes("--json") ? JSON.stringify(rows, null, 2) + "\n" : batchingText(rows));
  return 0;
}

export async function runTraces(args: string[], out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const [action] = args;
  if (action === undefined || action === "path") {
    const problem = await migrationProblem();
    if (problem !== null) err(`orca: usage.jsonl is not migrated (${problem}); run orca traces migrate\n`);
    else if (migrationPending()) err(`orca: ${paths.legacyUsage} is not migrated yet; it moves on the next trace write or with orca traces migrate\n`);
    out(`${paths.traces}\n`);
    return 0;
  }
  if (action === "batching") return batching(args.slice(1), out, err);
  if (action !== "migrate") { err(`orca: unknown traces action ${action}\nusage: ${TRACES_USAGE}\n`); return 2; }
  const unknown = args.slice(1).find(arg => arg !== "--dry-run" && arg !== "--json");
  if (unknown !== undefined) { err(`orca: unknown flag ${unknown}\nusage: ${TRACES_USAGE}\n`); return 2; }
  const dryRun = args.includes("--dry-run"), json = args.includes("--json");
  const release = dryRun ? null : await waitForTraceLock(MIGRATE_WAIT_MS);
  if (!dryRun && release === null) { err(`orca: ${paths.tracesLock} is held by another process; try again\n`); return 1; }
  try {
    const report = await migrateLocked({ dryRun, explicit: true });
    if (!report.ok) { err(`orca: migration failed: ${report.error}\n`); return 1; }
    out(json ? JSON.stringify(report.data, null, 2) + "\n" : reportText(report.data));
    return 0;
  } finally { await release?.(); }
}

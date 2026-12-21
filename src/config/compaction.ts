import { z } from "zod";
import { asRecord, errorMessage, fail, ok, type Result } from "./result";
import { paths } from "./paths";

export const TRIGGER_MIN = 0.05;
export const TRIGGER_MAX = 0.9;

export type CompactionOverride = { model: string; account: string | null; trigger: number };

const Entry = z.object({
  model: z.string().min(1),
  account: z.string().min(1).nullish(),
  trigger: z.number().min(TRIGGER_MIN).max(TRIGGER_MAX),
}).transform((entry): CompactionOverride => ({ model: entry.model, account: entry.account ?? null, trigger: entry.trigger }));

const Section = z.object({ overrides: z.array(Entry).nullish() });

const problem = (error: z.ZodError): string =>
  error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ");

export function parseCompaction(raw: Record<string, unknown>): Result<CompactionOverride[]> {
  if (!("compaction" in raw)) return ok([]);
  const section = Section.safeParse(raw.compaction);
  if (!section.success) return fail(`compaction: ${problem(section.error)}`);
  const overrides = section.data.overrides ?? [];
  return ok([...overrides].sort((a, b) => Number(b.account !== null) - Number(a.account !== null)));
}

export async function loadCompactionConfig(): Promise<Result<CompactionOverride[]>> {
  const file = Bun.file(paths.config);
  if (!(await file.exists())) return { ok: true, data: [] };
  let parsed: unknown;
  try { parsed = Bun.TOML.parse(await file.text()); }
  catch (error) { return { ok: false, error: `orca: ignoring ${paths.config}: ${errorMessage(error)}` }; }
  const raw = asRecord(parsed);
  if (raw === null) return { ok: false, error: `orca: ignoring ${paths.config}: not a table` };
  const section = parseCompaction(raw);
  return section.ok ? { ok: true, data: section.data } : { ok: false, error: `orca: ignoring ${paths.config} compaction (${section.error}); trigger between ${String(TRIGGER_MIN)} and ${String(TRIGGER_MAX)}, account is "<provider>:<name>"` };
}
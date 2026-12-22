import { z } from "zod";
import { readConfigTable } from "./config";
import { fail, ok, type Result } from "./result";

const TRIGGER_MIN = 0.05;
const TRIGGER_MAX = 0.9;

export type CompactionOverride = { model: string; account: string | null; trigger: number };

const ACCOUNT = /^(anthropic|openai|openrouter|ollama|external):[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const Entry = z.object({
  model: z.string().min(1),
  account: z.string().regex(ACCOUNT, "must be <provider>:<name>, like anthropic:work (providers: anthropic, openai, openrouter, ollama, external)").nullish(),
  trigger: z.number().min(TRIGGER_MIN).max(TRIGGER_MAX),
}).transform((entry): CompactionOverride => ({ model: entry.model, account: entry.account ?? null, trigger: entry.trigger }));

const Section = z.object({ overrides: z.array(Entry).nullish() });

const problem = (error: z.ZodError): string =>
  error.issues.map(issue => `${["compaction", ...issue.path].join(".")}: ${issue.message}`).join("; ");

export function parseCompaction(raw: Record<string, unknown>): Result<CompactionOverride[]> {
  if (!("compaction" in raw)) return ok([]);
  const section = Section.safeParse(raw.compaction);
  return section.success ? ok(section.data.overrides ?? []) : fail(problem(section.error));
}

export async function loadCompactionConfig(): Promise<Result<CompactionOverride[]>> {
  const table = await readConfigTable();
  return table.ok ? parseCompaction(table.data) : table;
}

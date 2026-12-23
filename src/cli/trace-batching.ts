import { readFile } from "node:fs/promises";
import { z } from "zod";

const ModelLine = z.object({
  v: z.number(), kind: z.literal("model"), at: z.string(), model: z.string(), purpose: z.string().nullish(), ok: z.boolean().nullish(),
  toolCalls: z.number().nullish(), spanId: z.string().nullish(), parentSpanId: z.string().nullish(),
});
const ToolLine = z.object({ v: z.number(), kind: z.literal("tool"), parentSpanId: z.string().nullish(), readOnly: z.boolean().nullish() });

type ModelCall = z.infer<typeof ModelLine>;

export type BatchingRow = { model: string; requests: number; toolCalls: number; perRequest: number; multi: number; batches: number; missed: number; missedRate: number | null };

type Tally = { requests: number; toolCalls: number; multi: number; batches: number; missed: number };

const empty = (): Tally => ({ requests: 0, toolCalls: 0, multi: 0, batches: 0, missed: 0 });
const ratio = (a: number, b: number): number | null => b > 0 ? Math.round(a / b * 1000) / 1000 : null;

function row(model: string, tally: Tally): BatchingRow {
  return { model, ...tally, perRequest: ratio(tally.toolCalls, tally.requests) ?? 0, missedRate: ratio(tally.missed, tally.batches) };
}

function parsedLines(text: string): { models: ModelCall[]; readOnly: Map<string, boolean> } {
  const models: ModelCall[] = [];
  const readOnly = new Map<string, boolean>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    const model = ModelLine.safeParse(value);
    if (model.success) { if (model.data.purpose === "agent" && model.data.ok === true) models.push(model.data); continue; }
    const tool = ToolLine.safeParse(value);
    if (!tool.success || tool.data.v < 2 || typeof tool.data.parentSpanId !== "string") continue;
    readOnly.set(tool.data.parentSpanId, (readOnly.get(tool.data.parentSpanId) ?? true) && tool.data.readOnly === true);
  }
  return { models, readOnly };
}

function add(tallies: Map<string, Tally>, model: string, change: (tally: Tally) => void): void {
  const tally = tallies.get(model) ?? empty();
  change(tally);
  tallies.set(model, tally);
}

function countRequests(models: ModelCall[], tallies: Map<string, Tally>): void {
  for (const call of models) {
    const calls = call.toolCalls ?? 0;
    if (calls > 0) add(tallies, call.model, tally => { tally.requests++; tally.toolCalls += calls; if (calls > 1) tally.multi++; });
  }
}

function countMissed(models: ModelCall[], readOnly: Map<string, boolean>, tallies: Map<string, Tally>): void {
  const runs = new Map<string, ModelCall[]>();
  for (const call of models) if (call.v >= 2 && typeof call.parentSpanId === "string") runs.set(call.parentSpanId, [...runs.get(call.parentSpanId) ?? [], call]);
  const onlyReads = (call: ModelCall | undefined): boolean =>
    call !== undefined && (call.toolCalls ?? 0) > 0 && typeof call.spanId === "string" && readOnly.get(call.spanId) === true;
  for (const calls of runs.values()) {
    const ordered = calls.sort((a, b) => a.at.localeCompare(b.at));
    for (const [index, call] of ordered.entries()) {
      if ((call.toolCalls ?? 0) === 0) continue;
      const missed = onlyReads(call) && onlyReads(ordered[index - 1]);
      add(tallies, call.model, tally => { tally.batches++; if (missed) tally.missed++; });
    }
  }
}

export function batchingReport(text: string): BatchingRow[] {
  const { models, readOnly } = parsedLines(text);
  const tallies = new Map<string, Tally>();
  countRequests(models, tallies);
  countMissed(models, readOnly, tallies);
  const all = [...tallies.values()].reduce((sum, t) => ({ requests: sum.requests + t.requests, toolCalls: sum.toolCalls + t.toolCalls,
    multi: sum.multi + t.multi, batches: sum.batches + t.batches, missed: sum.missed + t.missed }), empty());
  return [row("all", all), ...[...tallies].sort(([, a], [, b]) => b.requests - a.requests).map(([model, tally]) => row(model, tally))];
}

export function batchingText(rows: BatchingRow[]): string {
  const header = ["model", "requests", "tools/request", ">1 tool", "batches", "missed", "missed rate"];
  const body = rows.map(r => [r.model, String(r.requests), r.perRequest.toFixed(2), `${r.requests > 0 ? Math.round(r.multi / r.requests * 100) : 0}%`,
    String(r.batches), String(r.missed), r.missedRate === null ? "-" : `${Math.round(r.missedRate * 100)}%`]);
  const widths = header.map((cell, i) => Math.max(cell.length, ...body.map(line => (line[i] ?? "").length)));
  return [header, ...body].map(line => line.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd()).join("\n") + "\n";
}

export async function readBatching(file: string): Promise<BatchingRow[]> {
  return batchingReport(await readFile(file, "utf8").catch(() => ""));
}

import { z } from "zod";
import { fail, ok, type Result } from "../../config";
import { mutate, type Change } from "./atomic";
import { filePath } from "./path";
import { settled, type Tool } from "./registry";

const PREVIEW_BYTES = 1000, PREVIEW_LINE_BYTES = 200;
const lineAt = (text: string, offset: number) => { let n = 1; for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) n++; return n; };
const clip = (line: string) => Buffer.byteLength(line) <= PREVIEW_LINE_BYTES ? line
  : Buffer.from(line).subarray(0, PREVIEW_LINE_BYTES).toString("utf8").replace(/\uFFFD+$/, "") + "…";
export function editPreview(text: string, regions: { start: number; end: number }[]): string {
  const lines = text.split("\n"), out: string[] = [];
  let bytes = 0, last = 0, shown = 0;
  for (const region of regions) {
    const from = Math.max(1, lineAt(text, region.start) - 1), to = Math.min(lines.length, lineAt(text, region.end) + 1);
    for (let n = Math.max(from, last + 1); n <= to; n++) {
      const row = `${n}: ${clip(lines[n - 1] ?? "")}`, gap = last > 0 && n > last + 1 ? "…\n" : "";
      if (bytes + Buffer.byteLength(gap + row) + 1 > PREVIEW_BYTES) {
        return [...out, `[preview truncated before line ${n}; ${shown} of ${regions.length} changed region${regions.length === 1 ? "" : "s"} shown in full]`].join("\n");
      }
      if (gap !== "") out.push("…");
      out.push(row); bytes += Buffer.byteLength(gap + row) + 1; last = n;
    }
    shown++;
  }
  return out.join("\n");
}
function occurrences(text: string, needle: string, step: number): number[] {
  const found: number[] = [];
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + step)) found.push(i);
  return found;
}
const some = (numbers: number[], max = 12) => numbers.slice(0, max).join(", ") + (numbers.length > max ? ", …" : "");
function noMatch(text: string, old: string): string {
  const wanted = old.split("\n").map(l => l.trim()).find(l => l !== ""), lines = text.split("\n");
  const near = wanted !== undefined ? lines.flatMap((l, i) => l.trim() === wanted ? [i + 1] : []) : [];
  const first = near[0];
  const where = first === undefined ? "" : ` Its first line appears, with different whitespace or different following lines, at line ${some(near, 5)}: ${JSON.stringify(clip(lines[first - 1] ?? ""))}.`;
  return `old_text not found (0 matches); nothing was changed. It must match the file exactly, including whitespace and indentation.${where}`;
}

type Region = { start: number; end: number };
type Step = { old: string; next: string; all: boolean };
type Applied = { text: string; regions: Region[]; replacements: number };

const MAX_EDITS = 40;
const EDIT_ITEM = z.object({ old_text: z.string().min(1), new_text: z.string(), replace_all: z.boolean().default(false) });
const EDIT_LIST = z.array(EDIT_ITEM).min(1).max(MAX_EDITS);

function stepsOf(input: Record<string, unknown>): Step[] {
  if (input.expected_revision !== undefined && typeof input.expected_revision !== "string") throw new Error("expected_revision must be a string when given");
  if (input.edits !== undefined) {
    if (input.old_text !== undefined || input.new_text !== undefined || input.replace_all !== undefined) throw new Error("use either edits or old_text and new_text, not both");
    const parsed = EDIT_LIST.safeParse(input.edits);
    if (!parsed.success) throw new Error(`edits must be 1 to ${MAX_EDITS} items, each with a nonempty old_text, a new_text string and an optional replace_all boolean`);
    return parsed.data.map(item => ({ old: item.old_text, next: item.new_text, all: item.replace_all }));
  }
  if (typeof input.old_text !== "string" || input.old_text === "" || typeof input.new_text !== "string") throw new Error("old_text must be nonempty; new_text must be a string");
  if (input.replace_all !== undefined && typeof input.replace_all !== "boolean") throw new Error("replace_all must be a boolean");
  return [{ old: input.old_text, next: input.new_text, all: input.replace_all === true }];
}

function moved(position: number, end: boolean, found: number[], step: Step): number {
  const change = step.next.length - step.old.length;
  let delta = 0;
  for (const at of found) {
    if (at + step.old.length <= position) delta += change;
    else if (at < position) return at + delta + (end ? step.next.length : 0);
    else break;
  }
  return position + delta;
}

function applyStep(text: string, step: Step, regions: Region[]): Result<Applied> {
  const found = occurrences(text, step.old, step.all ? step.old.length : 1);
  if (found.length === 0) return fail(noMatch(text, step.old));
  if (found.length > 1 && !step.all) return fail(`old_text matches ${found.length} locations (lines ${some(found.map(i => lineAt(text, i)))}); nothing was changed. Add surrounding text so it matches one, or set replace_all to true to replace all ${found.length}.`);
  let result = "", at = 0;
  const added = found.map(i => {
    result += text.slice(at, i);
    const start = result.length;
    result += step.next;
    at = i + step.old.length;
    return { start, end: result.length };
  });
  result += text.slice(at);
  const earlier = regions.map(region => ({ start: moved(region.start, false, found, step), end: moved(region.end, true, found, step) }));
  return ok({ text: result, regions: [...earlier, ...added], replacements: found.length });
}

function applyAll(text: string, steps: Step[]): Result<Change> {
  const label = (n: number) => steps.length === 1 ? "" : `edit ${n + 1} of ${steps.length}: `;
  let current: Applied = { text, regions: [], replacements: 0 };
  for (const [n, step] of steps.entries()) {
    if (step.old === step.next) return fail(`${label(n)}old_text and new_text are identical; nothing to change`);
    const applied = applyStep(current.text, step, current.regions);
    if (!applied.ok) return fail(`${label(n)}${applied.error}`);
    current = { text: applied.data.text, regions: applied.data.regions, replacements: current.replacements + applied.data.replacements };
  }
  const regions = [...current.regions].sort((a, b) => a.start - b.start);
  const all = steps.some(step => step.all);
  const report = steps.length > 1 ? { edits: steps.length, replacements: current.replacements } : all ? { replacements: current.replacements } : {};
  return ok({ text: current.text, report: { ...report, preview: editPreview(current.text, regions) } });
}

export const edit: Tool = {
  parallel: () => false,
  spec: { name: "edit", description: "Change a UTF-8 file by exact text replacement, in one call: no prior read or revision is needed, the exact match of old_text is the check. old_text must match exactly one location unless replace_all is true; a failure changes nothing and names the matching lines. To change several places of one file in one call, pass edits (a list of old_text, new_text and replace_all, applied in order, all or none) instead of old_text and new_text. Returns a numbered preview of the changed lines, so there is no need to re-read.",
    input_schema: { type: "object", properties: {
      path: { type: "string" },
      old_text: { type: "string", description: "Exact text to replace, with its whitespace; include enough surrounding text to be unique." },
      new_text: { type: "string" },
      replace_all: { type: "boolean", description: "Replace every occurrence of old_text instead of requiring a single match. Default false." },
      edits: { type: "array", minItems: 1, maxItems: MAX_EDITS, items: { type: "object", properties: { old_text: { type: "string" }, new_text: { type: "string" }, replace_all: { type: "boolean" } }, required: ["old_text", "new_text"] } },
      expected_revision: { type: "string", description: "Optional revision from read; when given, the edit is refused if the file has changed since." },
    }, required: ["path"] } },
  async run(input, ctx) {
    const steps = stepsOf(input);
    return settled(await mutate(settled(await filePath(input.path, ctx, true)), input.expected_revision, text => applyAll(text, steps), false));
  },
};

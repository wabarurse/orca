import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { parseJson, paths } from "../config";
import { writeAtomic } from "./conversations";
import { FOLDER_BACKUPS } from "./sync/backup";

export const PLAN_FRESH_MS = 15 * 60_000;

const Common = { path: z.string(), what: z.string(), bytes: z.number(), stamp: z.string() };
export const PlanItem = z.discriminatedUnion("action", [
  z.object({ action: z.literal("folder"), ...Common, id: z.string() }),
  z.object({ action: z.literal("worktree"), ...Common, conversation: z.string(), name: z.string() }),
  z.object({ action: z.literal("agent-tree"), ...Common, conversation: z.string(), name: z.string() }),
  z.object({ action: z.literal("agent"), ...Common, conversation: z.string(), agent: z.string() }),
  z.object({ action: z.literal("output"), ...Common, conversation: z.string(), name: z.string() }),
  z.object({ action: z.literal("archive"), ...Common, conversation: z.string(), key: z.string(), id: z.string() }),
  z.object({ action: z.literal("purge"), ...Common, conversation: z.string(), plugin: z.string(), tab: z.string(), id: z.string() }),
  z.object({ action: z.literal("bubble"), ...Common, bubble: z.string() }),
  z.object({ action: z.literal("page"), ...Common, bubble: z.string(), page: z.string() }),
  z.object({ action: z.literal("scratch"), ...Common, name: z.string() }),
  z.object({ action: z.literal("backup"), ...Common, kind: z.enum(FOLDER_BACKUPS), name: z.string() }),
  z.object({ action: z.literal("kept"), ...Common }),
]);
export type PlanItem = z.infer<typeof PlanItem>;

export const Suggestion = z.object({
  kind: z.enum(["chat", "worktree"]), conversation: z.string(), name: z.string(), path: z.string(),
  bytes: z.number(), lastActivity: z.string(), why: z.string(), command: z.string(),
});
export type Suggestion = z.infer<typeof Suggestion>;

export const Plan = z.object({ version: z.literal(1), home: z.string(), createdAt: z.string(), items: z.array(PlanItem), suggestions: z.array(Suggestion).default([]) });
export type Plan = z.infer<typeof Plan>;

export const planFile = (): string => join(paths.runtime, "clean-plan.json");

export function newPlan(items: PlanItem[], now: number, suggestions: Suggestion[] = []): Plan {
  return { version: 1, home: paths.root, createdAt: new Date(now).toISOString(), items, suggestions };
}

export function planFresh(plan: Plan, now: number): boolean {
  const created = Date.parse(plan.createdAt);
  return plan.home === paths.root && Number.isFinite(created) && now - created >= 0 && now - created <= PLAN_FRESH_MS;
}

export async function savePlan(plan: Plan): Promise<void> {
  await mkdir(paths.runtime, { recursive: true, mode: 0o700 });
  await writeAtomic(planFile(), JSON.stringify(plan));
}

export async function loadPlan(): Promise<Plan | null> {
  const json = parseJson(await Bun.file(planFile()).text().catch(() => ""));
  const parsed = json.ok ? Plan.safeParse(json.data) : null;
  return parsed !== null && parsed.success ? parsed.data : null;
}

export async function discardPlan(): Promise<void> {
  await rm(planFile(), { force: true });
}

const PAST = { folder: "removed", worktree: "removed", "agent-tree": "removed", agent: "removed", output: "removed", archive: "archived", purge: "removed", bubble: "removed", page: "removed", scratch: "removed", backup: "removed" } as const;
const WOULD = { folder: "would remove", worktree: "would remove", "agent-tree": "would remove", agent: "would remove", output: "would remove", archive: "would archive", purge: "would remove", bubble: "would remove", page: "would remove", scratch: "would remove", backup: "would remove" } as const;

export function disposition(item: PlanItem, applied: boolean): string {
  if (item.action === "kept") return `kept: ${item.what}`;
  return `${applied ? PAST[item.action] : WOULD[item.action]}: ${item.what}`;
}

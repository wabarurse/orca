import { errorMessage, fail, ok, parseJson, type Result } from "../config";
import { createConversation, deleting, listConversations, readConversation, type Conversation } from "../core/conversations";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildKey, SCRATCH, tabLink, type Clone } from "./tab-link";
import type { Exec } from "./tab-native";

export const TAB_NAME = "ORCA_TAB_NAME";
export const TAB_DRAFTS = "ORCA_TAB_DRAFTS";
export const TAB_FRESH = "ORCA_TAB_FRESH";
export const TAB_HANDOFF = "ORCA_TAB_HANDOFF";
export const TAB_PLAIN = "ORCA_TAB_PLAIN";
export const TAB_PAUSED = "ORCA_TAB_PAUSED";
export const TAB_SELF = "ORCA_TAB_SELF";
export const TAB_RESUME = "ORCA_TAB_RESUME";
const TAB_KEYS = [TAB_NAME, TAB_DRAFTS, TAB_FRESH, TAB_HANDOFF, TAB_PLAIN, TAB_PAUSED, TAB_SELF, TAB_RESUME];
export const RELAUNCH_CODE = 75;
const QUICK_MS = 2000;
const QUICK_LIMIT = 3;

export type Env = Record<string, string | undefined>;

export type Drafts = Record<string, string>;
const DraftsFile = z.record(z.string(), z.string());
const RelaunchFile = z.object({ id: z.string().min(1), name: z.string().min(1), fresh: z.boolean(), drafts: DraftsFile });
export type Relaunch = z.infer<typeof RelaunchFile>;
const HandoffHead = z.object({ build: z.string(), id: z.string().min(1) });
const SelfFile = z.array(z.string()).min(1);

function writeScratch(folder: string, kind: string, text: string): Result<string> {
  const path = join(folder, `${SCRATCH}${kind}-${process.pid}-${Date.now()}.json`);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    return ok(path);
  } catch (error) { return fail(errorMessage(error)); }
}

function takeText(path: string | null): string | null {
  if (path === null || path === "") return null;
  try {
    const text = readFileSync(path, "utf8");
    rmSync(path, { force: true });
    return text;
  } catch { return null; }
}

function parsed<T>(text: string | null, schema: z.ZodType<T>): T | null {
  if (text === null) return null;
  const json = parseJson(text);
  const result = json.ok ? schema.safeParse(json.data) : null;
  return result !== null && result.success ? result.data : null;
}

export type Running = { name: string | null; drafts: Drafts; fresh: boolean; handoff: string | null; failed: boolean; paused: boolean; self: string[] | null; resume: Relaunch | null };

export function takeRunning(env: Env): Running {
  const name = env[TAB_NAME] ?? "";
  const handoff = env[TAB_HANDOFF] ?? "";
  const running: Running = {
    name: name === "" ? null : name,
    drafts: parsed(takeText(env[TAB_DRAFTS] ?? null), DraftsFile) ?? {},
    fresh: env[TAB_FRESH] === "1",
    handoff: handoff === "" ? null : handoff,
    failed: env[TAB_PLAIN] === "1",
    paused: env[TAB_PAUSED] === "1",
    self: parsed(env[TAB_SELF] ?? null, SelfFile),
    resume: parsed(takeText(env[TAB_RESUME] ?? null), RelaunchFile),
  };
  for (const key of TAB_KEYS) Reflect.deleteProperty(env, key);
  return running;
}

export function handOff(path: string | null, request: Relaunch, build: string): Result<null> {
  if (path === null) return fail("this orca was not started by a tab supervisor");
  try {
    writeFileSync(path, JSON.stringify({ ...request, build }), { mode: 0o600 });
    return ok(null);
  } catch (error) { return fail(errorMessage(error)); }
}

export async function openingConversation(directory: string, conversation: string | null): Promise<{ conversation: Conversation; fresh: boolean }> {
  const asked = conversation === null || await deleting(conversation) ? null : await readConversation(conversation);
  const existing = asked ?? (await listConversations()).find(c => c.directory === directory);
  return existing === undefined ? { conversation: await createConversation(directory, null), fresh: true } : { conversation: existing, fresh: false };
}

export type Child = (argv: string[], env: Env) => Promise<number>;

export type Supervision = { self: string[]; child: Child; exec: Exec; env: Env; build: string; now: () => number; folder: string; clone: Clone };

type Turn = { argv: string[]; env: Env; plain: Env; handoff: string; drafts: string | null };

function turnFor(request: Relaunch, quick: number, stamp: number, how: Supervision, target: string): Turn {
  const link = quick < QUICK_LIMIT ? tabLink(request.name, target, how.folder, how.clone) : null;
  const drafts = Object.keys(request.drafts).length > 0 ? writeScratch(how.folder, "drafts", JSON.stringify(request.drafts)) : fail("no drafts");
  const handoff = join(how.folder, `${SCRATCH}handoff-${process.pid}-${stamp}.json`);
  const shared: Env = { ...how.env, [TAB_SELF]: JSON.stringify(how.self), [TAB_HANDOFF]: handoff, [TAB_FRESH]: request.fresh ? "1" : undefined, [TAB_DRAFTS]: drafts.ok ? drafts.data : undefined };
  const plain: Env = { ...shared, [TAB_PLAIN]: "1" };
  const args = [...how.self.slice(1), "open", request.id];
  const base = { plain, handoff, drafts: drafts.ok ? drafts.data : null };
  if (link === null) return { ...base, argv: [target, ...args], env: { ...shared, [TAB_PAUSED]: "1" } };
  return link.ok ? { ...base, argv: [link.data, ...args], env: { ...shared, [TAB_NAME]: request.name } } : { ...base, argv: [target, ...args], env: plain };
}

const envList = (env: Env): string[] => Object.entries(env).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]);

function resume(text: string, id: string, how: Supervision): void {
  const saved = writeScratch(how.folder, "resume", text);
  if (!saved.ok) return;
  how.exec([...how.self, "open", id], envList({ ...how.env, [TAB_RESUME]: saved.data }));
  rmSync(saved.data, { force: true });
}

const keyOf = (target: string): string | null => { const build = buildKey(target); return build.ok ? build.data.key : null; };

export async function superviseTabs(first: Relaunch, how: Supervision): Promise<number> {
  const target = how.self[0];
  if (target === undefined) return 1;
  const started = keyOf(target);
  let request = first;
  let quick = 0;
  for (;;) {
    const began = how.now();
    const turn = turnFor(request, quick, began, how, target);
    const code = await how.child(turn.argv, turn.env).catch(async () => how.child([target, ...turn.argv.slice(1)], turn.plain));
    if (turn.drafts !== null) rmSync(turn.drafts, { force: true });
    const text = takeText(turn.handoff);
    const head = parsed(text, HandoffHead);
    if (code !== RELAUNCH_CODE || text === null || head === null) return code;
    if (head.build !== how.build || keyOf(target) !== started) resume(text, head.id, how);
    const next = parsed(text, RelaunchFile);
    if (next === null) return code;
    quick = how.now() - began < QUICK_MS ? quick + 1 : 0;
    request = next;
  }
}

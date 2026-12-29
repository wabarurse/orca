import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { fail, ok, parseJson, paths, type Result } from "../../config";
import { listConversations, readConversation, saveConversation, writeAtomic } from "../conversations";
import { MISC_ID, MISC_NAME } from "../sync/items";
import { withStorageLock } from "../lock";
import { ensureDataDirs } from "./data";

export type PluginSwitches = { on: string[]; off: string[] };
export type Bubble = { id: string; name: string; directory: string | null; createdAt: string; plugins: PluginSwitches };
const ID = /^bubble-[a-f0-9]{8}$/;

export function bubbleDir(id: string): string {
  if (!ID.test(id)) throw new Error(`invalid bubble id ${JSON.stringify(id)}`);
  return join(paths.bubbles, id);
}
export const writeFileAtomic = writeAtomic;

export async function readJson(file: string): Promise<Result<unknown>> {
  const f = Bun.file(file);
  if (!await f.exists()) return ok(null);
  const parsed = parseJson(await f.text());
  return parsed.ok ? parsed : fail(`${file} is not valid JSON: ${parsed.error}`);
}

export function rows<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row: unknown) => { const parsed = schema.safeParse(row); return parsed.success ? [parsed.data] : []; });
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const BubbleFile = z.object({ name: z.string(), directory: z.string().nullish(), createdAt: z.unknown(), plugins: z.object({ on: z.unknown(), off: z.unknown() }).partial().nullish() });

export async function readBubble(id: string): Promise<Bubble | null> {
  if (!ID.test(id)) return null;
  const json = await readJson(join(bubbleDir(id), "bubble.json"));
  if (!json.ok) return null;
  const raw = BubbleFile.safeParse(json.data);
  if (!raw.success) return null;
  return { id, name: raw.data.name, directory: typeof raw.data.directory === "string" ? raw.data.directory : null, createdAt: typeof raw.data.createdAt === "string" ? raw.data.createdAt : "",
    plugins: { on: strings(raw.data.plugins?.on), off: strings(raw.data.plugins?.off) } };
}

async function writeBubble(bubble: Bubble): Promise<void> {
  await mkdir(bubbleDir(bubble.id), { recursive: true });
  await writeFileAtomic(join(bubbleDir(bubble.id), "bubble.json"), JSON.stringify(bubble, null, 2));
}

export async function peekBubble(conversation: string): Promise<string | null> {
  return (await readConversation(conversation))?.bubble ?? null;
}

export const NO_BUBBLE = "this chat has no bubble (chosen when it was created), so it keeps no shared memory, notebook or behavior";
export const MISC = MISC_NAME;
const MiscFile = z.object({ id: z.string(), retired: z.array(z.string()).catch([]).default([]) });
type MiscPointer = z.infer<typeof MiscFile>;
const miscPointer = (): string => join(paths.bubbles, "misc.json");
const miscLock = (): string => join(paths.runtime, "bubble-locks", "misc");

async function readPointer(): Promise<MiscPointer | null> {
  const pointer = await readJson(miscPointer());
  const pointed = pointer.ok ? MiscFile.safeParse(pointer.data) : null;
  return pointed !== null && pointed.success ? pointed.data : null;
}

async function savePointer(pointer: MiscPointer): Promise<void> {
  await mkdir(paths.bubbles, { recursive: true });
  await writeFileAtomic(miscPointer(), JSON.stringify(pointer));
}

async function repoint(from: string, into: string): Promise<void> {
  for (const chat of (await listConversations()).filter(c => c.bubble === from)) {
    await saveConversation({ ...chat, bubble: into, noBubble: false });
    await ensureDataDirs(chat.id);
  }
}

async function adoptLegacyMisc(legacy: Bubble): Promise<void> {
  const fixed = bubbleDir(MISC_ID);
  if (await readBubble(MISC_ID) !== null) {
    const aside = join(paths.runtime, "replaced-misc", `${MISC_ID}-${Date.now()}`);
    await mkdir(dirname(aside), { recursive: true });
    await rename(fixed, aside);
    await rm(join(paths.root, "sync", `${MISC_ID}.json`), { force: true });
  }
  await rename(bubbleDir(legacy.id), fixed);
  await writeBubble({ ...legacy, id: MISC_ID, name: MISC });
  await repoint(legacy.id, MISC_ID);
}

export async function miscBubble(): Promise<Bubble> {
  return withStorageLock(miscLock(), async (): Promise<Bubble> => {
    const pointer = await readPointer(), retired = pointer?.retired ?? [];
    const legacy = pointer !== null && pointer.id !== MISC_ID && ID.test(pointer.id) ? await readBubble(pointer.id) : null;
    if (legacy !== null) {
      await adoptLegacyMisc(legacy);
      retired.push(legacy.id);
    }
    const found = await readBubble(MISC_ID);
    const bubble: Bubble = found ?? { id: MISC_ID, name: MISC, directory: null, createdAt: new Date().toISOString(), plugins: { on: [], off: [] } };
    if (found === null) await writeBubble(bubble);
    if (pointer === null || pointer.id !== MISC_ID || legacy !== null) await savePointer({ id: MISC_ID, retired: [...new Set(retired)] });
    return bubble;
  });
}

export async function retiredMisc(): Promise<string[]> {
  return (await readPointer())?.retired ?? [];
}

export async function forgetRetiredMisc(id: string): Promise<void> {
  await withStorageLock(miscLock(), async () => {
    const pointer = await readPointer();
    if (pointer !== null) await savePointer({ ...pointer, retired: pointer.retired.filter(entry => entry !== id) });
  });
}

export async function isMisc(id: string): Promise<boolean> {
  if (id === MISC_ID) return true;
  const pointer = await readPointer();
  return pointer !== null && pointer.id === id;
}

export async function joinMisc(conversation: string): Promise<Result<Bubble>> {
  const current = await readConversation(conversation);
  if (current === null) return fail(`no conversation ${conversation}`);
  const bubble = await miscBubble();
  await saveConversation({ ...current, bubble: bubble.id, noBubble: false });
  await ensureDataDirs(conversation);
  return ok(bubble);
}

export async function settleBubble(conversation: string): Promise<Result<Bubble | null>> {
  const current = await readConversation(conversation);
  if (current === null) return fail(`no conversation ${conversation}`);
  if (current.bubble !== null && !current.noBubble) return ok(null);
  return joinMisc(conversation);
}

export async function ensureBubble(conversation: string): Promise<Result<Bubble>> {
  return withStorageLock(join(paths.runtime, "bubble-locks", conversation), async (): Promise<Result<Bubble>> => {
    const current = await readConversation(conversation);
    if (current === null) return fail(`no conversation ${conversation}`);
    if (current.bubble === null || current.noBubble) return joinMisc(conversation);
    const existing = await readBubble(current.bubble);
    if (existing !== null) return ok(existing);
    const bubble: Bubble = { id: current.bubble, name: current.name, directory: current.directory, createdAt: new Date().toISOString(), plugins: { on: [], off: [] } };
    await writeBubble(bubble);
    await ensureDataDirs(conversation);
    return ok(bubble);
  });
}

export async function createBubble(conversation: string, name: string): Promise<Result<Bubble>> {
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || trimmed.length > 60) return fail("a bubble name is 1 to 60 characters");
  const current = await readConversation(conversation);
  if (current === null) return fail(`no conversation ${conversation}`);
  const bubble: Bubble = { id: `bubble-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`, name: trimmed, directory: current.directory, createdAt: new Date().toISOString(), plugins: { on: [], off: [] } };
  await writeBubble(bubble);
  await saveConversation({ ...current, bubble: bubble.id, noBubble: false });
  await ensureDataDirs(conversation);
  return ok(bubble);
}

export async function joinBubble(conversation: string, id: string): Promise<Result<Bubble>> {
  const bubble = await readBubble(id);
  if (bubble === null) return fail(`no bubble ${id}`);
  const current = await readConversation(conversation);
  if (current === null) return fail(`no conversation ${conversation}`);
  await saveConversation({ ...current, bubble: id, noBubble: false });
  await ensureDataDirs(conversation);
  return ok(bubble);
}

export async function listBubbles(): Promise<Bubble[]> {
  const names = await readdir(paths.bubbles).catch((): string[] => []);
  const found = await Promise.all(names.filter(name => ID.test(name)).map(readBubble));
  return found.filter((b): b is Bubble => b !== null).sort((a, b) => a.name.localeCompare(b.name));
}

export function bubbleServes(bubble: Bubble, directory: string): boolean {
  if (bubble.directory === null) return false;
  const root = resolve(bubble.directory), folder = resolve(directory);
  return folder === root || folder.startsWith(`${root}${sep}`);
}

export async function bubblesFor(directory: string): Promise<Bubble[]> {
  return (await listBubbles()).filter(bubble => bubbleServes(bubble, directory));
}

export async function setBubbleDirectory(id: string, directory: string): Promise<Result<Bubble>> {
  const bubble = await readBubble(id);
  if (bubble === null) return fail(`no bubble ${id}`);
  const next = { ...bubble, directory: resolve(directory) };
  await writeBubble(next);
  return ok(next);
}

export async function setBubblePlugin(id: string, plugin: string | readonly string[], state: "on" | "off" | null): Promise<Result<Bubble>> {
  if (!ID.test(id)) return fail(`invalid bubble id ${JSON.stringify(id)}`);
  return withStorageLock(join(bubbleDir(id), ".plugins-lock"), async (): Promise<Result<Bubble>> => {
    const bubble = await readBubble(id);
    if (bubble === null) return fail(`no bubble ${id}`);
    const names = typeof plugin === "string" ? [plugin] : plugin;
    const on = bubble.plugins.on.filter(name => !names.includes(name)), off = bubble.plugins.off.filter(name => !names.includes(name));
    if (state === "on") on.push(...names);
    if (state === "off") off.push(...names);
    const next = { ...bubble, plugins: { on, off } };
    await writeBubble(next);
    return ok(next);
  });
}

export async function renameBubble(id: string, name: string): Promise<Result<Bubble>> {
  const bubble = await readBubble(id);
  if (bubble === null) return fail(`no bubble ${id}`);
  const next = { ...bubble, name };
  await writeBubble(next);
  return ok(next);
}

export async function adoptBubble(id: string, name: string): Promise<Result<Bubble>> {
  if (!ID.test(id)) return fail(`invalid bubble id ${JSON.stringify(id)}`);
  return withStorageLock(join(bubbleDir(id), ".plugins-lock"), async (): Promise<Result<Bubble>> => {
    const existing = await readBubble(id);
    if (existing !== null) return ok(existing);
    const bubble: Bubble = { id, name, directory: null, createdAt: new Date().toISOString(), plugins: { on: [], off: [] } };
    await writeBubble(bubble);
    return ok(bubble);
  });
}

export async function removeBubble(id: string): Promise<void> {
  await rm(bubbleDir(id), { recursive: true, force: true });
}

export async function removeBubbleShared(id: string): Promise<string | null> {
  const root = bubbleDir(id);
  const names = await readdir(root).catch((): string[] => []);
  for (const name of names.filter(entry => entry !== "data")) await rm(join(root, name), { recursive: true, force: true });
  return names.includes("data") ? paths.bubbleData(id) : null;
}

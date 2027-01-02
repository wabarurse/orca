import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { fail, ok, parseJson, paths, type Result } from "../../config";
import { conversationRemains, deleting, listConversations, listDeleting, markDeleting, readConversation, saveConversation, writeAtomic, type Conversation } from "../conversations";
import { MISC_ID, MISC_NAME } from "../sync/items";
import { withStorageLock } from "../lock";
import { ensureDataDirs } from "./data";

export type PluginSwitches = { on: string[]; off: string[] };
export type Bubble = { id: string; name: string; directory: string | null; createdAt: string; plugins: PluginSwitches; mergedInto: string | null };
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
const BubbleFile = z.object({ name: z.string(), directory: z.string().nullish(), createdAt: z.unknown(), plugins: z.object({ on: z.unknown(), off: z.unknown() }).partial().nullish(), mergedInto: z.string().nullable().catch(null).default(null) });

export async function readBubble(id: string): Promise<Bubble | null> {
  if (!ID.test(id)) return null;
  const json = await readJson(join(bubbleDir(id), "bubble.json"));
  if (!json.ok) return null;
  const raw = BubbleFile.safeParse(json.data);
  if (!raw.success) return null;
  return { id, name: raw.data.name, directory: typeof raw.data.directory === "string" ? raw.data.directory : null, createdAt: typeof raw.data.createdAt === "string" ? raw.data.createdAt : "",
    plugins: { on: strings(raw.data.plugins?.on), off: strings(raw.data.plugins?.off) }, mergedInto: raw.data.mergedInto };
}

async function writeBubble(bubble: Bubble): Promise<void> {
  await mkdir(bubbleDir(bubble.id), { recursive: true });
  await writeFileAtomic(join(bubbleDir(bubble.id), "bubble.json"), JSON.stringify(bubble, null, 2));
}

async function changeBubble(id: string, change: (bubble: Bubble) => Promise<Bubble> | Bubble): Promise<Result<Bubble>> {
  if (await readBubble(id) === null) return fail(`no bubble ${id}`);
  return withStorageLock(join(bubbleDir(id), ".plugins-lock"), async (): Promise<Result<Bubble>> => {
    const bubble = await readBubble(id);
    if (bubble === null) return fail(`no bubble ${id}`);
    const next = await change(bubble);
    if (next !== bubble) await writeBubble(next);
    return ok(next);
  });
}

export const membershipLock = (conversation: string): string => join(paths.runtime, "bubble-locks", `chat-${conversation}`);

export async function moveChat(conversation: string, bubble: string): Promise<Result<null>> {
  return withStorageLock(membershipLock(conversation), async (): Promise<Result<null>> => {
    const current = await readConversation(conversation);
    if (current === null) return fail(`no conversation ${conversation}`);
    if (await deleting(conversation)) return fail(`${current.name} is being deleted`);
    await saveConversation({ ...current, bubble, noBubble: false });
    return ok(null);
  });
}

export async function markDeletingIn(conversation: string, bubble: string): Promise<Result<"marked" | "left">> {
  return withStorageLock(membershipLock(conversation), async (): Promise<Result<"marked" | "left">> => {
    if ((await readConversation(conversation))?.bubble !== bubble) return ok("left");
    const marked = await markDeleting(conversation);
    return marked.ok ? ok("marked") : marked;
  });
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
    if ((await moveChat(chat.id, into)).ok) await ensureDataDirs(chat.id);
  }
}

const syncAnew = (id: string): Promise<void> => rm(join(paths.root, "sync", `${id}.json`), { force: true });

async function adoptLegacyMisc(legacy: Bubble): Promise<void> {
  const fixed = bubbleDir(MISC_ID);
  if (await readBubble(MISC_ID) !== null) {
    const aside = join(paths.runtime, "replaced-misc", `${MISC_ID}-${Date.now()}`);
    await mkdir(dirname(aside), { recursive: true });
    await rename(fixed, aside);
  }
  await syncAnew(MISC_ID);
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
    const bubble: Bubble = found ?? { id: MISC_ID, name: MISC, directory: null, createdAt: new Date().toISOString(), plugins: { on: [], off: [] }, mergedInto: null };
    if (found === null) { await syncAnew(MISC_ID); await writeBubble(bubble); }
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
  const moved = await moveChat(conversation, bubble.id);
  if (!moved.ok) return moved;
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
    const bubble: Bubble = { id: current.bubble, name: current.name, directory: current.directory, createdAt: new Date().toISOString(), plugins: { on: [], off: [] }, mergedInto: null };
    await syncAnew(bubble.id);
    await writeBubble(bubble);
    await ensureDataDirs(conversation);
    return ok(bubble);
  });
}

export async function newBubble(name: string): Promise<{ created: boolean; ids: string[] }> {
  if (name === MISC) return { created: false, ids: [(await miscBubble()).id] };
  return withStorageLock(join(paths.runtime, "bubble-locks", "create"), async () => {
    const existing = (await listBubbles()).filter(b => b.name === name || b.id === name).map(b => b.id);
    if (existing.length > 0) return { created: false, ids: existing };
    const id = `bubble-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    await writeBubble({ id, name, directory: null, createdAt: new Date().toISOString(), plugins: { on: [], off: [] }, mergedInto: null });
    return { created: true, ids: [id] };
  });
}

export async function createBubble(conversation: string, name: string): Promise<Result<Bubble>> {
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || trimmed.length > 60) return fail("a bubble name is 1 to 60 characters");
  const current = await readConversation(conversation);
  if (current === null) return fail(`no conversation ${conversation}`);
  const bubble: Bubble = { id: `bubble-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`, name: trimmed, directory: current.directory, createdAt: new Date().toISOString(), plugins: { on: [], off: [] }, mergedInto: null };
  await writeBubble(bubble);
  const moved = await moveChat(conversation, bubble.id);
  if (!moved.ok) { await rm(bubbleDir(bubble.id), { recursive: true, force: true }); return moved; }
  await ensureDataDirs(conversation);
  return ok(bubble);
}

export async function joinBubble(conversation: string, id: string): Promise<Result<Bubble>> {
  const bubble = await readBubble(id);
  if (bubble === null) return fail(`no bubble ${id}`);
  if (await readDeletion(id) !== null) return fail(`${bubble.name} is being deleted`);
  const moved = await moveChat(conversation, id);
  if (!moved.ok) return moved;
  if ((await readBubble(id))?.mergedInto !== null) await changeBubble(id, current => ({ ...current, mergedInto: null }));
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

export function mergedAway(bubble: Bubble, bubbles: readonly Bubble[], chats: readonly Conversation[]): boolean {
  return bubbles.some(b => b.id === bubble.mergedInto) && !chats.some(c => c.bubble === bubble.id);
}

export async function bubblesFor(directory: string): Promise<Bubble[]> {
  const [bubbles, chats] = await Promise.all([listBubbles(), listConversations()]);
  const served = bubbles.filter(bubble => bubbleServes(bubble, directory) && !mergedAway(bubble, bubbles, chats));
  const leaving = await Promise.all(served.map(bubble => readDeletion(bubble.id)));
  return served.filter((_, i) => leaving[i] === null);
}

export async function setBubbleDirectory(id: string, directory: string): Promise<Result<Bubble>> {
  return changeBubble(id, bubble => ({ ...bubble, directory: resolve(directory) }));
}

export async function setBubblePlugin(id: string, plugin: string | readonly string[], state: "on" | "off" | null): Promise<Result<Bubble>> {
  if (!ID.test(id)) return fail(`invalid bubble id ${JSON.stringify(id)}`);
  return changeBubble(id, bubble => {
    const names = typeof plugin === "string" ? [plugin] : plugin;
    const on = bubble.plugins.on.filter(name => !names.includes(name)), off = bubble.plugins.off.filter(name => !names.includes(name));
    if (state === "on") on.push(...names);
    if (state === "off") off.push(...names);
    return { ...bubble, plugins: { on, off } };
  });
}

export async function renameBubble(id: string, name: string): Promise<Result<Bubble>> {
  return changeBubble(id, bubble => ({ ...bubble, name }));
}

export async function markMerged(id: string, into: string): Promise<Result<Bubble>> {
  return changeBubble(id, async bubble => (await listConversations()).some(c => c.bubble === id) ? bubble : { ...bubble, mergedInto: into });
}

const deletionFile = (id: string): string => join(bubbleDir(id), "deleting");
const DeletionFile = z.object({ chats: z.array(z.string()) });

export async function readDeletion(id: string): Promise<string[] | null> {
  if (!ID.test(id) || !await Bun.file(deletionFile(id)).exists()) return null;
  const json = await readJson(deletionFile(id));
  const parsed = json.ok ? DeletionFile.safeParse(json.data) : null;
  return parsed !== null && parsed.success ? parsed.data.chats : [];
}

export async function writeDeletion(id: string, chats: readonly string[]): Promise<void> {
  await writeFileAtomic(deletionFile(id), JSON.stringify({ chats }));
}

export async function clearDeletion(id: string): Promise<void> {
  await rm(deletionFile(id), { force: true });
}

export async function leavingChats(id: string): Promise<string[]> {
  const recorded = await Promise.all((await readDeletion(id) ?? []).map(async chat => await deletingLeft(chat) ? [chat] : []));
  const marked = (await listDeleting()).filter(c => c.bubble === id).map(c => c.id);
  return [...new Set([...recorded.flat(), ...marked])];
}

const deletingLeft = async (chat: string): Promise<boolean> => {
  const meta = await readConversation(chat);
  return meta === null && (await conversationRemains(chat)).length > 0;
};

export async function adoptBubble(id: string, name: string): Promise<Result<Bubble>> {
  if (!ID.test(id)) return fail(`invalid bubble id ${JSON.stringify(id)}`);
  return withStorageLock(join(bubbleDir(id), ".plugins-lock"), async (): Promise<Result<Bubble>> => {
    const existing = await readBubble(id);
    if (existing !== null) return ok(existing);
    const bubble: Bubble = { id, name, directory: null, createdAt: new Date().toISOString(), plugins: { on: [], off: [] }, mergedInto: null };
    await writeBubble(bubble);
    return ok(bubble);
  });
}

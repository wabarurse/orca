import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { paths, parseJson } from "../../config";
import { listConversations, writeAtomic } from "../conversations";
import { withStorageLock } from "../lock";
import {
  BEHAVIOR, LIMITS, PAGE_ID, adoptBubble, behavior, bubbleDir, dropPage, listBubbles, memoryNodes, pageContent, pageIndex, pageInfo, readBubble, renameBubble,
  setBubbleDirectory, setBubblePlugin, storeSyncedPage, updateBehavior, updateNodes, validNodeId, type BehaviorLine, type MemoryNode, type NodePlan, type Page,
} from "../bubbles";
import { hashText, PLUGIN, USER_SCOPE, type Item } from "./items";

export type LocalItem = { key: string; hash: string; editedMs: number | null; body: () => Promise<string | null> };
export type Applied = { warnings: string[]; failed: string[]; skipped: string[] };
type Sink = Applied;

export const SYSTEM_PROMPT = "file:system-prompt.md";
const BUBBLE_PREFIXES = ["meta:name", "meta:remote", "plug:", "beh:", "mem:", "page:"];
const REMOTE_TTL_MS = 60_000;
const systemPromptFile = (): string => paths.systemPrompt;
const bubbleFile = (scope: string): string => join(bubbleDir(scope), "bubble.json");

export const syncsKey = (scope: string, key: string): boolean => scope === USER_SCOPE ? key === SYSTEM_PROMPT : BUBBLE_PREFIXES.some(prefix => key === prefix || (prefix.endsWith(":") && key.startsWith(prefix)));
export const keepsWhenMissing = (key: string): boolean => key === "meta:remote" || key.startsWith("page:");

const when = (text: string): number | null => { const ms = Date.parse(text); return Number.isFinite(ms) ? ms : null; };
const fileTime = async (file: string): Promise<number | null> => await Bun.file(file).exists() ? Bun.file(file).lastModified : null;
const textItem = (key: string, body: string, editedMs: number | null): LocalItem => ({ key, hash: hashText(body), editedMs, body: () => Promise.resolve(body) });
const entryKey = (e: MemoryNode["entries"][number]): string => hashText(JSON.stringify([e.text, e.at, e.author, e.sources])).slice(0, 16);

const remotes = new Map<string, { at: number; value: string | null }>();
export async function gitRemote(directory: string): Promise<string | null> {
  const cached = remotes.get(directory);
  if (cached !== undefined && Date.now() - cached.at < REMOTE_TTL_MS) return cached.value;
  const run = Bun.spawn(["git", "-C", directory, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" });
  const [text, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  const value = code === 0 ? remoteName(text.trim()) : null;
  remotes.set(directory, { at: Date.now(), value });
  return value;
}

function remoteName(raw: string): string | null {
  const url = raw.replace(/\.git$/, "").replace(/\/$/, "");
  const scp = /^[^@/]+@([^:]+):(.+)$/.exec(url);
  if (scp !== null) return `${scp[1] ?? ""}/${scp[2] ?? ""}`.toLowerCase();
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return parsed === null ? null : `${parsed.hostname}${parsed.pathname}`.toLowerCase();
}

async function behaviorItems(scope: string): Promise<LocalItem[]> {
  const edited = await fileTime(join(bubbleDir(scope), "behavior.json"));
  return (await behavior({ kind: "bubble", bubble: scope })).map(row => textItem(`beh:${row.key}`, JSON.stringify({ text: row.text, confidence: row.confidence, source: row.source, quote: row.quote, at: row.at }), edited));
}

function memoryItems(nodes: readonly MemoryNode[]): LocalItem[] {
  const items: LocalItem[] = [];
  for (const node of nodes) {
    const edited = when(node.updated);
    if (node.summary !== "") items.push(textItem(`mem:${node.id}#head`, JSON.stringify({ title: node.title, summary: node.summary, keywords: node.keywords }), edited));
    for (const e of node.entries) items.push(textItem(`mem:${node.id}#e:${entryKey(e)}`, JSON.stringify({ text: e.text, at: e.at, author: e.author, sources: e.sources, retired: e.retired }), edited));
  }
  return items;
}

const contentHashes = new Map<string, { size: number; mtimeMs: number; hash: string }>();

async function pageItem(scope: string, page: Page): Promise<LocalItem | null> {
  const info = await pageInfo(scope, page);
  if (info === null) return null;
  const meta = { title: page.title, summary: page.summary, author: page.author, createdAt: page.createdAt };
  const id = `${scope}/${page.id}`, known = contentHashes.get(id);
  let hash = known !== undefined && known.size === info.size && known.mtimeMs === info.mtimeMs ? known.hash : null;
  if (hash === null) {
    const content = await pageContent(scope, page);
    if (content === null) return null;
    hash = hashText(content);
    contentHashes.set(id, { size: info.size, mtimeMs: info.mtimeMs, hash });
  }
  return { key: `page:${page.id}`, hash: hashText(JSON.stringify({ id: page.id, content: hash, ...meta })), editedMs: when(page.createdAt), body: async () => {
    const content = await pageContent(scope, page);
    return content === null ? null : JSON.stringify({ ...meta, content });
  } };
}

async function bubbleItems(scope: string): Promise<LocalItem[]> {
  const bubble = await readBubble(scope);
  if (bubble === null) return [];
  const edited = await fileTime(bubbleFile(scope));
  const items: LocalItem[] = [textItem("meta:name", JSON.stringify(bubble.name), edited)];
  const remote = bubble.directory === null ? null : await gitRemote(bubble.directory);
  if (remote !== null) items.push(textItem("meta:remote", JSON.stringify(remote), edited));
  for (const name of bubble.plugins.on) items.push(textItem(`plug:${name}`, JSON.stringify("on"), edited));
  for (const name of bubble.plugins.off) items.push(textItem(`plug:${name}`, JSON.stringify("off"), edited));
  items.push(...await behaviorItems(scope), ...memoryItems(await memoryNodes(scope)));
  const pages = await pageIndex(scope);
  for (const page of pages.ok ? pages.data : []) {
    const item = await pageItem(scope, page);
    if (item !== null) items.push(item);
  }
  return items;
}

export async function localItems(scope: string): Promise<LocalItem[]> {
  if (scope !== USER_SCOPE) return bubbleItems(scope);
  const prompt = Bun.file(systemPromptFile());
  return await prompt.exists() ? [textItem(SYSTEM_PROMPT, JSON.stringify(await prompt.text()), prompt.lastModified)] : [];
}

const Head = z.object({ title: z.string(), summary: z.string(), keywords: z.array(z.string()) });
const EntryBody = z.object({ text: z.string(), at: z.string(), author: z.string(), sources: z.array(z.string()), retired: z.string().nullable() });
const LineBody = z.object({ text: z.string(), confidence: z.enum(["explicit", "tentative"]), source: z.string(), quote: z.string(), at: z.string() });
const PageBody = z.object({ title: z.string(), summary: z.string(), author: z.string(), createdAt: z.string(), content: z.string() });

type Body<T> = { state: "value"; value: T } | { state: "deleted" } | { state: "invalid" };

function body<T>(item: Item, schema: z.ZodType<T>): Body<T> {
  if (item.deleted) return { state: "deleted" };
  if (item.body === null) return { state: "invalid" };
  const raw = parseJson(item.body);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? { state: "value", value: parsed.data } : { state: "invalid" };
}

const refuse = (sink: Sink, scope: string, item: Item, why: string): void => { sink.skipped.push(item.key); sink.warnings.push(`${scope}: ${item.key}: ${why}`); };
const lose = (sink: Sink, scope: string, item: Item, why: string): void => { sink.failed.push(item.key); sink.warnings.push(`${scope}: ${item.key}: ${why}`); };

async function folderForRemote(remote: string): Promise<string | null> {
  const candidates = new Set([process.cwd(), ...(await listConversations()).map(c => c.directory), ...(await listBubbles()).flatMap(b => b.directory === null ? [] : [b.directory])]);
  for (const folder of candidates) if (await gitRemote(folder) === remote) return resolve(folder);
  return null;
}

function behaviorChanges(scope: string, items: Item[], sink: Sink): Map<string, BehaviorLine | null> {
  const changes = new Map<string, BehaviorLine | null>();
  for (const item of items) {
    const key = item.key.slice("beh:".length), line = body(item, LineBody);
    if (line.state === "invalid") refuse(sink, scope, item, "unreadable behavior line; kept as it was");
    else changes.set(key, line.state === "value" ? { key, ...line.value } : null);
  }
  return changes;
}

async function applyBehavior(scope: string, items: Item[], sink: Sink): Promise<void> {
  if (items.length === 0) return;
  const changes = behaviorChanges(scope, items, sink);
  const done = await updateBehavior({ kind: "bubble", bubble: scope }, current => {
    const rows = new Map(current.map(row => [row.key, row]));
    for (const [key, line] of changes) { if (line === null) rows.delete(key); else rows.set(key, line); }
    if (rows.size > BEHAVIOR.lines) sink.warnings.push(`${scope}: ${rows.size} behavior lines, over the limit of ${BEHAVIOR.lines}; all were kept, forget some`);
    return [...rows.values()];
  });
  if (!done.ok) { sink.warnings.push(`${scope}: behavior: ${done.error}`); sink.failed.push(...items.map(item => item.key).filter(key => !sink.skipped.includes(key))); }
}

type NodeChange = { id: string; items: Item[] };

function nodeChanges(items: Item[], sink: Sink, scope: string): NodeChange[] {
  const byNode = new Map<string, Item[]>();
  for (const item of items) {
    const id = item.key.slice("mem:".length).split("#")[0] ?? "";
    if (!validNodeId(id) || !/#(?:head|e:[a-f0-9]{16})$/.test(item.key)) { refuse(sink, scope, item, "not a valid memory item"); continue; }
    byNode.set(id, [...byNode.get(id) ?? [], item]);
  }
  return [...byNode].map(([id, list]) => ({ id, items: list }));
}

type Parts = { head: z.infer<typeof Head> | null; entries: Map<string, MemoryNode["entries"][number]> };

function foldItem(parts: Parts, id: string, item: Item, sink: Sink, scope: string): void {
  const part = item.key.slice(`mem:${id}#`.length);
  if (part === "head") {
    const next = body(item, Head);
    if (next.state === "invalid") refuse(sink, scope, item, "unreadable node head; kept as it was");
    else parts.head = next.state === "value" ? next.value : null;
    return;
  }
  const entry = body(item, EntryBody), name = part.slice("e:".length);
  if (entry.state === "invalid") refuse(sink, scope, item, "unreadable memory entry; kept as it was");
  else if (entry.state === "deleted") parts.entries.delete(name);
  else parts.entries.set(name, entry.value);
}

function mergeNode(old: MemoryNode | null, change: NodeChange, sink: Sink, scope: string, at: string): MemoryNode | "remove" | null {
  const parts: Parts = { head: old === null ? null : { title: old.title, summary: old.summary, keywords: old.keywords }, entries: new Map((old?.entries ?? []).map(e => [entryKey(e), e])) };
  for (const item of change.items) foldItem(parts, change.id, item, sink, scope);
  if (parts.head === null && parts.entries.size === 0) return old === null ? null : "remove";
  const sorted = [...parts.entries.values()].sort((a, b) => a.at.localeCompare(b.at));
  const active = sorted.filter(e => e.retired === null).length;
  if (active > LIMITS.active) sink.warnings.push(`${scope}: ${change.id} holds ${active} current entries (limit ${LIMITS.active}); all were kept`);
  return { id: change.id, title: parts.head?.title ?? change.id, summary: parts.head?.summary ?? "", keywords: parts.head?.keywords ?? [], updated: at, revision: (old?.revision ?? 0) + 1, entries: sorted };
}

async function applyMemory(scope: string, items: Item[], sink: Sink): Promise<void> {
  const changes = nodeChanges(items, sink, scope), at = new Date().toISOString();
  if (changes.length === 0) return;
  const done = await updateNodes(scope, (current): NodePlan => {
    const existing = new Map(current.map(node => [node.id, node])), plan: NodePlan = { write: [], remove: [] };
    for (const change of changes) {
      const merged = mergeNode(existing.get(change.id) ?? null, change, sink, scope, at);
      if (merged === "remove") plan.remove.push(change.id);
      else if (merged !== null) plan.write.push(merged);
    }
    return plan;
  });
  if (!done.ok) { sink.warnings.push(`${scope}: memory: ${done.error}`); sink.failed.push(...changes.flatMap(change => change.items.map(item => item.key)).filter(key => !sink.skipped.includes(key))); }
}

async function applyMeta(scope: string, items: Item[], sink: Sink): Promise<boolean> {
  const name = items.find(item => item.key === "meta:name");
  const named = name === undefined ? null : body(name, z.string());
  if (name !== undefined && named?.state === "invalid") refuse(sink, scope, name, "unreadable name; kept as it was");
  const fallback = named?.state === "value" ? named.value : scope;
  if (await readBubble(scope) === null) {
    const adopted = await adoptBubble(scope, fallback);
    if (!adopted.ok) { sink.warnings.push(adopted.error); return false; }
  } else if (named?.state === "value") await renameBubble(scope, named.value);
  const remote = items.find(item => item.key === "meta:remote");
  const url = remote === undefined ? null : body(remote, z.string());
  if (remote !== undefined && url?.state === "invalid") refuse(sink, scope, remote, "unreadable folder; kept as it was");
  if (url?.state === "value" && (await readBubble(scope))?.directory === null) {
    const folder = await folderForRemote(url.value);
    if (folder !== null) await setBubbleDirectory(scope, folder);
  }
  return true;
}

async function applySwitches(scope: string, items: Item[], sink: Sink): Promise<void> {
  for (const item of items) {
    const plugin = item.key.slice("plug:".length), state = body(item, z.enum(["on", "off"]));
    if (!PLUGIN.test(plugin) || state.state === "invalid") { refuse(sink, scope, item, "unreadable plugin switch; kept as it was"); continue; }
    const done = await setBubblePlugin(scope, plugin, state.state === "value" ? state.value : null);
    if (!done.ok) lose(sink, scope, item, done.error);
  }
}

async function applyPages(scope: string, items: Item[], sink: Sink): Promise<void> {
  for (const item of items) {
    const id = item.key.slice("page:".length), page = body(item, PageBody);
    if (!PAGE_ID.test(id) || page.state === "invalid") { refuse(sink, scope, item, "not a valid notebook page; ignored"); continue; }
    const done = page.state === "value" ? await storeSyncedPage(scope, { id, ...page.value }) : await dropPage(scope, id);
    if (!done.ok) lose(sink, scope, item, done.error);
  }
}

async function applyPrompt(item: Item, sink: Sink): Promise<void> {
  const text = body(item, z.string());
  if (text.state === "invalid") { refuse(sink, USER_SCOPE, item, "unreadable system prompt; kept as it was"); return; }
  await withStorageLock(`${systemPromptFile()}.lock`, async () => {
    if (text.state === "deleted") await rm(systemPromptFile(), { force: true });
    else await writeAtomic(systemPromptFile(), text.value);
  });
}

const group = (items: Item[], prefix: string): Item[] => items.filter(item => item.key.startsWith(prefix));

export async function applyItems(scope: string, all: Item[]): Promise<Applied> {
  const sink: Sink = { warnings: [], failed: [], skipped: [] }, items = all.filter(item => syncsKey(scope, item.key));
  if (items.length === 0) return sink;
  if (scope === USER_SCOPE) {
    for (const item of items) await applyPrompt(item, sink);
    return sink;
  }
  if (!await applyMeta(scope, items.filter(item => item.key.startsWith("meta:")), sink)) { sink.failed.push(...items.map(item => item.key)); return sink; }
  await applySwitches(scope, group(items, "plug:"), sink);
  await applyPages(scope, group(items, "page:"), sink);
  await applyBehavior(scope, group(items, "beh:"), sink);
  await applyMemory(scope, group(items, "mem:"), sink);
  return sink;
}

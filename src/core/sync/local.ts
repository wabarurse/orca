import { rm, stat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { paths, parseJson } from "../../config";
import { listConversations, writeAtomic } from "../conversations";
import { withStorageLock } from "../lock";
import {
  BEHAVIOR, LIMITS, adoptBubble, behavior, dropPage, listBubbles, memoryNodes, pageContent, pageIndex, readBubble, removeNodes, renameBubble,
  replaceNodes, restoreBehavior, setBubbleDirectory, setBubblePlugin, storeSyncedPage, type BehaviorLine, type BehaviorScope, type MemoryNode,
} from "../bubbles";
import { hashText, USER_SCOPE, type Item } from "./items";

export type LocalItem = { key: string; hash: string; body: () => Promise<string | null> };
export type Applied = { warnings: string[] };

const SYSTEM_PROMPT = "file:system-prompt.md";
const systemPromptFile = (): string => paths.systemPrompt;
const scopeOf = (scope: string): BehaviorScope => ({ kind: "bubble", bubble: scope });

export const syncsKey = (scope: string, key: string): boolean => scope === USER_SCOPE ? key === SYSTEM_PROMPT : !key.startsWith("file:");

export const keepsWhenMissing = (key: string): boolean => key === "meta:remote" || key.startsWith("page:");

const now = (body: string): LocalItem["body"] => () => Promise.resolve(body);
const textItem = (key: string, body: string): LocalItem => ({ key, hash: hashText(body), body: now(body) });
const entryKey = (e: MemoryNode["entries"][number]): string => hashText(JSON.stringify([e.text, e.at, e.author, e.sources])).slice(0, 16);

const behaviorItems = async (scope: string): Promise<LocalItem[]> =>
  (await behavior(scopeOf(scope))).map(row => textItem(`beh:${row.key}`, JSON.stringify({ text: row.text, confidence: row.confidence, source: row.source, quote: row.quote, at: row.at })));

export async function gitRemote(directory: string): Promise<string | null> {
  const run = Bun.spawn(["git", "-C", directory, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" });
  const [text, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  if (code !== 0) return null;
  const url = text.trim().replace(/\.git$/, "").replace(/\/$/, "");
  const scp = /^[^@/]+@([^:]+):(.+)$/.exec(url);
  if (scp !== null) return `${scp[1] ?? ""}/${scp[2] ?? ""}`.toLowerCase();
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return parsed === null ? null : `${parsed.hostname}${parsed.pathname}`.toLowerCase();
}

export async function localItems(scope: string): Promise<LocalItem[]> {
  if (scope === USER_SCOPE) {
    const prompt = Bun.file(systemPromptFile());
    return await prompt.exists() ? [textItem(SYSTEM_PROMPT, JSON.stringify(await prompt.text()))] : [];
  }
  const bubble = await readBubble(scope);
  if (bubble === null) return [];
  const items: LocalItem[] = [textItem("meta:name", JSON.stringify(bubble.name))];
  const remote = bubble.directory === null ? null : await gitRemote(bubble.directory);
  if (remote !== null) items.push(textItem("meta:remote", JSON.stringify(remote)));
  for (const name of bubble.plugins.on) items.push(textItem(`plug:${name}`, JSON.stringify("on")));
  for (const name of bubble.plugins.off) items.push(textItem(`plug:${name}`, JSON.stringify("off")));
  items.push(...await behaviorItems(scope));
  for (const node of await memoryNodes(scope)) {
    items.push(textItem(`mem:${node.id}#head`, JSON.stringify({ title: node.title, summary: node.summary, keywords: node.keywords })));
    for (const e of node.entries) items.push(textItem(`mem:${node.id}#e:${entryKey(e)}`, JSON.stringify({ text: e.text, at: e.at, author: e.author, sources: e.sources, retired: e.retired })));
  }
  const pages = await pageIndex(scope);
  for (const page of pages.ok ? pages.data : []) {
    const meta = { title: page.title, summary: page.summary, author: page.author, createdAt: page.createdAt };
    items.push({ key: `page:${page.id}`, hash: hashText(JSON.stringify({ id: page.id, bytes: page.bytes, ...meta })), body: async () => {
      const content = await pageContent(scope, page);
      return content === null ? null : JSON.stringify({ ...meta, content });
    } });
  }
  return items;
}

const Head = z.object({ title: z.string(), summary: z.string(), keywords: z.array(z.string()) });
const EntryBody = z.object({ text: z.string(), at: z.string(), author: z.string(), sources: z.array(z.string()), retired: z.string().nullable() });
const LineBody = z.object({ text: z.string(), confidence: z.enum(["explicit", "tentative"]), source: z.string(), quote: z.string(), at: z.string() });
const PageBody = z.object({ title: z.string(), summary: z.string(), author: z.string(), createdAt: z.string(), content: z.string() });

function body<T>(item: Item, schema: z.ZodType<T>): T | null {
  if (item.body === null) return null;
  const raw = parseJson(item.body);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? parsed.data : null;
}
const stringBody = (item: Item): string | null => body(item, z.string());

async function folderForRemote(remote: string): Promise<string | null> {
  const candidates = new Set([process.cwd(), ...(await listConversations()).map(c => c.directory), ...(await listBubbles()).flatMap(b => b.directory === null ? [] : [b.directory])]);
  for (const folder of candidates) if (await gitRemote(folder) === remote) return resolve(folder);
  return null;
}

async function applyBehavior(scope: string, items: Item[], warnings: string[]): Promise<void> {
  if (items.length === 0) return;
  const rows = new Map((await behavior(scopeOf(scope))).map(row => [row.key, row]));
  for (const item of items) {
    const key = item.key.slice("beh:".length), line = item.deleted ? null : body(item, LineBody);
    if (line === null) rows.delete(key); else rows.set(key, { key, ...line });
  }
  const next: BehaviorLine[] = [...rows.values()];
  if (next.length > BEHAVIOR.lines) warnings.push(`${scope}: ${next.length} behavior lines, over the limit of ${BEHAVIOR.lines}; all were kept, forget some`);
  const written = await restoreBehavior(scopeOf(scope), next);
  if (!written.ok) warnings.push(`${scope}: behavior: ${written.error}`);
}

async function applyMemory(scope: string, items: Item[], warnings: string[]): Promise<void> {
  if (items.length === 0) return;
  const byNode = new Map<string, Item[]>();
  for (const item of items) {
    const node = item.key.slice("mem:".length).split("#")[0] ?? "";
    byNode.set(node, [...byNode.get(node) ?? [], item]);
  }
  const existing = new Map((await memoryNodes(scope)).map(node => [node.id, node]));
  const write: MemoryNode[] = [], remove: string[] = [], at = new Date().toISOString();
  for (const [id, changes] of byNode) {
    const old = existing.get(id) ?? null;
    let head: z.infer<typeof Head> | null = old === null ? null : { title: old.title, summary: old.summary, keywords: old.keywords };
    const entries = new Map((old?.entries ?? []).map(e => [entryKey(e), e]));
    for (const item of changes) {
      const part = item.key.slice(`mem:${id}#`.length);
      if (part === "head") { head = item.deleted ? null : body(item, Head) ?? head; continue; }
      const entry = item.deleted ? null : body(item, EntryBody);
      if (entry === null) entries.delete(part.slice("e:".length)); else entries.set(part.slice("e:".length), entry);
    }
    if (head === null && entries.size === 0) { if (old !== null) remove.push(id); continue; }
    const sorted = [...entries.values()].sort((a, b) => a.at.localeCompare(b.at));
    const active = sorted.filter(e => e.retired === null).length;
    if (active > LIMITS.active) warnings.push(`${scope}: ${id} holds ${active} current entries (limit ${LIMITS.active}); all were kept`);
    write.push({ id, title: head?.title ?? id, summary: head?.summary ?? "", keywords: head?.keywords ?? [], updated: at, revision: (old?.revision ?? 0) + 1, entries: sorted });
  }
  if (write.length > 0) { const done = await replaceNodes(scope, write); if (!done.ok) warnings.push(`${scope}: memory: ${done.error}`); }
  if (remove.length > 0) { const done = await removeNodes(scope, remove); if (!done.ok) warnings.push(`${scope}: memory: ${done.error}`); }
}

async function applyBubble(scope: string, items: Item[], warnings: string[]): Promise<void> {
  const name = items.find(item => item.key === "meta:name");
  const named = name === undefined ? null : stringBody(name);
  if (await readBubble(scope) === null) {
    const adopted = await adoptBubble(scope, named ?? scope);
    if (!adopted.ok) { warnings.push(adopted.error); return; }
  } else if (named !== null) await renameBubble(scope, named);
  const remote = items.find(item => item.key === "meta:remote");
  const url = remote === undefined ? null : stringBody(remote);
  if (url !== null && (await readBubble(scope))?.directory === null) {
    const folder = await folderForRemote(url);
    if (folder !== null) await setBubbleDirectory(scope, folder);
  }
  for (const item of items.filter(i => i.key.startsWith("plug:"))) {
    const state = item.deleted ? null : stringBody(item);
    await setBubblePlugin(scope, item.key.slice("plug:".length), state === "on" ? "on" : state === "off" ? "off" : null);
  }
  for (const item of items.filter(i => i.key.startsWith("page:"))) {
    const id = item.key.slice("page:".length), page = item.deleted ? null : body(item, PageBody);
    const done = page === null ? await dropPage(scope, id) : await storeSyncedPage(scope, { id, ...page });
    if (!done.ok) warnings.push(`${scope}: ${id}: ${done.error}`);
  }
  await applyMemory(scope, items.filter(i => i.key.startsWith("mem:")), warnings);
}

export async function applyItems(scope: string, items: Item[]): Promise<Applied> {
  const warnings: string[] = [];
  if (items.length === 0) return { warnings };
  if (scope !== USER_SCOPE) await applyBubble(scope, items, warnings);
  if (scope !== USER_SCOPE) await applyBehavior(scope, items.filter(i => i.key.startsWith("beh:")), warnings);
  const prompt = items.find(item => item.key === SYSTEM_PROMPT);
  if (scope === USER_SCOPE && prompt !== undefined) {
    await withStorageLock(`${systemPromptFile()}.lock`, async () => {
      const text = prompt.deleted ? null : stringBody(prompt);
      if (text === null) await rm(systemPromptFile(), { force: true });
      else await writeAtomic(systemPromptFile(), text);
    });
  }
  return { warnings };
}

export async function newestWrite(scope: string): Promise<number> {
  const root = scope === USER_SCOPE ? null : join(paths.bubbles, scope);
  if (root === null) {
    const times = await Promise.all([systemPromptFile()].map(file => stat(file).then(s => s.mtimeMs, () => 0)));
    return Math.max(0, ...times);
  }
  let newest = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === "data" || entry.name.endsWith("-lock") || entry.name.endsWith(".lock")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else newest = Math.max(newest, await stat(path).then(s => s.mtimeMs, () => 0));
    }
  };
  await walk(root);
  return newest;
}

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../src/config/result";
import { hashText, MISC_ID, memoryEntryKey, pageItemHash } from "../src/core/sync/items";
import type { Db } from "./db";
import { pageRows, readItem, readItems, resolveBubble, serverBubbles, writeItems, type Bubble, type Change, type Stored } from "./store";

export type ToolSpec = { name: string; description: string; inputSchema: { type: "object"; properties: Record<string, object>; required: string[] } };
export type ToolCtx = { sql: Db; author: string };
type Text = Result<string, string>;

const BRANCHES = ["goals", "decisions", "how-it-works", "expected-behavior", "tried-and-rejected", "open-questions", "work-log"];
const NODE_ID = new RegExp(`^(?:overview|(?:${BRANCHES.join("|")})(?:/[a-z0-9][a-z0-9-]{0,60}){1,3})$`);
const LIMITS = { title: 80, summary: 200, entry: 700, keywords: 12, keyword: 40, sources: 8, source: 200, active: 40 };
const NOTEBOOK = { title: 120, summary: 240, page: 8 * 1024 * 1024, read: 24_000, matches: 60 };
const BEHAVIOR = { lines: 20, text: 200 };
const BEHAVIOR_KEY = /^[a-zA-Z0-9._-]{1,100}$/;
const PAGE_ID = /^page-[a-f0-9]{8}$/;

const bubbleProp = { bubble: { type: "string", description: "Bubble name or id; default: misc." } };
const strings = (max: number): object => ({ type: "array", minItems: 1, maxItems: max, items: { type: "string" } });

export const TOOLS: ToolSpec[] = [
  { name: "bubbles", description: "List the bubbles (id and name). Every other tool takes an optional bubble, default misc.", inputSchema: { type: "object", properties: {}, required: [] } },
  { name: "memory", description: `A bubble's shared knowledge: ${BRANCHES.join(", ")}, plus an overview. search: several phrasings at once. read: up to 6 node ids. list: every node of one branch. write: add dated entries to a node or create one (title and summary); when a new fact replaces an old one, retire the old entry in the same call, passing the revision.`,
    inputSchema: { type: "object", properties: {
      ...bubbleProp,
      action: { type: "string", enum: ["search", "read", "list", "write"] },
      queries: strings(5), ids: strings(6),
      branch: { type: "string", enum: BRANCHES },
      node: { type: "string", description: "write: the node id, overview or <branch>/<slug>." },
      title: { type: "string" }, summary: { type: "string" },
      keywords: { type: "array", maxItems: 12, items: { type: "string" } },
      add: { type: "array", maxItems: 8, items: { type: "object", properties: { text: { type: "string" }, sources: { type: "array", maxItems: 8, items: { type: "string" } } }, required: ["text"] } },
      retire: { type: "array", maxItems: 20, items: { type: "integer", minimum: 0 } },
      revision: { type: "integer", minimum: 1 },
    }, required: ["action"] } },
  { name: "notebook", description: "A bubble's notebook of longer pages. list: titles and one-line summaries, newest first. read: a line range of a page. query: only the lines matching a pattern. put: save text with a title and a summary saying what it holds.",
    inputSchema: { type: "object", properties: {
      ...bubbleProp,
      action: { type: "string", enum: ["list", "read", "put", "query"] },
      id: { type: "string", description: "read/query: the page id." },
      title: { type: "string", description: "put: at most 120 characters." },
      summary: { type: "string", description: "put: one line, at most 240 characters." },
      content: { type: "string", description: "put: the text to save." },
      start_line: { type: "integer", minimum: 1 }, lines: { type: "integer", minimum: 1, maximum: 2000 },
      pattern: { type: "string", description: "query: a regular expression (case-insensitive), else plain text." },
    }, required: ["action"] } },
  { name: "behavior", description: "The user's standing rules for a bubble (behavior lines, at most 20 of 200 characters). explicit needs quote: the user's own words asking for it; tentative is for an inference.",
    inputSchema: { type: "object", properties: {
      ...bubbleProp,
      action: { type: "string", enum: ["list", "save", "forget"] },
      key: { type: "string" }, text: { type: "string" },
      confidence: { type: "string", enum: ["explicit", "tentative"] },
      quote: { type: "string", description: "explicit: the user's words, verbatim." },
    }, required: ["action"] } },
];

const line = (text: string): string => text.replace(/\s+/g, " ").replaceAll("<!--", "").replaceAll("-->", "").trim();
const bad = (text: string, max: number): boolean => line(text) === "" || line(text).length > max;

function parsed<T>(body: string | null, schema: z.ZodType<T>): T | null {
  if (body === null) return null;
  const raw = parseJson(body);
  const out = raw.ok ? schema.safeParse(raw.data) : null;
  return out !== null && out.success ? out.data : null;
}

const Head = z.object({ title: z.string(), summary: z.string(), keywords: z.array(z.string()) });
const EntryBody = z.object({ text: z.string(), at: z.string(), author: z.string(), sources: z.array(z.string()), retired: z.string().nullable() });
type Entry = z.infer<typeof EntryBody> & { key: string };
type Node = { id: string; title: string; summary: string; keywords: string[]; revision: number; entries: Entry[] };

function foldItem(nodes: Map<string, Node>, item: Stored): void {
  const match = /^mem:(.+)#(head|e:([a-f0-9]{16}))$/.exec(item.key);
  const id = match?.[1] ?? "";
  if (match === null || !NODE_ID.test(id)) return;
  const node = nodes.get(id) ?? { id, title: id, summary: "", keywords: [], revision: 0, entries: [] };
  node.revision = Math.max(node.revision, item.rev);
  nodes.set(id, node);
  if (item.deleted) return;
  const head = match[2] === "head" ? parsed(item.body, Head) : null, entry = match[2] === "head" ? null : parsed(item.body, EntryBody);
  if (head !== null) Object.assign(node, head);
  if (entry !== null) node.entries.push({ ...entry, key: match[3] ?? "" });
}

function nodesFrom(items: readonly Stored[]): Node[] {
  const nodes = new Map<string, Node>();
  for (const item of items) foldItem(nodes, item);
  const live = [...nodes.values()].filter(node => node.summary !== "" || node.entries.length > 0);
  for (const node of live) node.entries.sort((a, b) => a.at !== b.at ? a.at.localeCompare(b.at) : a.key.localeCompare(b.key));
  return live.sort((a, b) => a.id.localeCompare(b.id));
}

function renderNode(node: Node): string {
  const rows = node.entries.flatMap((e, n) => e.retired !== null ? [] : [`[${n}] ${e.text} (${e.at.slice(0, 10)}, ${e.author}${e.sources.length > 0 ? `; sources: ${e.sources.join(", ")}` : ""})`]);
  const retired = node.entries.length - node.entries.filter(e => e.retired === null).length;
  return [`${node.id} (rev ${node.revision}) ${node.title}`, node.summary, ...rows, ...(retired > 0 ? [`(${retired} retired entr${retired === 1 ? "y" : "ies"} kept as history)`] : [])].join("\n");
}

const terms = (text: string): string[] => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => word.length > 1 || /\d/.test(word));

function search(nodes: readonly Node[], queries: readonly string[]): string {
  const docs = nodes.flatMap(node => {
    const context = `${node.title} ${node.summary} ${node.keywords.join(" ")} ${node.id.replaceAll("/", " ")}`;
    return [{ node, n: -1, words: terms(`${context} ${context}`) }, ...node.entries.flatMap((e, n) => e.retired === null ? [{ node, n, words: terms(`${context} ${e.text}`) }] : [])];
  });
  const seen = new Map<string, number>();
  for (const doc of docs) for (const word of new Set(doc.words)) seen.set(word, (seen.get(word) ?? 0) + 1);
  const wanted = queries.map(q => [...new Set(terms(q))]);
  const score = (words: string[]): number => Math.max(0, ...wanted.map(query => query.reduce((sum, word) => {
    const tf = words.filter(w => w === word).length;
    return tf === 0 ? sum : sum + Math.log(1 + docs.length / (seen.get(word) ?? 1)) * tf / (tf + 1);
  }, 0)));
  const hits = new Map<string, { node: Node; total: number; entries: { n: number; score: number }[] }>();
  for (const doc of docs) {
    const s = score(doc.words);
    if (s <= 0) continue;
    const hit = hits.get(doc.node.id) ?? { node: doc.node, total: 0, entries: [] };
    hit.total += s;
    if (doc.n >= 0) hit.entries.push({ n: doc.n, score: s });
    hits.set(doc.node.id, hit);
  }
  return [...hits.values()].sort((a, b) => b.total - a.total).slice(0, 5).map(hit => [`${hit.node.id} (rev ${hit.node.revision}) — ${hit.node.summary}`,
    ...hit.entries.sort((a, b) => b.score - a.score).slice(0, 3).map(e => `  [${e.n}] ${hit.node.entries[e.n]?.text ?? ""}`)].join("\n")).join("\n");
}

const MemoryInput = z.object({
  action: z.enum(["search", "read", "list", "write"]),
  queries: z.array(z.string()).min(1).max(5).nullable().default(null),
  ids: z.array(z.string()).min(1).max(6).nullable().default(null),
  branch: z.string().nullable().default(null),
  node: z.string().nullable().default(null),
  title: z.string().nullable().default(null), summary: z.string().nullable().default(null),
  keywords: z.array(z.string()).max(LIMITS.keywords).nullable().default(null),
  add: z.array(z.object({ text: z.string(), sources: z.array(z.string()).max(LIMITS.sources).default([]) })).max(8).default([]),
  retire: z.array(z.number().int().min(0)).max(20).default([]),
  revision: z.number().int().nullable().default(null),
});
type MemoryWrite = z.infer<typeof MemoryInput> & { node: string };

function writeProblem(w: MemoryWrite): string | null {
  if (!NODE_ID.test(w.node)) return `invalid memory node id ${JSON.stringify(w.node)}: use "overview" or <branch>/<slug> with a branch of ${BRANCHES.join(", ")}`;
  if (w.title !== null && bad(w.title, LIMITS.title)) return `title must be 1-${LIMITS.title} characters`;
  if (w.summary !== null && bad(w.summary, LIMITS.summary)) return `summary must be 1-${LIMITS.summary} characters: one line that states the fact itself`;
  if (w.keywords !== null && w.keywords.some(k => bad(k, LIMITS.keyword))) return `at most ${LIMITS.keywords} keywords of up to ${LIMITS.keyword} characters`;
  if (w.add.some(e => bad(e.text, LIMITS.entry))) return `an entry must be 1-${LIMITS.entry} characters; split a longer one`;
  if (w.add.some(e => e.sources.some(s => line(s).length > LIMITS.source))) return `at most ${LIMITS.sources} short sources per entry`;
  if (w.add.length === 0 && w.retire.length === 0 && w.title === null && w.summary === null && w.keywords === null) return "nothing to write";
  return null;
}

const entryChange = (node: string, e: z.infer<typeof EntryBody>): Change =>
  ({ key: `mem:${node}#e:${memoryEntryKey(e)}`, body: JSON.stringify({ text: e.text, at: e.at, author: e.author, sources: e.sources, retired: e.retired }), hash: null });

function retireChanges(w: MemoryWrite, entries: readonly Entry[], now: string): Result<Change[], string> {
  const changes: Change[] = [];
  for (const n of new Set(w.retire)) {
    const entry = entries[n];
    if (entry === undefined) return fail(`${w.node} has no entry ${n}`);
    if (entry.retired === null) changes.push(entryChange(w.node, { ...entry, retired: now }));
  }
  return ok(changes);
}

function planNode(w: MemoryWrite, old: Node | null, author: string, now: string): Result<Change[], string> {
  if (old === null && (w.title === null || w.summary === null)) return fail(`${w.node} does not exist yet: a new node needs a title and a summary`);
  const rewrites = w.retire.length > 0 || (old !== null && (w.title !== null || w.summary !== null || w.keywords !== null));
  if (old !== null && rewrites && w.revision !== old.revision) return fail(`${w.node} is at revision ${old.revision}, not ${w.revision ?? "none"}: read it again, then repeat the change with revision ${old.revision}`);
  const entries = old?.entries ?? [], retired = retireChanges(w, entries, now);
  if (!retired.ok) return retired;
  const changes = retired.data;
  for (const e of w.add) changes.push(entryChange(w.node, { text: line(e.text), at: now, author, sources: e.sources.map(line).filter(s => s !== ""), retired: null }));
  const active = entries.filter(e => e.retired === null).length - retired.data.length + w.add.length;
  if (active > LIMITS.active) return fail(`${w.node} would hold ${active} current entries (limit ${LIMITS.active}): retire replaced entries or put the new facts in a more specific node`);
  if (old === null || w.title !== null || w.summary !== null || w.keywords !== null) {
    const head = { title: line(w.title ?? old?.title ?? ""), summary: line(w.summary ?? old?.summary ?? ""), keywords: (w.keywords ?? old?.keywords ?? []).map(k => line(k).toLowerCase()) };
    changes.push({ key: `mem:${w.node}#head`, body: JSON.stringify(head), hash: null });
  }
  return ok(changes);
}

async function memoryWrite(ctx: ToolCtx, bubble: Bubble, w: MemoryWrite): Promise<Text> {
  const problem = writeProblem(w);
  if (problem !== null) return fail(problem);
  const prefix = `mem:${w.node}#`;
  const written = await writeItems(ctx.sql, bubble, prefix, current => planNode(w, nodesFrom(current)[0] ?? null, ctx.author, new Date().toISOString()));
  if (!written.ok) return written;
  const node = nodesFrom(await readItems(ctx.sql, bubble.id, prefix))[0];
  return ok(node === undefined ? `wrote ${w.node}` : `wrote ${w.node} (rev ${node.revision}, ${node.entries.filter(e => e.retired === null).length} current entries): ${node.summary}`);
}

async function memoryTool(ctx: ToolCtx, bubble: Bubble, args: unknown): Promise<Text> {
  const input = MemoryInput.safeParse(args);
  if (!input.success) return fail(`memory: ${input.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const a = input.data;
  if (a.action === "write") return a.node === null ? fail("write needs a node id") : memoryWrite(ctx, bubble, { ...a, node: a.node });
  return memoryRead({ ...a, action: a.action }, nodesFrom(await readItems(ctx.sql, bubble.id, "mem:")));
}

function memoryRead(a: z.infer<typeof MemoryInput> & { action: "search" | "read" | "list" }, nodes: readonly Node[]): Text {
  switch (a.action) {
    case "search": {
      if (a.queries === null) return fail("search needs queries");
      const hits = search(nodes, a.queries);
      return ok(hits === "" ? "nothing matches; try other wording or exact identifiers, or list a branch" : hits);
    }
    case "read":
      if (a.ids === null) return fail("read needs ids");
      return ok(a.ids.map(id => { const node = nodes.find(n => n.id === id); return node === undefined ? `${id}: no such node` : renderNode(node); }).join("\n\n"));
    case "list": {
      if (a.branch === null || !BRANCHES.includes(a.branch)) return fail(`list needs a branch of ${BRANCHES.join(", ")}`);
      const rows = nodes.filter(n => n.id.startsWith(`${a.branch}/`)).map(n => `- ${n.id} — ${n.summary}`);
      return ok(rows.length > 0 ? rows.join("\n") : `no nodes under ${a.branch}`);
    }
  }
}

const NotebookInput = z.object({
  action: z.enum(["list", "read", "put", "query"]),
  id: z.string().nullable().default(null), title: z.string().default(""), summary: z.string().default(""), content: z.string().nullable().default(null),
  start_line: z.number().int().min(1).default(1), lines: z.number().int().min(1).max(2000).default(400), pattern: z.string().default(""),
});
const PageBody = z.object({ title: z.string(), summary: z.string(), author: z.string(), createdAt: z.string(), content: z.string() });
const one = (text: string): string => text.replace(/\s+/g, " ").trim();

async function putPage(ctx: ToolCtx, bubble: Bubble, a: z.infer<typeof NotebookInput>): Promise<Text> {
  const title = one(a.title), summary = one(a.summary), content = a.content ?? "", bytes = Buffer.byteLength(content);
  if (title === "" || title.length > NOTEBOOK.title) return fail(`a page needs a title of 1-${NOTEBOOK.title} characters`);
  if (summary === "" || summary.length > NOTEBOOK.summary) return fail(`a page needs a one-line summary of 1-${NOTEBOOK.summary} characters saying what it holds`);
  if (bytes === 0 || bytes > NOTEBOOK.page) return fail(`page content must be 1 byte to ${NOTEBOOK.page / 1024 / 1024} MiB`);
  const id = `page-${randomBytes(4).toString("hex")}`, meta = { title, summary, author: ctx.author, createdAt: new Date().toISOString() };
  const written = await writeItems(ctx.sql, bubble, `page:${id}`, current => current.length > 0 ? fail("page id clash; try again")
    : ok([{ key: `page:${id}`, body: JSON.stringify({ ...meta, content }), hash: pageItemHash(id, hashText(content), meta) }]));
  return written.ok ? ok(`saved ${id} "${title}" (${bytes} bytes)`) : written;
}

async function openPage(ctx: ToolCtx, bubble: Bubble, id: string | null): Promise<Result<{ id: string; page: z.infer<typeof PageBody> }, string>> {
  if (id === null || !PAGE_ID.test(id)) return fail("read and query need a page id (page-xxxxxxxx)");
  const page = parsed((await readItem(ctx.sql, bubble.id, `page:${id}`))?.body ?? null, PageBody);
  return page === null ? fail(`no notebook page ${id}; list the notebook for its pages`) : ok({ id, page });
}

function readLines(id: string, title: string, text: string, start: number, lines: number): string {
  const all = text.split("\n"), chosen = all.slice(start - 1, start - 1 + lines);
  let body = chosen.join("\n"), shown = chosen.length;
  while (body.length > NOTEBOOK.read && shown > 1) { shown = Math.ceil(shown / 2); body = chosen.slice(0, shown).join("\n"); }
  const end = start + shown - 1;
  return `${id} "${title}" lines ${start}-${end} of ${all.length}${end < all.length ? ` (continue with start_line ${end + 1})` : ""}\n${body.slice(0, NOTEBOOK.read)}`;
}

function queryLines(id: string, title: string, text: string, pattern: string): Text {
  if (pattern === "" || pattern.length > 300) return fail("query needs a pattern of 1-300 characters");
  let test: (row: string) => boolean;
  try { const re = new RegExp(pattern, "i"); test = row => re.test(row); }
  catch { const plain = pattern.toLowerCase(); test = row => row.toLowerCase().includes(plain); }
  const rows = text.split("\n"), found: string[] = [];
  let total = 0;
  rows.forEach((row, n) => { if (!test(row)) return; total++; if (found.length < NOTEBOOK.matches) found.push(`${n + 1}: ${row.slice(0, 400)}`); });
  return ok(`${id} "${title}": ${total} matching line${total === 1 ? "" : "s"} of ${rows.length}${total > found.length ? `, first ${found.length} shown` : ""}\n${found.join("\n")}`);
}

async function notebookTool(ctx: ToolCtx, bubble: Bubble, args: unknown): Promise<Text> {
  const input = NotebookInput.safeParse(args);
  if (!input.success) return fail(`notebook: ${input.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const a = input.data;
  switch (a.action) {
    case "put": return putPage(ctx, bubble, a);
    case "list": {
      const pages = await pageRows(ctx.sql, bubble.id);
      return ok(pages.length === 0 ? "the notebook is empty" : [...pages.slice(0, 100).map(p => `- ${p.id} — ${p.title}: ${p.summary} (${p.bytes} bytes)`),
        ...(pages.length > 100 ? [`(${pages.length - 100} older pages not shown)`] : [])].join("\n"));
    }
    case "read": case "query": {
      const opened = await openPage(ctx, bubble, a.id);
      if (!opened.ok) return opened;
      const { id, page } = opened.data;
      return a.action === "read" ? ok(readLines(id, page.title, page.content, a.start_line, a.lines)) : queryLines(id, page.title, page.content, a.pattern);
    }
  }
}

const BehaviorInput = z.object({
  action: z.enum(["list", "save", "forget"]), key: z.string().default(""), text: z.string().nullable().default(null),
  confidence: z.enum(["explicit", "tentative"]).default("explicit"), quote: z.string().default(""),
});
const LineBody = z.object({ text: z.string(), confidence: z.enum(["explicit", "tentative"]), source: z.string(), quote: z.string(), at: z.string() });

const liveLines = (items: readonly Stored[]): { key: string; line: z.infer<typeof LineBody> }[] =>
  items.flatMap(item => { const parsedLine = item.deleted ? null : parsed(item.body, LineBody); return parsedLine === null ? [] : [{ key: item.key.slice(4), line: parsedLine }]; });

function planLine(a: z.infer<typeof BehaviorInput>, author: string, current: readonly Stored[]): Result<Change[], string> {
  const lines = liveLines(current), key = `beh:${a.key}`;
  if (a.action === "forget") return lines.some(l => l.key === a.key) ? ok([{ key, body: null, hash: null }]) : fail(`no behavior line ${a.key}`);
  const text = (a.text ?? "").replace(/\s+/g, " ").trim(), quote = a.quote.replace(/\s+/g, " ").trim().slice(0, 300);
  if (text.length === 0 || text.length > BEHAVIOR.text) return fail(`a behavior line must be 1-${BEHAVIOR.text} characters`);
  if (a.confidence === "explicit" && quote === "") return fail("an explicit line needs quote: the user's own words asking for it; or save it as tentative");
  const others = lines.filter(l => l.key !== a.key);
  if (others.length >= BEHAVIOR.lines) return fail(`already ${BEHAVIOR.lines} behavior lines: replace or forget one (keys: ${others.map(l => l.key).join(", ")})`);
  const body = { text, confidence: a.confidence, source: a.confidence === "explicit" ? `mcp:${author}` : `inferred by ${author}`, quote: a.confidence === "explicit" ? quote : "", at: new Date().toISOString() };
  return ok([{ key, body: JSON.stringify(body), hash: null }]);
}

async function behaviorTool(ctx: ToolCtx, bubble: Bubble, args: unknown): Promise<Text> {
  const input = BehaviorInput.safeParse(args);
  if (!input.success) return fail(`behavior: ${input.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const a = input.data;
  if (a.action === "list") return ok(JSON.stringify({ behavior: liveLines(await readItems(ctx.sql, bubble.id, "beh:")).map(l => ({ key: l.key, ...l.line })) }));
  if (!BEHAVIOR_KEY.test(a.key)) return fail("invalid behavior key (letters, digits, . _ -; at most 100)");
  const written = await writeItems(ctx.sql, bubble, "beh:", current => planLine(a, ctx.author, current));
  if (!written.ok) return written;
  return ok(a.action === "forget" ? `forgot behavior ${a.key}` : `saved behavior ${a.key} (${a.confidence})`);
}

const BubbleArg = z.object({ bubble: z.string().nullable().default(null) });

export async function callTool(ctx: ToolCtx, name: string, args: unknown): Promise<Text> {
  if (name === "bubbles") return ok((await serverBubbles(ctx.sql)).map(b => `${b.id}  ${b.name}${b.id === MISC_ID ? " (default)" : ""}`).join("\n"));
  const given = BubbleArg.safeParse(args);
  const bubble = await resolveBubble(ctx.sql, given.success ? given.data.bubble : null);
  if (!bubble.ok) return bubble;
  if (name === "memory") return memoryTool(ctx, bubble.data, args);
  if (name === "notebook") return notebookTool(ctx, bubble.data, args);
  if (name === "behavior") return behaviorTool(ctx, bubble.data, args);
  return fail(`unknown tool ${name}`);
}

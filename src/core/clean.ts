import { lstatSync, type Stats } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, loadConfig, paths } from "../config";
import { ARCHIVE_DAYS, expiredPages, listBubbles, listPages, memoryNodes, purgeNotebook, readBubble, withReadOnlyData, type Bubble } from "./bubbles";
import { agentItems, forgetAgents, removeAgentTrees } from "./clean-agents";
import { disposition, newPlan, type Plan, type PlanItem } from "./clean-plan";
import { suggestChats } from "./clean-suggest";
import { backedUpMs, backupDir, FOLDER_BACKUPS } from "./sync/backup";
import { MISC_ID } from "./sync/items";
import { removeBubbleHere } from "./sync/bubble-deletions";
import { base, changed, DAY_MS, failed, gitState, kept, LIMIT, mapLimit, readNames, removed, safeSegment, sizeMemo, stamped, stampOf, verdict, worktreeRoot, type Outcome, type Sizes, type Step, type Verdict } from "./clean-util";
import { withPluginHashMemo } from "./plugins";
import { enabledFrom } from "./plugins/enable";
import { listConversations, readConversationSync, validId, type Conversation } from "./conversations";
import { daemonPid } from "./daemon/channel";
import { isScratchName, run, scratchUnused } from "./install";
import { listRuns, live } from "./runner/runs";
import { purgePlanned, retentionNeeds, scanRetention, type SharedKeeps } from "./retention";
import { archiveItems, shelfEntry } from "./shelf";

export type CleanProgress = { step: (label: string, done: number, total: number) => void; end: () => void };
export const quietProgress: CleanProgress = { step: () => {}, end: () => {} };
export type { Outcome } from "./clean-util";
export { mapLimit, sizeOf } from "./clean-util";
export const OUTPUT_DAYS = 7;
export const BACKUP_DAYS = 30;

const scratchDir = (): string => join(paths.runtime, "app");
const outputDir = (conversation: string): string => join(paths.conversation(conversation), "tool-outputs");

export async function scanStorage(progress: CleanProgress = quietProgress, now: number = Date.now()): Promise<Plan> {
  const step: Step = (phase, done, total) => { progress.step(`scanning ${phase}`, done, total); };
  try {
    const { seen, orphans } = seeConversations();
    const sizes = sizeMemo();
    const agents = await agentItems(seen.map(entry => entry.conversation), now, step, sizes);
    const items = await collect(seen, orphans, agents.items, now, step, sizes);
    const chats = await suggestChats(seen.map(entry => entry.conversation), agents.busy, now, step, sizes);
    return newPlan(items, now, [...chats, ...agents.dirty]);
  } finally { progress.end(); }
}

type Seen = { conversation: Conversation; entries: string[] };

function seeConversations(): { seen: Seen[]; orphans: string[] } {
  const seen: Seen[] = [], orphans: string[] = [];
  for (const name of readNames(paths.conversations)) {
    if (!validId(name)) continue;
    const entries = readNames(paths.conversation(name));
    const conversation = entries.includes("deleting") ? null : readConversationSync(name);
    if (conversation === null) orphans.push(name); else seen.push({ conversation, entries });
  }
  return { seen: seen.sort((a, b) => b.conversation.createdAt.localeCompare(a.conversation.createdAt)), orphans };
}

async function collect(seen: Seen[], orphans: string[], agents: PlanItem[], now: number, step: Step, sizes: Sizes): Promise<PlanItem[]> {
  const known = new Set(seen.map(entry => entry.conversation.id));
  const bubbles = await listBubbles();
  const items: PlanItem[] = [
    ...await orphanFolders(orphans, step),
    ...await orphanWorktrees(known, step),
    ...agents,
    ...oldOutputs(seen, now, step),
    ...await withReadOnlyData(() => withPluginHashMemo(() => retentionItems(seen, bubbles, now, step))),
    ...await bubbleItems(seen, bubbles, now, step),
    ...await scratchItems(),
    ...await oldBackups(now),
  ];
  return measure(items, step, sizes);
}

async function orphanFolders(folders: string[], step: Step): Promise<PlanItem[]> {
  return mapLimit(folders, LIMIT.files, async (id): Promise<PlanItem> => {
    const path = paths.conversation(id);
    if (await daemonPid(id) !== null || (await listRuns(id)).some(live)) return kept(path, `conversation folder ${id} has no record but something still runs in it`);
    return { action: "folder", ...base(path, `conversation "${id}" folder left without its record`, await stampOf(path), 0), id };
  }, finished => { step("conversation folders", finished, folders.length); });
}

async function orphanWorktrees(known: Set<string>, step: Step): Promise<PlanItem[]> {
  const owners = (await readdir(join(paths.root, "worktrees")).catch((): string[] => [])).filter(name => !known.has(name));
  const trees = (await mapLimit(owners, LIMIT.files, async id => (await readdir(worktreeRoot(id)).catch((): string[] => [])).map(name => ({ id, name })))).flat();
  return mapLimit(trees, LIMIT.git, async ({ id, name }): Promise<PlanItem> => {
    const tree = join(worktreeRoot(id), name);
    const state = await gitState(tree);
    if (!state.readable || !state.clean) return kept(tree, `worktree ${name} ${state.readable ? "has uncommitted changes" : "is not a readable git checkout"}`);
    return { action: "worktree", ...base(tree, `worktree ${name} of deleted conversation ${id}`, state.head, 0), conversation: id, name };
  }, finished => { step("worktrees", finished, trees.length); });
}

function oldOutputs(seen: Seen[], now: number, step: Step): PlanItem[] {
  const cutoff = now - OUTPUT_DAYS * DAY_MS;
  const out: PlanItem[] = [];
  for (const [index, { conversation, entries }] of seen.entries()) {
    if (index % 250 === 0) step("tool outputs", index, seen.length);
    if (!entries.includes("tool-outputs")) continue;
    for (const name of readNames(outputDir(conversation.id))) {
      const file = join(outputDir(conversation.id), name);
      let info: Stats;
      try { info = lstatSync(file); } catch { continue; }
      if (!info.isFile() || info.mtimeMs > cutoff) continue;
      out.push({ action: "output", ...base(file, `tool output older than ${OUTPUT_DAYS} days`, stamped(info), info.size), conversation: conversation.id, name });
    }
  }
  return out;
}

async function retentionItems(seen: Seen[], bubbles: Bubble[], now: number, step: Step): Promise<PlanItem[]> {
  const config = await loadConfig();
  const byBubble = new Map<string | null, string[]>();
  const namesFor = (conversation: Conversation): string[] => {
    const key = conversation.bubble;
    const known = byBubble.get(key);
    if (known !== undefined) return known;
    const names = enabledFrom(config, key === null ? null : bubbles.find(bubble => bubble.id === key) ?? null);
    byBubble.set(key, names);
    return names;
  };
  const shared: SharedKeeps = new Map();
  const todo = seen.map(({ conversation }) => ({ conversation, names: namesFor(conversation) })).filter(entry => entry.names.length > 0);
  const items: PlanItem[] = [];
  for (const [index, entry] of todo.entries()) {
    const { id, directory } = entry.conversation;
    const needs = retentionNeeds(id, directory, entry.names, now, shared);
    if (!needs.archive && !needs.purge) continue;
    step("archived items", index, todo.length);
    const scan = await scanRetention(id, directory, now, needs, shared);
    for (const due of scan.due) items.push({ action: "archive", ...base(`${due.key}/${due.id}`, due.what, "", 0), conversation: id, key: due.key, id: due.id });
    for (const expired of scan.expired) items.push({ action: "purge", ...base(expired.path, expired.what, expired.archivedAt, 0), conversation: id, plugin: expired.plugin, tab: expired.tab, id: expired.id });
    for (const line of scan.kept) items.push(kept(line.path, line.disposition.replace(/^kept: /, "")));
  }
  return items;
}

async function bubbleItems(seen: Seen[], bubbles: Bubble[], now: number, step: Step): Promise<PlanItem[]> {
  const attached = new Set(seen.flatMap(entry => entry.conversation.bubble === null ? [] : [entry.conversation.bubble]));
  const found = await mapLimit(bubbles, LIMIT.retention, async (bubble): Promise<PlanItem[]> => {
    try {
      const empty = (await memoryNodes(bubble.id)).length === 0 && (await listPages(bubble.id)).length === 0;
      if (!attached.has(bubble.id) && empty && bubble.id !== MISC_ID) return [{ action: "bubble", ...base(paths.bubble(bubble.id), `bubble "${bubble.name}" is empty and has no conversation`, "", 0), bubble: bubble.id }];
      const expired = await expiredPages(bubble.id, now, ARCHIVE_DAYS);
      if (!expired.ok) return [kept(paths.bubble(bubble.id), `notebook of "${bubble.name}" could not be read (${expired.error})`)];
      return expired.data.map((page): PlanItem => ({ action: "page", ...base(join(paths.bubble(bubble.id), "notebook", "archive", `${page.id}.txt`), `notebook page "${page.title}" archived over ${ARCHIVE_DAYS} days ago`, page.archivedAt ?? "", 0), bubble: bubble.id, page: page.id }));
    } catch (error) { return [kept(paths.bubble(bubble.id), `inspection failed (${errorMessage(error)})`)]; }
  }, finished => { step("bubbles", finished, bubbles.length); });
  return found.flat();
}

async function scratchItems(): Promise<PlanItem[]> {
  const app = scratchDir();
  const out: PlanItem[] = [];
  for (const name of (await readdir(app).catch((): string[] => [])).filter(isScratchName)) {
    const unused = await scratchUnused(app, name);
    if (unused !== null) out.push({ action: "scratch", ...base(join(app, name), "unused Bun scratch older than one day", unused.stamp, unused.size), name });
  }
  return out;
}

async function measure(items: PlanItem[], step: Step, sizes: Sizes): Promise<PlanItem[]> {
  const sized = items.filter(entry => ["folder", "worktree", "agent-tree", "purge", "bubble", "page", "backup"].includes(entry.action));
  const bytes = new Map(await mapLimit(sized, LIMIT.sizes, async (entry): Promise<[PlanItem, number]> => [entry, await sizes(entry.path)], finished => { step("sizes", finished, sized.length); }));
  return items.map(entry => ({ ...entry, bytes: bytes.get(entry) ?? entry.bytes }));
}

export const planRows = (plan: Plan, applied: boolean): Outcome[] => plan.items.map(entry => ({ path: entry.path, disposition: disposition(entry, applied), bytes: entry.bytes }));

type Of<A extends PlanItem["action"]> = Extract<PlanItem, { action: A }>;
const isKept = (entry: PlanItem): entry is Of<"kept"> => entry.action === "kept";
const isFolder = (entry: PlanItem): entry is Of<"folder"> => entry.action === "folder";
const isWorktree = (entry: PlanItem): entry is Of<"worktree"> => entry.action === "worktree";
const isAgentTree = (entry: PlanItem): entry is Of<"agent-tree"> => entry.action === "agent-tree";
const isAgent = (entry: PlanItem): entry is Of<"agent"> => entry.action === "agent";
const isOutput = (entry: PlanItem): entry is Of<"output"> => entry.action === "output";
const isArchive = (entry: PlanItem): entry is Of<"archive"> => entry.action === "archive";
const isPurge = (entry: PlanItem): entry is Of<"purge"> => entry.action === "purge";
const isBubble = (entry: PlanItem): entry is Of<"bubble"> => entry.action === "bubble";
const isPage = (entry: PlanItem): entry is Of<"page"> => entry.action === "page";
const isBackup = (entry: PlanItem): entry is Of<"backup"> => entry.action === "backup";
const isScratch = (entry: PlanItem): entry is Of<"scratch"> => entry.action === "scratch";

export async function applyPlan(plan: Plan, progress: CleanProgress = quietProgress): Promise<Outcome[]> {
  const verdicts: Verdict[] = [];
  const record = (more: Verdict[]): void => {
    verdicts.push(...more);
    progress.step("cleaning", verdicts.length, plan.items.length);
  };
  try {
    record(plan.items.filter(isKept).map(entry => verdict(entry, failed(entry, entry.what))));
    record(await mapLimit(plan.items.filter(isFolder), LIMIT.removals, removeFolder));
    record(await removeWorktrees(plan.items.filter(isWorktree)));
    record(await removeAgentTrees(plan.items.filter(isAgentTree)));
    record(await forgetAgents(plan.items.filter(isAgent)));
    record(await mapLimit(plan.items.filter(isOutput), LIMIT.files, removeOutput));
    record(await archivePlanned(plan.items.filter(isArchive)));
    record(await withPluginHashMemo(() => purgeGroups(plan.items.filter(isPurge))));
    record(await removeBubbles(plan.items.filter(isBubble)));
    record(await removePages(plan.items.filter(isPage)));
    record(await mapLimit(plan.items.filter(isScratch), 1, removeScratch));
    record(await mapLimit(plan.items.filter(isBackup), LIMIT.removals, removeBackup));
  } finally { progress.end(); }
  const place = new Map(plan.items.map((entry, index) => [entry, index]));
  return verdicts.sort((a, b) => (place.get(a.item) ?? 0) - (place.get(b.item) ?? 0)).map(entry => entry.result);
}

async function removeFolder(entry: Of<"folder">): Promise<Verdict> {
  if (!validId(entry.id)) return verdict(entry, changed(entry, "not a conversation folder"));
  const path = paths.conversation(entry.id);
  if (entry.stamp === "" || await stampOf(path) !== entry.stamp) return verdict(entry, changed(entry, "the folder changed"));
  if (await daemonPid(entry.id) !== null || (await listRuns(entry.id)).some(live)) return verdict(entry, changed(entry, "something runs in it now"));
  await rm(path, { recursive: true, force: true });
  return verdict(entry, removed(entry));
}

async function removeOutput(entry: Of<"output">): Promise<Verdict> {
  if (!validId(entry.conversation) || !safeSegment(entry.name)) return verdict(entry, changed(entry, "not a tool output"));
  const file = join(outputDir(entry.conversation), entry.name);
  const info = await lstat(file).catch(() => null);
  if (info === null || !info.isFile() || stamped(info) !== entry.stamp) return verdict(entry, changed(entry, "the file changed"));
  await rm(file, { force: true });
  return verdict(entry, removed(entry));
}

async function oldBackups(now: number): Promise<PlanItem[]> {
  const out: PlanItem[] = [];
  for (const kind of FOLDER_BACKUPS) for (const name of readNames(join(backupDir(), kind))) {
    const at = backedUpMs(name), path = join(backupDir(), kind, name);
    if (at !== null && now - at > BACKUP_DAYS * DAY_MS) out.push({ action: "backup", ...base(path, `copy of a deleted ${kind === "plugins" ? "plugin" : "bubble"} older than ${BACKUP_DAYS} days`, await stampOf(path), 0), kind, name });
  }
  return out;
}

async function removeBackup(entry: Of<"backup">): Promise<Verdict> {
  const path = join(backupDir(), entry.kind, entry.name);
  if (!safeSegment(entry.name) || backedUpMs(entry.name) === null || entry.stamp === "" || await stampOf(path) !== entry.stamp) return verdict(entry, changed(entry, "the copy changed"));
  await rm(path, { recursive: true, force: true });
  return verdict(entry, removed(entry));
}

async function removeScratch(entry: Of<"scratch">): Promise<Verdict> {
  if (!safeSegment(entry.name)) return verdict(entry, changed(entry, "not build scratch"));
  const unused = await scratchUnused(scratchDir(), entry.name);
  if (unused === null || unused.stamp !== entry.stamp) return verdict(entry, changed(entry, "the file changed or is in use"));
  await rm(join(scratchDir(), entry.name), { force: true });
  return verdict(entry, removed(entry));
}

function grouped<T extends PlanItem>(entries: T[], keyOf: (entry: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    groups.set(key, [...groups.get(key) ?? [], entry]);
  }
  return [...groups.values()];
}

async function removeWorktrees(entries: Of<"worktree">[]): Promise<Verdict[]> {
  const repositories = new Set<string>();
  const verdicts = (await mapLimit(grouped(entries, entry => entry.conversation), LIMIT.git, async trees => {
    const out: Verdict[] = [];
    for (const entry of trees) out.push(await removeWorktree(entry, repositories));
    const owner = trees[0]?.conversation ?? "";
    if (validId(owner) && (await readdir(worktreeRoot(owner)).catch((): string[] => ["?"])).length === 0) await rm(worktreeRoot(owner), { recursive: true, force: true });
    return out;
  })).flat();
  for (const repository of repositories) await run(["git", "worktree", "prune"], repository, process.env);
  return verdicts;
}

async function removeWorktree(entry: Of<"worktree">, repositories: Set<string>): Promise<Verdict> {
  if (!validId(entry.conversation) || !safeSegment(entry.name)) return verdict(entry, changed(entry, "not a worktree"));
  const tree = join(worktreeRoot(entry.conversation), entry.name);
  const state = await gitState(tree);
  if (!state.readable || !state.clean || state.head !== entry.stamp) return verdict(entry, changed(entry, state.readable && !state.clean ? "it has uncommitted changes now" : "the checkout changed"));
  const common = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], tree, process.env);
  if (common.code === 0) repositories.add(join(common.out.trim(), ".."));
  await rm(tree, { recursive: true, force: true });
  return verdict(entry, removed(entry));
}

async function archiveGroup(group: Of<"archive">[], at: string): Promise<Verdict[]> {
  const first = group[0];
  if (first === undefined) return [];
  try {
    const shelf = await shelfEntry(first.conversation, first.key);
    const open = group.filter(entry => shelf.archived[entry.id] === undefined && shelf.restored[entry.id] === undefined);
    await archiveItems(first.conversation, first.key, open.map(entry => entry.id), at);
    return group.map(entry => verdict(entry, open.includes(entry) ? removed(entry) : changed(entry, "its shelf changed")));
  } catch (error) { return group.map(entry => verdict(entry, failed(entry, `${entry.what} could not be archived (${errorMessage(error)})`))); }
}

async function archivePlanned(entries: Of<"archive">[]): Promise<Verdict[]> {
  const at = new Date().toISOString();
  const out: Verdict[] = [];
  for (const group of grouped(entries, entry => `${entry.conversation}\0${entry.key}`)) out.push(...await archiveGroup(group, at));
  return out;
}

async function purgeGroup(group: Of<"purge">[]): Promise<Verdict[]> {
  const first = group[0];
  if (first === undefined) return [];
  const shelf = await shelfEntry(first.conversation, `${first.plugin}/${first.tab}`);
  const still = group.filter(entry => shelf.archived[entry.id] === entry.stamp);
  const stale = group.filter(entry => !still.includes(entry)).map(entry => verdict(entry, changed(entry, "its shelf changed")));
  if (still.length === 0) return stale;
  const purged = await purgePlanned(first.conversation, first.plugin, first.tab, still.map(entry => entry.id));
  return [...stale, ...still.map(entry => verdict(entry, purged.ok ? removed(entry) : failed(entry, `archived ${first.plugin} ${first.tab} items could not be removed (${purged.error})`)))];
}

async function purgeGroups(entries: Of<"purge">[]): Promise<Verdict[]> {
  const out: Verdict[] = [];
  for (const group of grouped(entries, entry => `${entry.conversation}\0${entry.plugin}\0${entry.tab}`)) out.push(...await purgeGroup(group));
  return out;
}

async function removeOneBubble(entry: Of<"bubble">, attached: Set<string>): Promise<Verdict> {
  if (!safeSegment(entry.bubble)) return verdict(entry, changed(entry, "not a bubble"));
  try {
    const empty = (await memoryNodes(entry.bubble)).length === 0 && (await listPages(entry.bubble)).length === 0;
    if (attached.has(entry.bubble) || !empty) return verdict(entry, changed(entry, "the bubble is in use now"));
    const bubble = await readBubble(entry.bubble);
    if (bubble === null) return verdict(entry, changed(entry, "it is gone already"));
    const gone = await removeBubbleHere(bubble, "here");
    return verdict(entry, gone.ok ? removed(entry) : failed(entry, gone.error));
  } catch (error) { return verdict(entry, failed(entry, `inspection failed (${errorMessage(error)})`)); }
}

async function removeBubbles(entries: Of<"bubble">[]): Promise<Verdict[]> {
  if (entries.length === 0) return [];
  const attached = new Set((await listConversations()).flatMap(c => c.bubble === null ? [] : [c.bubble]));
  const out: Verdict[] = [];
  for (const entry of entries) out.push(await removeOneBubble(entry, attached));
  return out;
}

async function removePageGroup(group: Of<"page">[]): Promise<Verdict[]> {
  const first = group[0];
  if (first === undefined || !safeSegment(first.bubble)) return group.map(entry => verdict(entry, changed(entry, "not a notebook page")));
  const only = new Map<string, string>(group.map(entry => [entry.page, entry.stamp]));
  const purged = await purgeNotebook(first.bubble, Date.now(), ARCHIVE_DAYS, true, only);
  if (!purged.ok) return group.map(entry => verdict(entry, failed(entry, `notebook could not be read (${purged.error})`)));
  const gone = new Set(purged.data.map(page => page.id));
  return group.map(entry => verdict(entry, gone.has(entry.page) ? removed(entry) : changed(entry, "the page changed")));
}

async function removePages(entries: Of<"page">[]): Promise<Verdict[]> {
  const out: Verdict[] = [];
  for (const group of grouped(entries, entry => entry.bubble)) out.push(...await removePageGroup(group));
  return out;
}

import { homedir } from "node:os";
import { basename } from "node:path";
import { bubbleLeaving, type DeletePreview } from "../core/bubble-delete";
import { bubbleDir, bubbleServes, isMisc, leavingChats, listBubbles, memoryNodes, mergedAway, OVERVIEW, readDeletion, recogniseMerged, type Bubble } from "../core/bubbles";
import { listConversations, type Conversation } from "../core/conversations";
import type { Row, Section } from "../core/plugins/types";

export type BubbleEntry = { bubble: Bubble; nodes: number; overview: string | null; conversations: Conversation[]; here: boolean; unfinished: string[] | null };
export type BubbleTarget = { kind: "bubble"; id: string } | { kind: "conversation"; id: string } | { kind: "none" };

const NO_BUBBLE = "no bubble";

const tilde = (path: string): string => {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

export function bubbleFolder(bubble: Bubble): string {
  return bubble.directory === null ? "no folder" : tilde(bubble.directory);
}

export async function bubbleEntries(directory: string): Promise<{ entries: BubbleEntry[]; loose: Conversation[] }> {
  const [found, conversations] = await Promise.all([listBubbles(), listConversations()]);
  const bubbles = await recogniseMerged(found, conversations);
  const leaving = await Promise.all(bubbles.map(b => bubbleLeaving(b.id)));
  const shown = bubbles.filter((b, i) => leaving[i] !== true && !mergedAway(b, bubbles, conversations));
  const entries = await Promise.all(shown.map(async (bubble): Promise<BubbleEntry> => {
    const nodes = await memoryNodes(bubble.id);
    return { bubble, nodes: nodes.filter(n => n.id !== OVERVIEW).length, overview: nodes.find(n => n.id === OVERVIEW)?.summary ?? null,
      conversations: conversations.filter(c => c.bubble === bubble.id), here: bubbleServes(bubble, directory),
      unfinished: await readDeletion(bubble.id) === null ? null : await leavingChats(bubble.id) };
  }));
  const known = new Set(bubbles.map(b => b.id));
  entries.sort((a, b) => a.here !== b.here ? (a.here ? -1 : 1) : b.nodes !== a.nodes ? b.nodes - a.nodes : a.bubble.name.localeCompare(b.bubble.name));
  return { entries, loose: conversations.filter(c => c.directory === directory && (c.bubble === null || !known.has(c.bubble))) };
}

const conversationRow = (c: Conversation, current: string, last: boolean): Row => ({ id: `conversation:${c.id}`, name: `  ${last ? "└─" : "├─"} ${c.name}`,
  status: c.id === current ? "open" : "", info: `${basename(c.directory)} · ${c.createdAt.slice(0, 10)}`, tone: c.id === current ? "good" : "normal" });

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const NAMES_SHOWN = 5;

const named = (names: readonly string[]): string => names.length <= NAMES_SHOWN ? names.join(", ") : `${names.slice(0, NAMES_SHOWN).join(", ")} and ${names.length - NAMES_SHOWN} more`;

function treeLines(found: DeletePreview): string[] {
  if (found.worktrees === 0) return [];
  const { dirty, unchecked, ignored } = found.trees;
  const facts = [
    ...(dirty.length === 0 ? [] : [`uncommitted changes are lost in ${named(dirty)}`]),
    ...(unchecked === 0 ? [] : [`could not check ${unchecked} for uncommitted changes`]),
    ...(dirty.length + unchecked === 0 ? ["none has uncommitted changes"] : []),
    ...(ignored === 0 ? [] : [`git-ignored files are lost in ${ignored}`]),
  ];
  return [`${plural(found.worktrees, "worktree")}: ${facts.join("; ")} (git branches stay)`];
}

function syncLines(found: DeletePreview): string[] {
  switch (found.sync) {
    case "none": return [];
    case "off": return ["sync is off for this bubble: a copy on the server or other devices stays"];
    case "everywhere": return ["the next sync also deletes it on your other devices, unless chats there still use it"];
  }
}

export function deletePanel(found: DeletePreview, changed: boolean): Section[] {
  return [{ title: `Delete bubble ${found.bubble.name}?`, lines: [
    ...(changed ? ["its chats changed since you were asked; this is the new list"] : []),
    found.chats.length === 0 ? "no chats" : `${plural(found.chats.length, "chat")} with transcripts and data: ${named(found.chats.map(c => c.name))}`,
    ...(found.working === 0 ? [] : [`${found.working} of them ${found.working === 1 ? "has" : "have"} running agents or a running turn, which will be stopped`]),
    ...(found.unfinished.length === 0 ? [] : [`${plural(found.unfinished.length, "chat delete")} that did not finish`]),
    `shared: ${plural(found.nodes, "memory node")}, ${plural(found.pages, "notebook page")}, ${plural(found.behavior, "behavior line")}, plugin data`,
    ...treeLines(found),
    ...syncLines(found),
    "a copy of the shared part is kept until orca clean drops it after 30 days",
    ...(found.backups.length === 0 ? [] : [`kept, and shown here again: ${named(found.backups)}`]),
  ] }];
}

const children = (list: Conversation[], current: string): Row[] => list.map((c, i) => conversationRow(c, current, i === list.length - 1));

export function bubbleRows(found: { entries: BubbleEntry[]; loose: Conversation[] }, current: string): Row[] {
  const rows = found.entries.flatMap(e => [
    { id: `bubble:${e.bubble.id}`, name: e.bubble.name, status: e.unfinished === null ? plural(e.nodes, "node") : "half deleted",
      info: `${plural(e.conversations.length, "chat")} · ${e.bubble.id}${e.here ? "" : ` · ${bubbleFolder(e.bubble)}`}`, tone: e.unfinished !== null ? "warn" : e.conversations.some(c => c.id === current) ? "good" : "normal" } satisfies Row,
    ...children(e.conversations, current)]);
  if (found.loose.length === 0) return rows;
  return [...rows, { id: "none", name: NO_BUBBLE, status: "", info: plural(found.loose.length, "chat"), tone: "dim" }, ...children(found.loose, current)];
}

export function bubbleTarget(row: Row | undefined): BubbleTarget {
  if (row === undefined || row.id === "none") return { kind: "none" };
  const [kind = "", id = ""] = row.id.split(":");
  return kind === "bubble" ? { kind: "bubble", id } : kind === "conversation" ? { kind: "conversation", id } : { kind: "none" };
}

export function bubbleDetails(found: { entries: BubbleEntry[]; loose: Conversation[] }, row: Row): Section[] {
  const target = bubbleTarget(row);
  if (target.kind === "bubble") {
    const e = found.entries.find(x => x.bubble.id === target.id);
    if (e === undefined) return [];
    const unfinished = e.unfinished === null ? [] : [{ title: "Delete did not finish", lines: [e.unfinished.length === 0 ? "d finishes it" : `d finishes it; chats left: ${e.unfinished.join(", ")}`] }];
    return [...unfinished, { title: "Bubble", lines: [`id ${e.bubble.id}`, `files ${tilde(bubbleDir(e.bubble.id))}`, `folder ${e.bubble.directory ?? "none"}`, `created ${e.bubble.createdAt.slice(0, 10)}`, `${e.nodes} memory nodes`,
      ...(e.overview === null ? [] : [`overview ${e.overview}`])] },
    { title: "Chats", lines: e.conversations.length === 0 ? ["none yet: Enter starts one here"] : e.conversations.map(c => `${c.name} · ${c.directory}`) }];
  }
  if (target.kind === "conversation") {
    const c = [...found.entries.flatMap(e => e.conversations), ...found.loose].find(x => x.id === target.id);
    if (c === undefined) return [];
    return [{ title: "Chat", lines: [`id ${c.id}`, `folder ${c.directory}`, `model ${c.model ?? "default"}`, `created ${c.createdAt}`] }];
  }
  return [];
}

export type BubbleChoice = { kind: "new" } | { kind: "join"; id: string } | { kind: "none" };

export async function bubbleChoices(directory: string): Promise<{ options: string[]; choices: BubbleChoice[] }> {
  const all = (await bubbleEntries(directory)).entries;
  const misc = await Promise.all(all.map(e => isMisc(e.bubble.id)));
  const entries = all.filter((e, i) => misc[i] !== true && e.unfinished === null);
  return {
    options: ["misc (no project)", "New bubble", ...entries.map(e => `${e.bubble.name} · ${e.nodes} nodes · ${e.conversations.length} chats${e.here ? "" : ` · ${bubbleFolder(e.bubble)}`}`)],
    choices: [{ kind: "none" }, { kind: "new" }, ...entries.map((e): BubbleChoice => ({ kind: "join", id: e.bubble.id }))],
  };
}

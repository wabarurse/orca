import { join } from "node:path";
import { errorMessage, fail, ok, paths, type Result } from "../config";
import {
  behavior, clearDeletion, isMisc, leavingChats, markDeletingIn, listBubbles, listPages, memoryNodes, readBubble, readDeletion, removeUnusedBubble, writeDeletion, type Bubble,
} from "./bubbles";
import { regenerable } from "./clean-agents";
import { outlastRefusal, pacer, realClock, type Clock } from "./guard/pace";
import { gitState, mapLimit, LIMIT, readNames } from "./clean-util";
import { conversationRemains, listConversations, readConversation, type Conversation } from "./conversations";
import { daemonPid, readStatus } from "./daemon/channel";
import { removeConversation } from "./lifecycle";
import { lockHeld, tryStorageLock } from "./lock";
import { wasRefused } from "./runner/refusal";
import { listRuns, live } from "./runner/runs";
import { deleteEverywhere, LOCK_WAIT_MS, readSettings, silent, underSyncLock } from "./sync/client";

export type TreeCheck = { dirty: string[]; unchecked: number; ignored: number };
export type SyncReach = "none" | "off" | "everywhere";
export type DeletePreview = {
  bubble: Bubble; chats: Conversation[]; unfinished: string[]; working: number; nodes: number; pages: number; behavior: number;
  worktrees: number; trees: TreeCheck; backups: string[]; sync: SyncReach;
};
export type Removal = { chats: number; left: string[]; notes: string[]; warning: string | null };
export type Begun = { kind: "changed" } | { kind: "started"; chats: string[]; finish: () => Promise<Result<Removal>> };

const DIRTY_WAIT_MS = 3000;
const lockOf = (id: string): string => join(paths.runtime, "bubble-locks", `delete-${id}`);
export const bubbleLeaving = (id: string): Promise<boolean> => lockHeld(lockOf(id));

async function deletable(id: string): Promise<Result<Bubble>> {
  const bubble = await readBubble(id);
  if (bubble === null) return fail(`no bubble ${id}`);
  if (await isMisc(id)) return fail(`${bubble.name} can't be deleted: chats without a project live there; d on one of its chats deletes that chat`);
  return ok(bubble);
}

async function working(chat: string): Promise<boolean> {
  if ((await listRuns(chat)).some(run => run.agent !== "orchestrator" && live(run))) return true;
  return (await readStatus(chat))?.state === "turn" && await daemonPid(chat) !== null;
}

async function syncReach(id: string): Promise<SyncReach> {
  const settings = await readSettings();
  if (settings === null) return "none";
  return settings.off.includes(id) ? "off" : "everywhere";
}

async function checkTrees(trees: readonly { path: string; label: string }[]): Promise<TreeCheck> {
  const found: TreeCheck = { dirty: [], unchecked: trees.length, ignored: 0 };
  const checks = mapLimit(trees, LIMIT.git, async tree => {
    const state = await gitState(tree.path);
    if (!state.readable) return;
    found.unchecked--;
    if (!state.clean) found.dirty.push(tree.label);
    if (state.ignored.some(path => !regenerable(path))) found.ignored++;
  });
  await Promise.race([checks.catch(() => []), Bun.sleep(DIRTY_WAIT_MS)]);
  return { ...found, dirty: [...found.dirty] };
}

const chatsOf = async (id: string): Promise<Conversation[]> => (await listConversations()).filter(c => c.bubble === id);

export async function previewBubbleDelete(id: string): Promise<Result<DeletePreview>> {
  const found = await deletable(id);
  if (!found.ok) return found;
  const chats = await chatsOf(id);
  const trees = chats.flatMap(chat => readNames(paths.worktrees(chat.id)).map(name => ({ path: join(paths.worktrees(chat.id), name), label: `${chat.name}/${name}` })));
  const [unfinished, busy, nodes, pages, lines, bubbles, sync, checked] = await Promise.all([
    leavingChats(id), Promise.all(chats.map(chat => working(chat.id))), memoryNodes(id), listPages(id), behavior({ kind: "bubble", bubble: id }), listBubbles(), syncReach(id), checkTrees(trees),
  ]);
  return ok({ bubble: found.data, chats, unfinished, working: busy.filter(Boolean).length, nodes: nodes.length, pages: pages.length, behavior: lines.length,
    worktrees: trees.length, trees: checked, backups: bubbles.filter(b => b.mergedInto === id).map(b => b.name), sync });
}

export async function beginBubbleDelete(id: string, confirmed: readonly string[], clock: Clock = realClock): Promise<Result<Begun>> {
  const found = await deletable(id);
  if (!found.ok) return found;
  const release = await tryStorageLock(lockOf(id), null);
  if (release === null) return fail(`${found.data.name} is already being deleted`);
  try {
    const begun = await markAll(found.data, confirmed);
    if (!begun.ok || begun.data === null) { await release(); return begun.ok ? ok({ kind: "changed" }) : begun; }
    const { chats, left } = begun.data;
    return ok({ kind: "started", chats, finish: () => finish(found.data, chats, left, clock).finally(release) });
  } catch (error) { await release(); return fail(`${found.data.name} was not deleted: ${errorMessage(error)}`); }
}

async function markAll(bubble: Bubble, confirmed: readonly string[]): Promise<Result<{ chats: string[]; left: string[] } | null>> {
  const before = await readDeletion(bubble.id);
  await writeDeletion(bubble.id, before ?? []);
  const listed = (await chatsOf(bubble.id)).map(c => c.id);
  if (listed.length !== confirmed.length || listed.some(chat => !confirmed.includes(chat))) {
    if (before === null) await clearDeletion(bubble.id);
    return ok(null);
  }
  const all = [...new Set([...listed, ...await leavingChats(bubble.id)])], left: string[] = [];
  await writeDeletion(bubble.id, all);
  for (const chat of listed) {
    const marked = await markDeletingIn(chat, bubble.id);
    if (!marked.ok) return fail(`${bubble.name} was not deleted: ${marked.error}`);
    if (marked.data === "left") left.push(chat);
  }
  const chats = all.filter(chat => !left.includes(chat));
  await writeDeletion(bubble.id, chats);
  return ok({ chats, left: await Promise.all(left.map(async chat => (await readConversation(chat))?.name ?? chat)) });
}

type Removing = { clock: Clock; notes: string[]; refusedUntil: number | null };

async function removeChat(id: string, removing: Removing): Promise<string | null> {
  const name = (await readConversation(id))?.name ?? id;
  let notes: string[] = [];
  const removed = await outlastRefusal(() => { notes = []; return removeConversation(id, text => { notes.push(text.trim()); }, "keep chat"); }, removing.clock, removing.refusedUntil ?? undefined);
  if (removed.ok || (await conversationRemains(id)).length === 0) { removing.notes.push(...notes); return null; }
  if (wasRefused(removed.error)) removing.refusedUntil = removing.clock.now();
  return `${name}: ${removed.error}`;
}

const PROBLEMS_SHOWN = 3;

function unfinished(problems: readonly string[], chats: number): string {
  const more = problems.length - PROBLEMS_SHOWN;
  return `${problems.length} of ${chats} chats failed, so the bubble stays (d on it tries again): ${problems.slice(0, PROBLEMS_SHOWN).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

async function finish(bubble: Bubble, chats: readonly string[], left: string[], clock: Clock): Promise<Result<Removal>> {
  const removing: Removing = { clock, notes: [], refusedUntil: null }, pace = pacer(clock);
  const turns = chats.map(id => ({ id, ready: pace() }));
  const problems = (await mapLimit(turns, LIMIT.removals, async turn => { await turn.ready; return removeChat(turn.id, removing); })).filter(problem => problem !== null);
  if (problems.length > 0) return fail(unfinished(problems, chats.length));
  const reach = await syncReach(bubble.id);
  const removed = reach === "everywhere" ? await removeSynced(bubble) : await removeHere(bubble);
  return removed.ok ? ok({ chats: chats.length, left, notes: removing.notes, warning: removed.data }) : removed;
}

async function removeHere(bubble: Bubble): Promise<Result<string | null>> {
  const removed = await removeUnusedBubble(bubble.id).catch((error: unknown) => fail(errorMessage(error)));
  return removed.ok ? ok(null) : removed;
}

async function removeSynced(bubble: Bubble): Promise<Result<string | null>> {
  const done = await underSyncLock(bubble.id, `deleting ${bubble.name}`, silent, LOCK_WAIT_MS, async (): Promise<Result<string | null>> => {
    const removed = await removeHere(bubble);
    if (!removed.ok) return removed;
    const remote = await deleteEverywhere(bubble.id);
    return ok(remote.ok ? null : `still on the sync server (${remote.error.message}); retry with: orca bubble remove ${bubble.id} --everywhere`);
  });
  return done.ok ? done.data : done;
}

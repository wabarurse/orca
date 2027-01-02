import { findBubble, isMisc, listBubbles, newBubble, readBubble, renameBubble, type Bubble } from "./bubbles";
import { conversationRemains, deleteConversation, markDeleting, readConversation, saveConversation, type Conversation } from "./conversations";
import { stopDaemon } from "./daemon/client";
import { z } from "zod";
import { rm } from "node:fs/promises";
import { hostCall, stopHost } from "./host/client";
import { socketFile } from "./host/where";
import { wasRefused } from "./runner/refusal";
import { stopAgent } from "./runner/runtime";
import { listRuns, live } from "./runner/runs";
import { pruneWorktrees } from "./runner/worktree";
import { errorMessage, fail, ok, type Result } from "../config";

export async function runBackgroundHooks(conversation: string, which: "stop" | "remove", log: (text: string) => void): Promise<Result<null>> {
  if (await readConversation(conversation) === null) return ok(null);
  const done = await hostCall(conversation, "lifecycle", { which }, z.array(z.string()));
  if (!done.ok) { log(`plugins ${which}: ${done.error}\n`); return done; }
  for (const note of done.data) log(`${note}\n`);
  return ok(null);
}

export const NAME_MAX = 60;

export function nameProblem(name: string): string | null {
  if (name.length === 0) return "a name cannot be empty";
  if (name.length > NAME_MAX) return `a name is at most ${NAME_MAX} characters`;
  return /[\u0000-\u001f\u007f]/.test(name) ? "a name cannot hold control characters" : null;
}

export async function renameConversation(conversation: string, requested: string): Promise<Result<{ conversation: Conversation; bubble: string | null }>> {
  const name = requested.replace(/\s+/g, " ").trim();
  const problem = nameProblem(name);
  if (problem !== null) return fail(problem);
  const meta = await readConversation(conversation);
  if (meta === null) return fail(`no conversation ${conversation}`);
  const renamed = { ...meta, name };
  await saveConversation(renamed);
  const bubble = meta.bubble === null ? null : await readBubble(meta.bubble);
  if (bubble === null || await isMisc(bubble.id) || (bubble.name !== meta.name && bubble.name !== meta.id)) return ok({ conversation: renamed, bubble: null });
  const moved = await renameBubble(bubble.id, name);
  return ok({ conversation: renamed, bubble: moved.ok ? moved.data.name : null });
}

export async function renameNamedBubble(which: string, requested: string): Promise<Result<{ from: string; bubble: Bubble }>> {
  const name = requested.replace(/\s+/g, " ").trim();
  const problem = nameProblem(name);
  if (problem !== null) return fail(problem);
  const found = await findBubble(which);
  if (!found.ok) return found;
  const taken = (await listBubbles()).find(b => b.id !== found.data.id && b.name === name);
  if (taken !== undefined) return fail(`another bubble is already named ${name} (${taken.id})`);
  const renamed = await renameBubble(found.data.id, name);
  return renamed.ok ? ok({ from: found.data.name, bubble: renamed.data }) : renamed;
}

export async function createNamedBubble(requested: string): Promise<Result<{ created: boolean; ids: string[] }>> {
  const name = requested.replace(/\s+/g, " ").trim();
  const problem = nameProblem(name);
  return problem === null ? ok(await newBubble(name)) : fail(problem);
}

async function unfinished(conversation: string, error: string): Promise<Result<null>> {
  const left = await conversationRemains(conversation);
  return fail(left.length === 0 ? error : `${left.join(" and ")} left; finish with: orca delete --conversation ${conversation} (${error})`);
}

export async function removeConversation(conversation: string, log: (text: string) => void, whenRefused: "skip cleanup" | "keep chat" = "skip cleanup"): Promise<Result<null>> {
  const meta = await readConversation(conversation);
  if (meta === null && (await conversationRemains(conversation)).length === 0) return fail(`no conversation ${conversation}`);
  const marked = await markDeleting(conversation);
  if (meta !== null && !marked.ok) return fail(`${meta.name} was not deleted: ${marked.error}`);
  try {
    await stopDaemon(conversation);
    for (const run of await listRuns(conversation)) if (live(run)) await stopAgent(conversation, run.agent);
    const cleaned = await runBackgroundHooks(conversation, "remove", log);
    if (!cleaned.ok && whenRefused === "keep chat" && wasRefused(cleaned.error)) return cleaned;
    await stopHost(conversation);
    await rm(socketFile(conversation), { force: true });
    const deleted = await deleteConversation(conversation);
    if (!deleted.ok) return await unfinished(conversation, deleted.error);
    if (meta !== null) await pruneWorktrees(meta.directory);
  } catch (error) { return unfinished(conversation, errorMessage(error)); }
  return ok(null);
}

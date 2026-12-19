import { join } from "node:path";
import { paths } from "../config";
import type { Suggestion } from "./clean-plan";
import { DAY_MS, LIMIT, mapLimit, mtimeOf, readNames, sizeOf, worktreeRoot, type Step } from "./clean-util";
import type { Conversation } from "./conversations";

export const SUGGEST = { top: 5, idleDays: 30, minBytes: 10_000_000 };

type Measured = { conversation: Conversation; bytes: number; last: number };

function lastActivity(conversation: Conversation): number {
  const created = Date.parse(conversation.createdAt);
  const folder = join(paths.conversation(conversation.id), "transcript");
  const times = readNames(folder).map(name => mtimeOf(join(folder, name)));
  return Math.max(Number.isFinite(created) ? created : 0, mtimeOf(paths.spans(conversation.id)), ...times);
}

const days = (ms: number): number => Math.floor(ms / DAY_MS);

export async function suggestChats(conversations: Conversation[], busy: ReadonlySet<string>, now: number, step: Step): Promise<Suggestion[]> {
  const idle = conversations.filter(conversation => !busy.has(conversation.id));
  const measured = await mapLimit(idle, LIMIT.sizes, async (conversation): Promise<Measured> => ({
    conversation,
    bytes: await sizeOf(paths.conversation(conversation.id)) + await sizeOf(worktreeRoot(conversation.id)),
    last: lastActivity(conversation),
  }), finished => { step("chat sizes", finished, idle.length); });
  const largest = measured.filter(entry => entry.bytes >= SUGGEST.minBytes).sort((a, b) => b.bytes - a.bytes).slice(0, SUGGEST.top);
  const quiet = measured.filter(entry => now - entry.last >= SUGGEST.idleDays * DAY_MS).sort((a, b) => a.last - b.last).slice(0, SUGGEST.top);
  const chosen = [...largest, ...quiet.filter(entry => !largest.includes(entry))];
  return chosen.map((entry): Suggestion => {
    const reasons = [...largest.includes(entry) ? ["one of the largest chats"] : [], ...quiet.includes(entry) ? [`idle ${String(days(now - entry.last))} days`] : []];
    const id = entry.conversation.id;
    return { kind: "chat", conversation: id, name: entry.conversation.name, path: paths.conversation(id), bytes: entry.bytes, lastActivity: new Date(entry.last).toISOString(), why: reasons.join(", "), command: `orca delete --conversation ${id}` };
  });
}

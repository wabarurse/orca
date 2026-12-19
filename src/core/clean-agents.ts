import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../config";
import type { PlanItem, Suggestion } from "./clean-plan";
import { base, changed, DAY_MS, failed, gitState, kept, LIMIT, mapLimit, mtimeOf, readNames, removed, safeSegment, sizeOf, stampOf, verdict, worktreeRoot, type GitState, type Step, type Verdict } from "./clean-util";
import { validId, type Conversation } from "./conversations";
import { pending } from "./inbox";
import { run } from "./install";
import { forgetRun, listRuns, running, type RunRecord } from "./runner/runs";
import { slug } from "./runner/worktree";

export const AGENT_DAYS = 30;
const NEW_TREE_MS = DAY_MS;

type Of<A extends PlanItem["action"]> = Extract<PlanItem, { action: A }>;
type Fate = { done: true; how: string } | { done: false; why: string };
type TreeLook = { conversation: string; name: string; result: "removable" | "dirty" | "unmerged" | "skipped"; how: string; items: PlanItem[]; dirty: Suggestion[] };
type Chat = { conversation: Conversation; records: RunRecord[]; busy: Set<string>; trees: string[] };
export type AgentScan = { items: PlanItem[]; dirty: Suggestion[]; busy: Set<string> };

const git = (cwd: string, ...args: string[]) => run(["git", "--no-optional-locks", ...args], cwd, process.env);
const isAgent = (record: RunRecord): boolean => record.agent !== "orchestrator" && record.role !== "orchestrator";
const short = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, "");
const transcriptOf = (conversation: string, agent: string): string => paths.transcript(conversation, agent);
const logOf = (conversation: string, agent: string): string => join(paths.logs(conversation), `${agent}.log`);
const recordOf = (conversation: string, agent: string): string => join(paths.runs(conversation), `${agent}.json`);

async function baseRefs(cwd: string, own: string): Promise<string[]> {
  const refs: string[] = [];
  const origin = await git(cwd, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  const remote = origin.out.trim();
  if (origin.code === 0 && remote.length > 0) refs.push(remote, `refs/heads/${remote.replace(/^refs\/remotes\/origin\//, "")}`);
  else {
    const list = await git(cwd, "worktree", "list", "--porcelain");
    const main = (list.out.split("\n\n")[0] ?? "").split("\n").find(line => line.startsWith("branch "));
    if (list.code === 0 && main !== undefined) refs.push(main.slice("branch ".length));
  }
  return refs.filter(ref => ref !== `refs/heads/${own}`);
}

async function mergedInto(cwd: string, commit: string, refs: string[]): Promise<string | null> {
  for (const ref of refs) if ((await git(cwd, "merge-base", "--is-ancestor", commit, ref)).code === 0) return short(ref);
  return null;
}

async function treeFate(tree: string, state: GitState): Promise<Fate> {
  const refs = await baseRefs(tree, state.branch);
  if (refs.length === 0) return { done: false, why: "no default branch to compare with" };
  const into = state.head.length > 0 ? await mergedInto(tree, state.head, refs) : null;
  if (into !== null) return { done: true, how: `branch merged into ${into}` };
  if (state.upstreamGone) return { done: true, how: "its upstream branch is gone" };
  return { done: false, why: "branch not merged" };
}

async function branchFate(directory: string, branch: string): Promise<Fate> {
  if (branch.length === 0) return { done: true, how: "no branch" };
  const inside = await git(directory, "rev-parse", "--is-inside-work-tree");
  if (inside.code !== 0 || inside.out.trim() !== "true") return { done: true, how: "not in a git checkout" };
  const head = await git(directory, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  if (head.code !== 0) return { done: true, how: "branch deleted" };
  const into = await mergedInto(directory, head.out.trim(), await baseRefs(directory, branch));
  if (into !== null) return { done: true, how: `branch merged into ${into}` };
  const track = await git(directory, "for-each-ref", "--format=%(upstream:track)", `refs/heads/${branch}`);
  if (track.out.trim() === "[gone]") return { done: true, how: "its upstream branch is gone" };
  return { done: false, why: "branch not merged" };
}

async function hasMail(conversation: string, agents: string[]): Promise<boolean> {
  for (const agent of agents) if ((await pending(conversation, agent, true)).length > 0) return true;
  return false;
}

const ownersOf = (records: RunRecord[], name: string): RunRecord[] => records.filter(record => isAgent(record) && slug(record.branch) === name);
const mailboxesFor = (conversation: string, name: string): string[] => readNames(paths.inboxes(conversation)).filter(agent => agent !== "orchestrator" && agent.endsWith(`-${name}`));

async function treeBusy(conversation: string, records: RunRecord[], busy: Set<string>, name: string, now: number): Promise<boolean> {
  const owners = ownersOf(records, name);
  if (owners.some(owner => busy.has(owner.agent))) return true;
  if (owners.length === 0 && now - mtimeOf(join(worktreeRoot(conversation), name)) < NEW_TREE_MS) return true;
  return hasMail(conversation, mailboxesFor(conversation, name));
}

async function lookAtTree(chat: Chat, name: string, now: number): Promise<TreeLook> {
  const id = chat.conversation.id;
  const tree = join(worktreeRoot(id), name);
  const look = (result: TreeLook["result"], items: PlanItem[], dirty: Suggestion[] = [], how = ""): TreeLook => ({ conversation: id, name, result, how, items, dirty });
  if (!safeSegment(name) || await treeBusy(id, chat.records, chat.busy, name, now)) return look("skipped", []);
  const state = await gitState(tree);
  if (!state.readable) return look("skipped", []);
  if (!state.clean) {
    const note: Suggestion = { kind: "worktree", conversation: id, name, path: tree, bytes: 0, lastActivity: new Date(mtimeOf(tree)).toISOString(), why: "worktree of a finished worker has uncommitted changes: commit, stash or discard them", command: `cd ${tree}` };
    return look("dirty", [kept(tree, `worktree ${name} of a finished worker has uncommitted changes`)], [note]);
  }
  const fate = await treeFate(tree, state);
  if (!fate.done) return look("unmerged", [kept(tree, `worktree ${name} of a finished worker: ${fate.why}`)]);
  return look("removable", [{ action: "agent-tree", ...base(tree, `worktree ${name} of a finished worker, ${fate.how}`, state.head, 0), conversation: id, name }], [], fate.how);
}

async function lookAtAgent(chat: Chat, record: RunRecord, trees: Map<string, TreeLook>, now: number): Promise<PlanItem[]> {
  const id = chat.conversation.id, agent = record.agent;
  if (!safeSegment(agent) || chat.busy.has(agent)) return [];
  const transcript = transcriptOf(id, agent), log = logOf(id, agent);
  const stamps = [Date.parse(record.startedAt), Date.parse(record.endedAt ?? ""), mtimeOf(transcript), mtimeOf(log), mtimeOf(recordOf(id, agent))];
  const last = Math.max(0, ...stamps.filter(Number.isFinite));
  if (now - last < AGENT_DAYS * DAY_MS) return [];
  if (await hasMail(id, [agent])) return [kept(transcript, `transcript of finished agent ${agent}: it has undelivered messages`)];
  const name = slug(record.branch);
  const look = trees.get(name);
  const fromTree: Fate = look?.result === "removable" ? { done: true, how: look.how } : { done: false, why: "" };
  const fate = chat.trees.includes(name) ? fromTree : await branchFate(chat.conversation.directory, record.branch);
  if (!fate.done) return fate.why.length > 0 ? [kept(transcript, `transcript of finished agent ${agent}: ${fate.why}`)] : [];
  const stamp = [record.run, await stampOf(transcript), await stampOf(log)].join("|");
  const bytes = (await Promise.all([transcript, log, recordOf(id, agent)].map(sizeOf))).reduce((sum, size) => sum + size, 0);
  return [{ action: "agent", ...base(transcript, `transcript, log and run record of finished agent ${agent}, idle over ${AGENT_DAYS} days (${fate.how})`, stamp, bytes), conversation: id, agent }];
}

async function chatsOf(conversations: Conversation[]): Promise<Chat[]> {
  return mapLimit(conversations, LIMIT.files, async (conversation): Promise<Chat> => {
    const records = (await listRuns(conversation.id)).filter(isAgent);
    const busy = new Set<string>();
    for (const record of records) if (await running(record)) busy.add(record.agent);
    return { conversation, records, busy, trees: readNames(worktreeRoot(conversation.id)) };
  });
}

export async function agentItems(conversations: Conversation[], now: number, step: Step): Promise<AgentScan> {
  const chats = await chatsOf(conversations);
  const pairs = chats.flatMap(chat => chat.trees.map(name => ({ chat, name })));
  const looks = await mapLimit(pairs, LIMIT.git, ({ chat, name }) => lookAtTree(chat, name, now), finished => { step("worker worktrees", finished, pairs.length); });
  const byChat = new Map<string, Map<string, TreeLook>>();
  for (const look of looks) byChat.set(look.conversation, (byChat.get(look.conversation) ?? new Map<string, TreeLook>()).set(look.name, look));
  const agents = chats.flatMap(chat => chat.records.map(record => ({ chat, record })));
  const found = await mapLimit(agents, LIMIT.git, ({ chat, record }) => lookAtAgent(chat, record, byChat.get(chat.conversation.id) ?? new Map<string, TreeLook>(), now), finished => { step("finished agents", finished, agents.length); });
  return {
    items: [...looks.flatMap(look => look.items), ...found.flat()],
    dirty: looks.flatMap(look => look.dirty),
    busy: new Set(chats.filter(chat => chat.busy.size > 0).map(chat => chat.conversation.id)),
  };
}

export async function removeAgentTrees(entries: Of<"agent-tree">[]): Promise<Verdict[]> {
  const repositories = new Set<string>();
  const verdicts = await mapLimit(entries, LIMIT.git, entry => removeAgentTree(entry, repositories));
  for (const repository of repositories) await git(repository, "worktree", "prune");
  return verdicts;
}

async function removeAgentTree(entry: Of<"agent-tree">, repositories: Set<string>): Promise<Verdict> {
  if (!validId(entry.conversation) || !safeSegment(entry.name)) return verdict(entry, changed(entry, "not a worktree"));
  const tree = join(worktreeRoot(entry.conversation), entry.name);
  const records = (await listRuns(entry.conversation)).filter(isAgent);
  const busy = new Set<string>();
  for (const record of records) if (await running(record)) busy.add(record.agent);
  if (await treeBusy(entry.conversation, records, busy, entry.name, Date.now())) return verdict(entry, changed(entry, "an agent works in it now"));
  const state = await gitState(tree);
  if (!state.readable || !state.clean || state.head !== entry.stamp) return verdict(entry, changed(entry, state.readable && !state.clean ? "it has uncommitted changes now" : "the checkout changed"));
  if (!(await treeFate(tree, state)).done) return verdict(entry, changed(entry, "its branch is not merged now"));
  const common = await git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common.code !== 0) return verdict(entry, failed(entry, `worktree ${entry.name} has no repository (${common.err.trim()})`));
  const repository = join(common.out.trim(), "..");
  const gone = await git(repository, "worktree", "remove", tree);
  if (gone.code !== 0) return verdict(entry, failed(entry, `worktree ${entry.name} could not be removed (${gone.err.trim()})`));
  repositories.add(repository);
  return verdict(entry, removed(entry));
}

export async function forgetAgents(entries: Of<"agent">[]): Promise<Verdict[]> {
  return mapLimit(entries, LIMIT.files, forgetAgent);
}

async function forgetAgent(entry: Of<"agent">): Promise<Verdict> {
  const { conversation, agent } = entry;
  if (!validId(conversation) || !safeSegment(agent) || agent === "orchestrator") return verdict(entry, changed(entry, "not an agent"));
  const transcript = transcriptOf(conversation, agent), log = logOf(conversation, agent);
  const still = async (current: RunRecord): Promise<boolean> => {
    const stamp = [current.run, await stampOf(transcript), await stampOf(log)].join("|");
    return stamp === entry.stamp && !await running(current) && !await hasMail(conversation, [agent]);
  };
  if (!await forgetRun(conversation, agent, still, [transcript, log])) return verdict(entry, changed(entry, "the agent ran or changed since"));
  await rmdir(paths.inbox(conversation, agent)).catch(() => {});
  return verdict(entry, removed(entry));
}

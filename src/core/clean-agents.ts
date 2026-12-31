import { existsSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../config";
import type { PlanItem, Suggestion } from "./clean-plan";
import { base, changed, DAY_MS, failed, gitState, kept, LIMIT, mapLimit, mtimeOf, readNames, removed, safeSegment, stampOf, verdict, worktreeRoot, type GitState, type Sizes, type Step, type Verdict } from "./clean-util";
import { readConversation, validId, type Conversation } from "./conversations";
import { pending } from "./inbox";
import { run } from "./install";
import { forgetRun, listRuns, running, withRunLocks, type RunRecord } from "./runner/runs";
import { slug } from "./runner/worktree";

export const AGENT_DAYS = 30;
export const TREE_DAYS = 7;
export const REGENERABLE = new Set(["node_modules", "dist", "build", ".next", "target", ".venv", "__pycache__", ".turbo", "coverage"]);

type Of<A extends PlanItem["action"]> = Extract<PlanItem, { action: A }>;
type Fate = { done: true; how: string } | { done: false; why: string };
type TreeResult = "removable" | "dirty" | "unmerged" | "skipped";
type TreeLook = { conversation: string; name: string; result: TreeResult; how: string; head: string; items: PlanItem[]; dirty: Suggestion[] };
type Verdictless = Pick<TreeLook, "result" | "items" | "dirty">;
type Owners = { records: RunRecord[]; busy: Set<string> };
type Chat = Owners & { conversation: Conversation; trees: string[] };
type Trees = (name: string) => Promise<TreeLook | null>;
export type AgentScan = { items: PlanItem[]; dirty: Suggestion[]; busy: Set<string> };

const git = (cwd: string, ...args: string[]) => run(["git", "--no-optional-locks", ...args], cwd, process.env);
const isAgent = (record: RunRecord): boolean => record.agent !== "orchestrator" && record.role !== "orchestrator";
const short = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, "");
const transcriptOf = (conversation: string, agent: string): string => paths.transcript(conversation, agent);
const logOf = (conversation: string, agent: string): string => join(paths.logs(conversation), `${agent}.log`);
const recordOf = (conversation: string, agent: string): string => join(paths.runs(conversation), `${agent}.json`);
const failure = (what: string, result: { code: number; err: string }): string => `${what} failed (exit ${String(result.code)}${result.err.trim().length > 0 ? `: ${result.err.trim().split("\n")[0] ?? ""}` : ""})`;
export const regenerable = (path: string): boolean => path.split("/").some(part => REGENERABLE.has(part));
const CHANGED: Record<TreeResult, string> = { removable: "the checkout changed", dirty: "it has uncommitted or ignored files now", unmerged: "its branch is not merged now", skipped: "an agent worked in it since" };

function rotatedTranscripts(conversation: string, agent: string): string[] {
  const folder = join(paths.conversation(conversation), "transcript");
  return readNames(folder).filter(name => name.startsWith(`${agent}.`) && /^\.\d+\.jsonl$/.test(name.slice(agent.length))).map(name => join(folder, name));
}

const agentFiles = (conversation: string, agent: string): string[] => [transcriptOf(conversation, agent), logOf(conversation, agent), recordOf(conversation, agent), ...rotatedTranscripts(conversation, agent)];

function lastActive(conversation: string, record: RunRecord): number {
  const stamps = [Date.parse(record.startedAt), Date.parse(record.endedAt ?? ""), mtimeOf(transcriptOf(conversation, record.agent)), mtimeOf(logOf(conversation, record.agent)), mtimeOf(recordOf(conversation, record.agent))];
  return Math.max(0, ...stamps.filter(Number.isFinite));
}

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

async function checkout(directory: string): Promise<Fate | null> {
  if (!existsSync(directory)) return { done: false, why: `its folder ${directory} is missing` };
  const inside = await git(directory, "rev-parse", "--is-inside-work-tree");
  if (inside.code === 0 && inside.out.trim() === "true") return null;
  if (inside.code === 128 && /not a git repository/i.test(inside.err)) return { done: true, how: "not in a git checkout" };
  return { done: false, why: failure("git rev-parse", inside) };
}

export async function branchFate(directory: string, branch: string): Promise<Fate> {
  if (branch.length === 0) return { done: true, how: "no branch" };
  const outside = await checkout(directory);
  if (outside !== null) return outside;
  const ref = `refs/heads/${branch}`;
  const known = await git(directory, "show-ref", "--verify", "--quiet", ref);
  if (known.code === 1) return { done: true, how: "branch deleted" };
  if (known.code !== 0) return { done: false, why: failure("git show-ref", known) };
  const head = await git(directory, "rev-parse", "--verify", "--quiet", ref);
  if (head.code !== 0) return { done: false, why: failure("git rev-parse", head) };
  const into = await mergedInto(directory, head.out.trim(), await baseRefs(directory, branch));
  if (into !== null) return { done: true, how: `branch merged into ${into}` };
  const track = await git(directory, "for-each-ref", "--format=%(upstream:track)", ref);
  if (track.code === 0 && track.out.trim() === "[gone]") return { done: true, how: "its upstream branch is gone" };
  return { done: false, why: "branch not merged" };
}

async function hasMail(conversation: string, agents: string[]): Promise<boolean> {
  for (const agent of agents) if ((await pending(conversation, agent, true)).length > 0) return true;
  return false;
}

const ownersOf = (records: RunRecord[], name: string): RunRecord[] => records.filter(record => isAgent(record) && slug(record.branch) === name);
const mailboxesFor = (conversation: string, name: string): string[] => readNames(paths.inboxes(conversation)).filter(agent => agent !== "orchestrator" && agent.endsWith(`-${name}`));

async function ownersIn(conversation: string): Promise<Owners> {
  const records = (await listRuns(conversation)).filter(isAgent);
  const busy = new Set<string>();
  for (const record of records) if (await running(record)) busy.add(record.agent);
  return { records, busy };
}

async function treeIdle(conversation: string, owners: Owners, name: string, now: number): Promise<boolean> {
  const mine = ownersOf(owners.records, name);
  if (mine.some(owner => owners.busy.has(owner.agent))) return false;
  const last = mine.length > 0 ? Math.max(...mine.map(owner => lastActive(conversation, owner))) : mtimeOf(join(worktreeRoot(conversation), name));
  if (now - last < TREE_DAYS * DAY_MS) return false;
  return !await hasMail(conversation, mailboxesFor(conversation, name));
}

function keepTree(conversation: string, name: string, tree: string, why: string, advice: string): Verdictless {
  const suggestion: Suggestion = { kind: "worktree", conversation, name, path: tree, bytes: 0, lastActivity: new Date(mtimeOf(tree)).toISOString(), why: `worktree of a finished worker ${why}: ${advice}`, command: `cd ${tree}` };
  return { result: "dirty", items: [kept(tree, `worktree ${name} of a finished worker ${why}`)], dirty: [suggestion] };
}

async function judgeTree(conversation: string, owners: Owners, name: string, now: number): Promise<TreeLook> {
  const tree = join(worktreeRoot(conversation), name);
  const look = (part: Verdictless, how = "", head = ""): TreeLook => ({ conversation, name, how, head, ...part });
  const skipped = look({ result: "skipped", items: [], dirty: [] });
  if (!safeSegment(name) || !await treeIdle(conversation, owners, name, now)) return skipped;
  const state = await gitState(tree);
  if (!state.readable) return skipped;
  if (!state.clean) return look(keepTree(conversation, name, tree, "has uncommitted changes", "commit, stash or discard them"));
  const precious = state.ignored.filter(path => !regenerable(path));
  if (precious.length > 0) {
    const listed = `${precious.slice(0, 3).join(", ")}${precious.length > 3 ? ", …" : ""}`;
    return look(keepTree(conversation, name, tree, `has ignored files: ${listed}`, "keep what you need, then remove the worktree"));
  }
  const fate = await treeFate(tree, state);
  if (!fate.done) return look({ result: "unmerged", items: [kept(tree, `worktree ${name} of a finished worker: ${fate.why}`)], dirty: [] });
  const item: PlanItem = { action: "agent-tree", ...base(tree, `worktree ${name} of a finished worker, ${fate.how}`, state.head, 0), conversation, name };
  return look({ result: "removable", items: [item], dirty: [] }, fate.how, state.head);
}

async function agentFate(directory: string, record: RunRecord, trees: Trees): Promise<Fate> {
  const look = await trees(slug(record.branch));
  if (look === null) return branchFate(directory, record.branch);
  return look.result === "removable" ? { done: true, how: look.how } : { done: false, why: "" };
}

async function judgeAgent(chat: Chat, record: RunRecord, trees: Map<string, TreeLook>, now: number): Promise<PlanItem[]> {
  const id = chat.conversation.id, agent = record.agent;
  if (!safeSegment(agent) || chat.busy.has(agent)) return [];
  if (now - lastActive(id, record) < AGENT_DAYS * DAY_MS) return [];
  const transcript = transcriptOf(id, agent), log = logOf(id, agent);
  if (await hasMail(id, [agent])) return [kept(transcript, `transcript of finished agent ${agent}: it has undelivered messages`)];
  const fate = await agentFate(chat.conversation.directory, record, async name => trees.get(name) ?? null);
  if (!fate.done) return fate.why.length > 0 ? [kept(transcript, `transcript of finished agent ${agent}: ${fate.why}`)] : [];
  const stamp = [record.run, await stampOf(transcript), await stampOf(log)].join("|");
  return [{ action: "agent", ...base(transcript, `transcript, log and run record of finished agent ${agent}, idle over ${AGENT_DAYS} days (${fate.how})`, stamp, 0), conversation: id, agent }];
}

async function sized(entry: PlanItem, sizes: Sizes): Promise<PlanItem> {
  if (entry.action !== "agent") return entry;
  return { ...entry, bytes: (await Promise.all(agentFiles(entry.conversation, entry.agent).map(sizes))).reduce((sum, size) => sum + size, 0) };
}

export async function agentItems(conversations: Conversation[], now: number, step: Step, sizes: Sizes): Promise<AgentScan> {
  const chats = await mapLimit(conversations, LIMIT.files, async (conversation): Promise<Chat> => ({ conversation, ...await ownersIn(conversation.id), trees: readNames(worktreeRoot(conversation.id)) }));
  const pairs = chats.flatMap(chat => chat.trees.map(name => ({ chat, name })));
  const looks = await mapLimit(pairs, LIMIT.git, ({ chat, name }) => judgeTree(chat.conversation.id, chat, name, now), finished => { step("worker worktrees", finished, pairs.length); });
  const byChat = new Map<string, Map<string, TreeLook>>();
  for (const look of looks) byChat.set(look.conversation, (byChat.get(look.conversation) ?? new Map<string, TreeLook>()).set(look.name, look));
  const agents = chats.flatMap(chat => chat.records.map(record => ({ chat, record })));
  const found = await mapLimit(agents, LIMIT.git, ({ chat, record }) => judgeAgent(chat, record, byChat.get(chat.conversation.id) ?? new Map<string, TreeLook>(), now), finished => { step("finished agents", finished, agents.length); });
  return {
    items: [...looks.flatMap(look => look.items), ...await mapLimit(found.flat(), LIMIT.sizes, entry => sized(entry, sizes))],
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
  const agents = [...ownersOf((await listRuns(entry.conversation)).filter(isAgent), entry.name).map(owner => owner.agent), ...mailboxesFor(entry.conversation, entry.name)];
  return withRunLocks(entry.conversation, agents, async () => {
    const look = await judgeTree(entry.conversation, await ownersIn(entry.conversation), entry.name, Date.now());
    if (look.result !== "removable" || look.head !== entry.stamp) return verdict(entry, changed(entry, CHANGED[look.result]));
    const common = await git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (common.code !== 0) return verdict(entry, failed(entry, `worktree ${entry.name} has no repository (${common.err.trim()})`));
    const repository = join(common.out.trim(), "..");
    const gone = await git(repository, "worktree", "remove", tree);
    if (gone.code !== 0) return verdict(entry, failed(entry, `worktree ${entry.name} could not be removed (${gone.err.trim()})`));
    repositories.add(repository);
    return verdict(entry, removed(entry));
  });
}

export async function forgetAgents(entries: Of<"agent">[]): Promise<Verdict[]> {
  return mapLimit(entries, LIMIT.files, forgetAgent);
}

async function forgetAgent(entry: Of<"agent">): Promise<Verdict> {
  const { conversation, agent } = entry;
  if (!validId(conversation) || !safeSegment(agent) || agent === "orchestrator") return verdict(entry, changed(entry, "not an agent"));
  const meta = await readConversation(conversation);
  if (meta === null) return verdict(entry, changed(entry, "its chat is gone"));
  const transcript = transcriptOf(conversation, agent), log = logOf(conversation, agent);
  const trees: Trees = async name => existsSync(join(worktreeRoot(conversation), name)) ? judgeTree(conversation, await ownersIn(conversation), name, Date.now()) : null;
  const still = async (current: RunRecord): Promise<boolean> => {
    const stamp = [current.run, await stampOf(transcript), await stampOf(log)].join("|");
    if (stamp !== entry.stamp || await running(current) || await hasMail(conversation, [agent])) return false;
    return (await agentFate(meta.directory, current, trees)).done;
  };
  if (!await forgetRun(conversation, agent, still, [transcript, log, ...rotatedTranscripts(conversation, agent)])) return verdict(entry, changed(entry, "the agent ran, changed or its branch is not done now"));
  await rmdir(paths.inbox(conversation, agent)).catch(() => {});
  return verdict(entry, removed(entry));
}

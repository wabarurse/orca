import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../config";
import { tempHome } from "../test/home";
import { applyPlan, planRows, scanStorage } from "./clean";
import { createConversation, type Conversation } from "./conversations";
import { lockPath } from "./daemon/channel";
import { put } from "./inbox";
import { tryStorageLock } from "./lock";
import { agentNames, newRun, readRun, writeRun, type RunRecord } from "./runner/runs";
import { slug, workspaceFor } from "./runner/worktree";

const home = tempHome("clean-agents");
const DAY = 86_400_000;
const git = (cwd: string, ...args: string[]): string => new TextDecoder().decode(Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd }).stdout).trim();

let repo = "";
let chat: Conversation;

beforeEach(async () => {
  rmSync(paths.conversations, { recursive: true, force: true });
  rmSync(join(paths.root, "worktrees"), { recursive: true, force: true });
  repo = join(home.path(), `repo-${crypto.randomUUID().slice(0, 6)}`);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main"); writeFileSync(join(repo, "a"), "a"); git(repo, "add", "a"); git(repo, "commit", "-qm", "a");
  chat = await createConversation(repo, "project");
});

const age = (path: string, days: number): void => { if (existsSync(path)) { const at = new Date(Date.now() - days * DAY); utimesSync(path, at, at); } };

async function worker(branch: string, options: { live: boolean; days: number; tree: boolean }): Promise<RunRecord> {
  const agent = `worker-${slug(branch)}`;
  if (options.tree) expect((await workspaceFor(chat.id, repo, branch)).ok).toBe(true);
  const started = new Date(Date.now() - options.days * DAY).toISOString();
  const record: RunRecord = { ...newRun({ conversation: chat.id, agent, role: "worker", bundle: "worker", branch, runner: "plain" }), startedAt: started,
    state: options.live ? "running" : "exited", endedAt: options.live ? null : started, pid: options.live ? process.pid : null };
  await writeRun(record);
  mkdirSync(join(paths.conversation(chat.id), "transcript"), { recursive: true });
  mkdirSync(paths.logs(chat.id), { recursive: true });
  writeFileSync(paths.transcript(chat.id, agent), "{}\n");
  writeFileSync(join(paths.logs(chat.id), `${agent}.log`), "log\n");
  for (const path of [paths.transcript(chat.id, agent), join(paths.logs(chat.id), `${agent}.log`), join(paths.runs(chat.id), `${agent}.json`)]) age(path, options.days);
  return record;
}

const commitIn = (tree: string, name: string): void => { writeFileSync(join(tree, name), name); git(tree, "add", name); git(tree, "commit", "-qm", name); };
const said = (rows: { path: string; disposition: string }[], end: string): string[] => rows.filter(row => row.path.endsWith(end)).map(row => row.disposition);

describe("orca clean removes what finished workers leave in live chats", () => {
  test("a finished worker's clean, merged worktree goes a week after it ended; dirty, unmerged, live and recent ones stay; a respawn of the branch starts a fresh worktree", async () => {
    await worker("feat/done", { live: false, days: 10, tree: true });
    await worker("wip", { live: false, days: 10, tree: true });
    await worker("open", { live: false, days: 10, tree: true });
    await worker("busy", { live: true, days: 10, tree: true });
    await worker("recent", { live: false, days: 2, tree: true });
    writeFileSync(join(paths.worktree(chat.id, "wip"), "draft"), "unsaved");
    commitIn(paths.worktree(chat.id, "open"), "b");

    const plan = await scanStorage();
    const rows = planRows(plan, false);
    expect(said(rows, "/feat-done")).toEqual(["would remove: worktree feat-done of a finished worker, branch merged into main"]);
    expect(said(rows, "/wip")).toEqual(["kept: worktree wip of a finished worker has uncommitted changes"]);
    expect(said(rows, "/open")).toEqual(["kept: worktree open of a finished worker: branch not merged"]);
    expect(said(rows, "/busy")).toEqual([]);
    expect(said(rows, "/recent")).toEqual([]);
    expect(plan.suggestions.filter(entry => entry.kind === "worktree").map(entry => entry.name)).toEqual(["wip"]);

    const applied = await applyPlan(plan);
    expect(said(applied, "/feat-done")).toEqual(["removed: worktree feat-done of a finished worker, branch merged into main"]);
    expect(existsSync(paths.worktree(chat.id, "feat-done"))).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("feat-done");
    expect(git(repo, "branch", "--list", "feat/done")).toContain("feat/done");
    for (const name of ["wip", "open", "busy", "recent"]) expect(existsSync(paths.worktree(chat.id, name))).toBe(true);
    expect(existsSync(paths.transcript(chat.id, "worker-feat-done"))).toBe(true);

    expect((await workspaceFor(chat.id, repo, "feat/done")).ok).toBe(true);
    expect(git(paths.worktree(chat.id, "feat-done"), "branch", "--show-current")).toBe("feat/done");
  });

  test("a worktree with ignored files outside dependency and build folders is kept and suggested; one with only node_modules and dist ignored goes", async () => {
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env\nnode_modules/\ndist/\n*.log\n");
    await worker("secrets", { live: false, days: 10, tree: true });
    await worker("deps", { live: false, days: 10, tree: true });
    writeFileSync(join(paths.worktree(chat.id, "secrets"), ".env"), "TOKEN=1");
    for (const folder of ["node_modules/pkg", "dist", "packages/a/node_modules"]) mkdirSync(join(paths.worktree(chat.id, "deps"), folder), { recursive: true });
    writeFileSync(join(paths.worktree(chat.id, "deps"), "node_modules", "pkg", "index.js"), "x");
    writeFileSync(join(paths.worktree(chat.id, "deps"), "dist", "app.log"), "x");
    writeFileSync(join(paths.worktree(chat.id, "deps"), "packages", "a", "node_modules", "b.js"), "x");

    const plan = await scanStorage();
    const rows = planRows(plan, false);
    expect(said(rows, "/secrets")).toEqual(["kept: worktree secrets of a finished worker has ignored files: .env"]);
    expect(said(rows, "/deps")).toEqual(["would remove: worktree deps of a finished worker, branch merged into main"]);
    expect(plan.suggestions.filter(entry => entry.kind === "worktree").map(entry => entry.why)).toEqual(["worktree of a finished worker has ignored files: .env: keep what you need, then remove the worktree"]);
    await applyPlan(plan);
    expect(existsSync(join(paths.worktree(chat.id, "secrets"), ".env"))).toBe(true);
    expect(existsSync(paths.worktree(chat.id, "deps"))).toBe(false);
  });

  test("a worktree whose upstream is gone goes even with commits main lacks (squash merge); one that changed after the preview is kept", async () => {
    const remote = join(home.path(), `remote-${crypto.randomUUID().slice(0, 6)}.git`);
    git(home.path(), "init", "-q", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main");
    await worker("squashed", { live: false, days: 10, tree: true });
    await worker("later", { live: false, days: 10, tree: true });
    for (const name of ["squashed", "later"]) {
      const tree = paths.worktree(chat.id, name);
      commitIn(tree, `${name}.txt`);
      git(tree, "push", "-q", "-u", "origin", name);
      git(repo, "push", "-q", "origin", `:${name}`);
      git(repo, "update-ref", "-d", `refs/remotes/origin/${name}`);
    }
    const plan = await scanStorage();
    expect(said(planRows(plan, false), "/squashed")).toEqual(["would remove: worktree squashed of a finished worker, its upstream branch is gone"]);
    commitIn(paths.worktree(chat.id, "later"), "more");
    const applied = await applyPlan(plan);
    expect(said(applied, "/squashed")[0]).toStartWith("removed: ");
    expect(said(applied, "/later")[0]).toStartWith("kept: changed since preview, kept; the checkout changed");
    expect(existsSync(paths.worktree(chat.id, "later"))).toBe(true);
  });

  test("a finished worker's transcript, log and record go after 30 idle days with its branch merged; young, live, unmerged or mailed ones stay; the orchestrator's never", async () => {
    mkdirSync(join(paths.conversation(chat.id), "transcript"), { recursive: true });
    writeFileSync(paths.transcript(chat.id, "orchestrator"), "{}\n");
    age(paths.transcript(chat.id, "orchestrator"), 90);
    await worker("old-merged", { live: false, days: 40, tree: false });
    git(repo, "branch", "old-merged");
    const rotated = join(paths.conversation(chat.id), "transcript", "worker-old-merged.1700000000000.jsonl");
    writeFileSync(rotated, "{}\n");
    await worker("old-deleted", { live: false, days: 40, tree: false });
    await worker("young", { live: false, days: 5, tree: false });
    git(repo, "branch", "young");
    await worker("old-live", { live: true, days: 40, tree: false });
    await worker("old-open", { live: false, days: 40, tree: false });
    git(repo, "branch", "old-open"); git(repo, "checkout", "-q", "old-open"); commitIn(repo, "c"); git(repo, "checkout", "-q", "main");
    await worker("old-mail", { live: false, days: 40, tree: false });
    await put(chat.id, "worker-old-mail", "orchestrator", "one more thing", { images: [], delivery: "steer" });

    const plan = await scanStorage();
    const rows = planRows(plan, false);
    const of = (agent: string): string[] => said(rows, `/${agent}.jsonl`);
    expect(of("worker-old-merged")).toEqual(["would remove: transcript, log and run record of finished agent worker-old-merged, idle over 30 days (branch merged into main)"]);
    expect(of("worker-old-deleted")).toEqual(["would remove: transcript, log and run record of finished agent worker-old-deleted, idle over 30 days (branch deleted)"]);
    expect(of("worker-young")).toEqual([]);
    expect(of("worker-old-live")).toEqual([]);
    expect(of("worker-old-open")).toEqual(["kept: transcript of finished agent worker-old-open: branch not merged"]);
    expect(of("worker-old-mail")).toEqual(["kept: transcript of finished agent worker-old-mail: it has undelivered messages"]);
    expect(of("orchestrator")).toEqual([]);

    await writeRun({ ...(await readRun(chat.id, "worker-old-deleted") ?? newRun({ conversation: chat.id, agent: "x", role: "worker", bundle: "worker", branch: "x", runner: "plain" })), run: "respawned" });
    const applied = await applyPlan(plan);
    expect(said(applied, "/worker-old-merged.jsonl")[0]).toStartWith("removed: ");
    expect(said(applied, "/worker-old-deleted.jsonl")[0]).toStartWith("kept: changed since preview, kept; the agent ran, changed or its branch is not done now");
    for (const path of [paths.transcript(chat.id, "worker-old-merged"), rotated, join(paths.logs(chat.id), "worker-old-merged.log"), join(paths.runs(chat.id), "worker-old-merged.json")]) expect(existsSync(path)).toBe(false);
    expect(existsSync(paths.transcript(chat.id, "worker-old-deleted"))).toBe(true);
    expect(existsSync(paths.transcript(chat.id, "orchestrator"))).toBe(true);
    expect(await readRun(chat.id, "worker-old-merged")).toBeNull();
    expect(agentNames(chat.id).has("worker-old-merged")).toBe(true);
    expect((await scanStorage()).items.filter(entry => entry.path.includes("worker-old-merged"))).toEqual([]);
  });
});

describe("orca clean keeps a transcript when git cannot say the branch is done", () => {
  test("a moved project folder or a git that fails keeps an unmerged worker's transcript with the reason; only a plain folder counts as no checkout", async () => {
    await worker("unmerged", { live: false, days: 40, tree: false });
    git(repo, "branch", "unmerged"); git(repo, "checkout", "-q", "unmerged"); commitIn(repo, "u"); git(repo, "checkout", "-q", "main");
    const of = async (): Promise<string[]> => said(planRows(await scanStorage(), false), "/worker-unmerged.jsonl");
    expect(await of()).toEqual(["kept: transcript of finished agent worker-unmerged: branch not merged"]);

    const moved = `${repo}-moved`;
    renameSync(repo, moved);
    expect(await of()).toEqual([`kept: transcript of finished agent worker-unmerged: its folder ${repo} is missing`]);
    writeFileSync(repo, "a file where the project was");
    expect((await of())[0]).toStartWith("kept: transcript of finished agent worker-unmerged: git rev-parse failed (exit ");
    rmSync(repo);
    mkdirSync(repo);
    expect(await of()).toEqual(["would remove: transcript, log and run record of finished agent worker-unmerged, idle over 30 days (not in a git checkout)"]);
    rmSync(repo, { recursive: true });
    renameSync(moved, repo);
  });
});

describe("orca clean suggests chats worth deleting", () => {
  test("the largest and the longest-idle chats are suggested with the delete command; a chat with a live agent is not", async () => {
    const big = await createConversation(repo, "big one");
    writeFileSync(join(paths.conversation(big.id), "blob"), Buffer.alloc(12_000_000));
    const idle = await createConversation(repo, "quiet");
    await Bun.write(paths.meta(idle.id), JSON.stringify({ ...idle, createdAt: new Date(Date.now() - 60 * DAY).toISOString() }));
    const busy = await createConversation(repo, "busy");
    writeFileSync(join(paths.conversation(busy.id), "blob"), Buffer.alloc(12_000_000));
    await writeRun({ ...newRun({ conversation: busy.id, agent: "worker-x", role: "worker", bundle: "worker", branch: "x", runner: "plain" }), state: "running", pid: process.pid });

    const open = await createConversation(repo, "open now");
    writeFileSync(join(paths.conversation(open.id), "blob"), Buffer.alloc(12_000_000));
    mkdirSync(paths.daemon(open.id), { recursive: true });
    const release = await tryStorageLock(lockPath(open.id), open.id);
    if (release === null) throw new Error("no daemon lock");

    const plan = await scanStorage().finally(release);
    const chats = plan.suggestions.filter(entry => entry.kind === "chat");
    expect(chats.map(entry => entry.conversation)).toEqual([big.id, idle.id]);
    expect(chats[0]?.command).toBe(`orca delete --conversation ${big.id}`);
    expect(chats[0]?.why).toBe("one of the largest chats");
    expect(chats[1]?.why).toStartWith("idle 6");
    expect(plan.items.filter(entry => entry.path.includes(big.id))).toEqual([]);
    const applied = await applyPlan(plan);
    expect(applied).toEqual([]);
    expect(existsSync(paths.conversation(big.id)) && existsSync(paths.conversation(idle.id))).toBe(true);
  });
});

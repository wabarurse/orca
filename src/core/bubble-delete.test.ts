import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, saveConfig, type Result } from "../config";
import { tempHome } from "../test/home";
import { bubbleEntries, deletePanel } from "../tui/bubbles";
import { beginBubbleDelete, previewBubbleDelete, type Removal, type TreeCheck } from "./bubble-delete";
import { bubblesFor, createBubble, isMisc, joinBubble, membershipLock, miscBubble, readBubble, readDeletion, removeUnusedBubble } from "./bubbles";
import { createConversation, listConversations, markDeleting, readConversation, type Conversation } from "./conversations";
import { tryStorageLock } from "./lock";
import { claimLaunch } from "./guard/registry";
import { realClock, type Clock } from "./guard/pace";
import { defineBackground, definePlugin, noHooks, registerBuiltins } from "./plugins";
import { newRun, writeRun } from "./runner/runs";
import { readSettings, saveSettings } from "./sync/client";

type Made = { id: string; chats: Conversation[] };

describe("deleting a bubble with its chats", () => {
  const home = tempHome("bubble-delete");

  async function bubble(name: string, chats: string[]): Promise<Made> {
    const made: Conversation[] = [];
    let id = "";
    for (const chat of chats) {
      const created = await createConversation(home.path(), chat);
      const joined = id === "" ? await createBubble(created.id, name) : await joinBubble(created.id, id);
      if (!joined.ok) throw new Error(joined.error);
      id = joined.data.id;
      made.push(created);
    }
    return { id, chats: made };
  }

  const ids = (made: Made): string[] => made.chats.map(c => c.id);
  const onPage = async (id: string) => (await bubbleEntries(home.path())).entries.find(e => e.bubble.id === id) ?? null;

  async function confirm(id: string, chats: string[], clock: Clock = realClock): Promise<Result<Removal>> {
    const begun = await beginBubbleDelete(id, chats, clock);
    if (!begun.ok) return begun;
    if (begun.data.kind === "changed") throw new Error("the list changed");
    return begun.data.finish();
  }

  test("the chats and the bubble leave the page at once and the disk afterwards; other bubbles and chats stay", async () => {
    const doomed = await bubble("doomed", ["one", "two"]), kept = await bubble("kept", ["three"]);
    const begun = await beginBubbleDelete(doomed.id, ids(doomed));
    if (!begun.ok || begun.data.kind !== "started") throw new Error("not started");
    expect(await onPage(doomed.id)).toBeNull();
    expect((await bubblesFor(home.path())).map(b => b.name)).toEqual(["kept"]);
    expect((await listConversations()).map(c => c.name)).toEqual(["three"]);
    expect(await readBubble(doomed.id)).not.toBeNull();
    expect((await beginBubbleDelete(doomed.id, [])).ok).toBe(false);
    expect((await joinBubble(kept.chats[0]?.id ?? "", doomed.id)).ok).toBe(false);

    expect(await begun.data.finish()).toEqual({ ok: true, data: { chats: 2, left: [], notes: [], warning: null } });
    expect([doomed.id].map(id => existsSync(paths.bubble(id)))).toEqual([false]);
    expect(ids(doomed).map(id => existsSync(paths.conversation(id)))).toEqual([false, false]);
    expect((await readConversation(kept.chats[0]?.id ?? ""))?.bubble).toBe(kept.id);
    expect((await onPage(kept.id))?.conversations.length).toBe(1);
  });

  test("the misc bubble is refused with the reason, by the preview and by the delete itself", async () => {
    const misc = await miscBubble();
    expect(await isMisc(misc.id)).toBe(true);
    for (const refused of [await previewBubbleDelete(misc.id), await beginBubbleDelete(misc.id, [])]) {
      expect(refused.ok ? "" : refused.error).toContain("misc can't be deleted: chats without a project live there");
    }
    expect(await readBubble(misc.id)).not.toBeNull();
  });

  test("a chat that joined or left after the question deletes nothing and leaves the bubble usable", async () => {
    const made = await bubble("moving", ["first", "second"]);
    for (const answered of [ids(made).slice(0, 1), [...ids(made), "c-00000000"], []]) {
      expect(await beginBubbleDelete(made.id, answered)).toEqual({ ok: true, data: { kind: "changed" } });
    }
    expect((await onPage(made.id))?.conversations.length).toBe(2);
    expect((await onPage(made.id))?.unfinished).toBeNull();
    const late = await createConversation(home.path(), "late");
    expect((await joinBubble(late.id, made.id)).ok).toBe(true);
  });

  test("a chat that moves to another bubble after the recount is kept and named; one already marked can no longer move", async () => {
    const made = await bubble("racing", ["marked", "leaver"]), other = await bubble("refuge", ["resident"]);
    const [first = "", second = ""] = (await listConversations()).filter(c => c.bubble === made.id).map(c => c.id);
    const release = await tryStorageLock(membershipLock(first), null);
    if (release === null) throw new Error("the lock is held");
    const beginning = beginBubbleDelete(made.id, ids(made));
    const recorded = async (): Promise<boolean> => (await readDeletion(made.id) ?? []).length === 2;
    for (let waited = 0; waited < 2000 && !await recorded(); waited += 5) await Bun.sleep(5);
    expect(await recorded()).toBe(true);
    expect((await joinBubble(second, other.id)).ok).toBe(true);
    await release();
    const begun = await beginning;
    if (!begun.ok || begun.data.kind !== "started") throw new Error("not started");
    expect(begun.data.chats).toEqual([first]);
    const refused = await joinBubble(first, other.id);
    expect(refused.ok ? "" : refused.error).toContain("is being deleted");

    const left = made.chats.find(c => c.id === second)?.name ?? "";
    expect(await begun.data.finish()).toMatchObject({ ok: true, data: { chats: 1, left: [left] } });
    expect([existsSync(paths.bubble(made.id)), existsSync(paths.conversation(first))]).toEqual([false, false]);
    expect((await readConversation(second))?.bubble).toBe(other.id);
    expect((await listConversations()).some(c => c.id === second)).toBe(true);
  });

  test("one chat that cannot be removed keeps the bubble, shown as half deleted; a second delete finishes it", async () => {
    const made = await bubble("stuck", ["fine", "locked"]), stuck = made.chats[1]?.id ?? "";
    const folder = join(paths.logs(stuck), "locked");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "agent.log"), "open");
    chmodSync(folder, 0o500);
    const failed = await confirm(made.id, ids(made)).finally(() => { chmodSync(folder, 0o700); });
    expect(failed.ok ? "" : failed.error).toStartWith("1 of 2 chats failed, so the bubble stays (d on it tries again): locked: chat folder left");
    expect(existsSync(paths.conversation(made.chats[0]?.id ?? ""))).toBe(false);
    expect((await listConversations()).some(c => c.id === stuck)).toBe(false);
    expect((await onPage(made.id))?.unfinished).toEqual([stuck]);
    expect((await removeUnusedBubble(made.id)).ok).toBe(false);

    const again = await previewBubbleDelete(made.id);
    expect(again.ok && [again.data.chats.length, again.data.unfinished]).toEqual([0, [stuck]]);
    expect((await confirm(made.id, [])).ok).toBe(true);
    expect([existsSync(paths.bubble(made.id)), existsSync(paths.conversation(stuck))]).toEqual([false, false]);
  });

  test("a chat whose own delete stopped halfway goes with its bubble", async () => {
    const made = await bubble("leftover", ["stays", "halfway"]), halfway = made.chats[1]?.id ?? "";
    expect((await markDeleting(halfway)).ok).toBe(true);
    expect((await confirm(made.id, ids(made).slice(0, 1))).ok).toBe(true);
    expect([existsSync(paths.bubble(made.id)), existsSync(paths.conversation(halfway))]).toEqual([false, false]);
  });

  test("the question names the bubble, its chats, running work and uncommitted worktrees", async () => {
    const made = await bubble("described", ["a1", "a2", "a3", "a4", "a5", "a6", "a7"]), busy = made.chats[0]?.id ?? "";
    await writeRun({ ...newRun({ conversation: busy, agent: "worker-x", role: "worker", bundle: "worker", branch: "x", runner: "plain" }), state: "running", pid: process.pid, pidSince: new Date().toISOString() });
    const git = (tree: string): void => { mkdirSync(tree, { recursive: true }); expect(Bun.spawnSync(["git", "init", "-q", tree]).exitCode).toBe(0); };
    git(join(paths.worktrees(busy), "clean"));
    git(join(paths.worktrees(busy), "dirty"));
    mkdirSync(join(paths.worktrees(busy), "broken"));
    writeFileSync(join(paths.worktrees(busy), "broken", ".git"), "gitdir: /nowhere/at/all\n");
    writeFileSync(join(paths.worktrees(busy), "dirty", ".gitignore"), ".env\nnode_modules\n");
    writeFileSync(join(paths.worktrees(busy), "dirty", ".env"), "SECRET=1");
    writeFileSync(join(paths.worktrees(busy), "dirty", "new.txt"), "unsaved");
    const found = await previewBubbleDelete(made.id);
    if (!found.ok) throw new Error(found.error);
    const [section] = deletePanel(found.data, true);
    expect(section?.title).toBe("Delete bubble described?");
    const text = section?.lines.join("\n") ?? "";
    expect(text).toContain("its chats changed since you were asked");
    expect(text).toMatch(/7 chats with transcripts and data: (a\d, ){4}a\d and 2 more/);
    expect(text).toContain("1 of them has running agents or a running turn");
    expect(text).toContain("3 worktrees: uncommitted changes are lost in a1/dirty; could not check 1 for uncommitted changes; git-ignored files are lost in 1 (git branches stay)");
    expect(text).not.toContain("sync");
    const trees = (check: TreeCheck): string => deletePanel({ ...found.data, trees: check }, false)[0]?.lines.find(l => l.includes("worktrees")) ?? "";
    expect(trees({ dirty: [], unchecked: 0, ignored: 0 })).toBe("3 worktrees: none has uncommitted changes (git branches stay)");
    expect(trees({ dirty: [], unchecked: 3, ignored: 0 })).toBe("3 worktrees: could not check 3 for uncommitted changes (git branches stay)");
  });

  async function withCleanup(remove: () => Promise<void>, run: () => Promise<void>): Promise<void> {
    registerBuiltins([{ name: "cleaner", dir: join(paths.root, "cleaner"), ui: null,
      index: async () => ({ default: definePlugin({ name: "cleaner", description: "cleaner", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
        provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
      background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner: null, stop: null, remove }) }) }]);
    await saveConfig({ plugins: ["cleaner"] });
    try { await run(); } finally { await saveConfig({ plugins: [] }); registerBuiltins([]); }
  }

  test("many chats start their plugin hosts paced like orca pull and at most four at once, and every chat's plugin cleanup runs", async () => {
    let running = 0, most = 0, cleaned = 0;
    await withCleanup(async () => { most = Math.max(most, ++running); await Bun.sleep(20); running--; cleaned++; }, async () => {
      const made = await bubble("many", Array.from({ length: 13 }, (_, n) => `many ${String(n)}`)), waits: number[] = [];
      expect((await confirm(made.id, ids(made), { now: Date.now, sleep: async ms => { waits.push(ms); } })).ok).toBe(true);
      expect({ waits, cleaned, most }).toEqual({ waits: [3000, 6000, 9000], cleaned: 13, most: 4 });
    });
  }, 30_000);

  test("at the start limit no host is spawned and no chat is lost: the bubble is half deleted, and finishes with every plugin cleanup once starts are allowed again", async () => {
    let cleaned = 0;
    await withCleanup(async () => { cleaned++; }, async () => {
      const made = await bubble("refused", Array.from({ length: 6 }, (_, n) => `refused ${String(n)}`));
      process.env.ORCA_SELF = JSON.stringify(["/opt/orca"]);
      process.env.ORCA_HOST = "process";
      for (let n = 0; n < 60; n++) claimLaunch("agent", { maxProcesses: 1000, maxStartsPerMinute: 1000 }, Date.now());
      const spawned = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("must not start"); });
      const allow = (): void => { delete process.env.ORCA_SELF; delete process.env.ORCA_HOST; };
      let time = 0;
      try {
        const failed = await confirm(made.id, ids(made), { now: () => time, sleep: async ms => { time += ms; } });
        expect(failed.ok ? "" : failed.error).toMatch(/^6 of 6 chats failed, so the bubble stays .*orca started 60 processes on this machine in the last minute.*; and 3 more$/);
        expect(time).toBeLessThan(200_000);
        expect(spawned).not.toHaveBeenCalled();
      } finally { spawned.mockRestore(); allow(); }
      expect([cleaned, ids(made).filter(id => existsSync(paths.meta(id))).length]).toEqual([0, 6]);
      expect((await onPage(made.id))?.unfinished?.length).toBe(6);

      expect(await confirm(made.id, [])).toMatchObject({ ok: true, data: { chats: 6, notes: [] } });
      expect([cleaned, existsSync(paths.bubble(made.id))]).toEqual([6, false]);
    });
  }, 30_000);

  test("a refusal that clears while the delete runs is waited out", async () => {
    let cleaned = 0;
    await withCleanup(async () => { cleaned++; }, async () => {
      const made = await bubble("waited", ["w1", "w2"]);
      process.env.ORCA_SELF = "broken";
      process.env.ORCA_HOST = "process";
      const allow = async (): Promise<void> => { delete process.env.ORCA_SELF; delete process.env.ORCA_HOST; };
      try { expect(await confirm(made.id, ids(made), { now: Date.now, sleep: allow })).toMatchObject({ ok: true, data: { chats: 2, notes: [] } }); } finally { await allow(); }
      expect(cleaned).toBe(2);
    });
  }, 30_000);

  test("with sync on, the server gets the delete; a bubble with sync off stays there; an unreachable server is reported with the retry", async () => {
    const deleted: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => { deleted.push(`${req.method} ${new URL(req.url).pathname}`); return Response.json({}); } });
    const url = `http://127.0.0.1:${server.port}`;
    const settings = { server: url, device: "d-0000000a", name: "test", token: "t", off: [], pluginsOff: [] };
    const synced = await bubble("synced", ["s1"]), local = await bubble("local", ["s2"]), offline = await bubble("offline", ["s3"]);
    await saveSettings({ ...settings, off: [local.id] });
    const reach = async (id: string): Promise<string | null> => { const found = await previewBubbleDelete(id); return found.ok ? found.data.sync : null; };
    expect([await reach(synced.id), await reach(local.id)]).toEqual(["everywhere", "off"]);

    expect(await confirm(synced.id, ids(synced))).toMatchObject({ ok: true, data: { warning: null } });
    expect(await confirm(local.id, ids(local))).toMatchObject({ ok: true, data: { warning: null } });
    expect(deleted).toEqual([`DELETE /v1/bubbles/${synced.id}`]);
    await server.stop(true);
    const alone = await confirm(offline.id, ids(offline));
    expect(alone.ok ? alone.data.warning : "").toContain(`retry with: orca bubble remove ${offline.id} --everywhere`);
    expect([synced, local, offline].map(b => existsSync(paths.bubble(b.id)))).toEqual([false, false, false]);
    expect((await readSettings())?.off).toEqual([local.id]);
  });
});

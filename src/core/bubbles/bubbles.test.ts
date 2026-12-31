import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBubble, joinBubble, readBubble, recogniseMerged } from ".";
import { paths } from "../../config";
import { tempHome } from "../../test/home";
import { renameNamedBubble } from "../lifecycle";
import { bubbleChoices, bubbleEntries } from "../../tui/bubbles";
import { createConversation, listConversations, readConversation, saveConversation } from "../conversations";
import { behavior, BEHAVIOR, setBehavior } from "./behavior";
import { ensureDataDirs, pluginData } from "./data";
import { mergeBubbles, mergeNode, unionBehavior, unionEntries } from "./merge";
import { type Entry, type MemoryNode, memoryNodes, replaceNodes, writeNode } from "./nodes";
import * as notebook from "./notebook";
import { listPages, putPage } from "./notebook";
import { MISC_ID } from "../sync/items";
import { bubblesFor, ensureBubble, forgetRetiredMisc, isMisc, joinMisc, listBubbles, markMerged, miscBubble, retiredMisc, setBubbleDirectory, setBubblePlugin, settleBubble } from "./store";

describe("bubble records and folders", () => {
  const home = tempHome("bubble-store");

  test("a bubble written before folders still reads (with no folder, offered nowhere); pointed at a folder it serves that folder and the ones inside it", async () => {
    mkdirSync(join(paths.bubbles, "bubble-0000000a"), { recursive: true });
    writeFileSync(join(paths.bubbles, "bubble-0000000a", "bubble.json"), JSON.stringify({ id: "bubble-0000000a", name: "raven", createdAt: "2026-11-17T17:13:41.091Z", plugins: { on: [], off: [] } }));
    expect((await listBubbles()).map(b => [b.name, b.directory])).toEqual([["raven", null]]);
    const repo = join(home.path(), "raven");
    expect(await bubblesFor(repo)).toEqual([]);
    expect((await setBubbleDirectory("bubble-0000000a", repo)).ok).toBe(true);
    expect((await bubblesFor(repo)).map(b => b.name)).toEqual(["raven"]);
    expect((await bubblesFor(join(repo, "apps", "web"))).map(b => b.name)).toEqual(["raven"]);
    expect(await bubblesFor(`${repo}-fork`)).toEqual([]);
  });
});

describe("the misc bubble", () => {
  tempHome("bubble-misc");

  test("a chat with no bubble goes into misc, a second chat from another folder reuses the same misc, and one is made per home", async () => {
    const one = await createConversation("/work/a", null);
    const first = await ensureBubble(one.id);
    expect(first.ok ? [first.data.name, first.data.directory] : first.error).toEqual(["misc", null]);
    const two = await createConversation("/work/b", null);
    const second = await joinMisc(two.id);
    expect(second.ok && first.ok ? second.data.id === first.data.id : false).toBe(true);
    expect((await readConversation(two.id))?.noBubble).toBe(false);
    expect((await listBubbles()).filter(b => b.name === "misc").length).toBe(1);
  });

  test("an old chat that chose no bubble is moved into misc when it is opened", async () => {
    const old = await createConversation("/work/old", null);
    await saveConversation({ ...old, bubble: null, noBubble: true });
    expect((await readConversation(old.id))?.noBubble).toBe(true);
    const settled = await settleBubble(old.id);
    expect(settled.ok && settled.data !== null ? settled.data.name : "").toBe("misc");
    const moved = await readConversation(old.id);
    expect([moved?.noBubble, moved?.bubble === null]).toEqual([false, false]);
    expect((await settleBubble(old.id)).ok).toBe(true);
  });

  test("an older per-home misc (random id) becomes the shared misc id, keeps its memory and chats, and is listed for retiring on the server", async () => {
    const legacy = "bubble-1e9ac701";
    await rm(join(paths.bubbles, MISC_ID), { recursive: true, force: true });
    mkdirSync(join(paths.bubbles, legacy), { recursive: true });
    writeFileSync(join(paths.bubbles, legacy, "bubble.json"), JSON.stringify({ name: "misc", directory: null, createdAt: "2026-12-01", plugins: { on: ["rex"], off: [] } }));
    writeFileSync(join(paths.bubbles, "misc.json"), JSON.stringify({ id: legacy }));
    expect((await writeNode(legacy, { node: "goals/x", title: "X", summary: "kept", keywords: null, add: [{ text: "old fact", sources: [] }], retire: [], revision: null }, "orchestrator")).ok).toBe(true);
    const chat = await createConversation("/work/legacy", null);
    await saveConversation({ ...chat, bubble: legacy, noBubble: false });
    const misc = await miscBubble();
    expect([misc.id, misc.name, misc.plugins.on]).toEqual([MISC_ID, "misc", ["rex"]]);
    expect(await readBubble(legacy)).toBeNull();
    expect((await memoryNodes(MISC_ID)).map(n => n.summary)).toEqual(["kept"]);
    expect((await readConversation(chat.id))?.bubble).toBe(MISC_ID);
    expect(await retiredMisc()).toEqual([legacy]);
    expect(await isMisc(MISC_ID)).toBe(true);
    await forgetRetiredMisc(legacy);
    expect(await retiredMisc()).toEqual([]);
    expect((await miscBubble()).id).toBe(MISC_ID);
  });
});

describe("renaming a bubble", () => {
  const home = tempHome("bubble-rename");

  test("a bubble is renamed by name or id with the chat-name rules, and never to another bubble's name", async () => {
    const chat = await createConversation(home.path(), "a");
    const one = await createBubble(chat.id, "alpha");
    const other = await createBubble((await createConversation(home.path(), "b")).id, "beta");
    if (!one.ok || !other.ok) throw new Error("bubbles not created");
    const cases: { which: string; name: string; result: string | null }[] = [
      { which: "alpha", name: "  gamma   one ", result: "gamma one" },
      { which: one.data.id, name: "delta", result: "delta" },
      { which: "delta", name: "beta", result: null },
      { which: "delta", name: "", result: null },
      { which: "delta", name: "x".repeat(61), result: null },
      { which: "delta", name: "a\u0007b", result: null },
      { which: "missing", name: "epsilon", result: null },
      { which: "delta", name: "delta", result: "delta" },
    ];
    for (const c of cases) {
      const renamed = await renameNamedBubble(c.which, c.name);
      expect(renamed.ok ? renamed.data.bubble.name : null).toBe(c.result);
    }
    expect((await readBubble(one.data.id))?.name).toBe("delta");
    expect((await readBubble(other.data.id))?.name).toBe("beta");
  });
});

describe("the bubble picker", () => {
  const home = tempHome("tui-bubbles");

  test("the picker offers the folder's bubbles first, then every other bubble labelled with its folder, and joining one from another folder keeps its folder", async () => {
    const a = join(home.path(), "a"), b = join(home.path(), "b");
    const inB = await createConversation(b, null);
    const other = await createBubble(inB.id, "zebra");
    const inA = await createConversation(a, null);
    const own = await createBubble(inA.id, "yak");
    if (!other.ok || !own.ok) throw new Error("bubbles not created");
    const { entries } = await bubbleEntries(join(a, "sub"));
    expect(entries.map(e => [e.bubble.name, e.here])).toEqual([["yak", true], ["zebra", false]]);
    const { options, choices } = await bubbleChoices(a);
    expect(options.slice(0, 2)).toEqual(["misc (no project)", "New bubble"]);
    expect(choices.slice(0, 2)).toEqual([{ kind: "none" }, { kind: "new" }]);
    expect(options[2]?.startsWith("yak")).toBe(true);
    expect(options[3]?.startsWith("zebra")).toBe(true);
    expect(options[3]?.endsWith(b)).toBe(true);
    expect(choices[3]).toEqual({ kind: "join", id: other.data.id });
    const fresh = await createConversation(a, null);
    expect((await joinBubble(fresh.id, other.data.id)).ok).toBe(true);
    expect((await readConversation(fresh.id))?.bubble).toBe(other.data.id);
    expect((await readBubble(other.data.id))?.directory).toBe(b);
  });
});

describe("bubble memory, notebook and plugin data", () => {
  const home = tempHome("data");

  const bubbleOf = async (conversation: string): Promise<string> => {
    const ensured = await ensureBubble(conversation);
    if (!ensured.ok) throw new Error(ensured.error);
    return ensured.data.id;
  };

  describe("$ORCA_DATA", () => {
    test("a conversation without a bubble gets its folder and the global link, but no bubble link", async () => {
      const c = await createConversation(home.path(), "plain");
      const data = await ensureDataDirs(c.id);
      expect(data).toEqual({ ok: true, data: paths.data(c.id) });
      expect(await readlink(join(paths.data(c.id), "global"))).toBe(paths.globalData);
      expect(existsSync(join(paths.data(c.id), "bubble"))).toBe(false);
    });

    test("the bubble link appears when the conversation gets a bubble and follows it when it joins another", async () => {
      const one = await createConversation(home.path(), "one"), two = await createConversation(home.path(), "two");
      await ensureDataDirs(one.id);
      const first = await bubbleOf(one.id), second = await bubbleOf(two.id);
      const link = join(paths.data(one.id), "bubble");
      expect(await readlink(link)).toBe(paths.bubbleData(first));
      await writeFile(join(link, "note.txt"), "shared");
      expect(await readFile(join(paths.bubbleData(first), "note.txt"), "utf8")).toBe("shared");
      const joined = await joinBubble(one.id, second);
      expect(joined.ok).toBe(true);
      expect(await readlink(link)).toBe(paths.bubbleData(second));
    });

    test("a real folder under a reserved name is refused, not replaced, and the other link is still made", async () => {
      const c = await createConversation(home.path(), "reserved");
      await mkdir(join(paths.data(c.id), "global", "plugin"), { recursive: true });
      const bubble = await bubbleOf(c.id);
      const data = await ensureDataDirs(c.id);
      expect(data.ok).toBe(false);
      if (!data.ok) expect(data.error).toContain("$ORCA_DATA/global is reserved");
      expect((await lstat(join(paths.data(c.id), "global"))).isDirectory()).toBe(true);
      expect(await readlink(join(paths.data(c.id), "bubble"))).toBe(paths.bubbleData(bubble));
      expect(await pluginData(c.id, "notes", "conversation")).toEqual({ ok: true, data: join(paths.data(c.id), "notes") });
      expect((await pluginData(c.id, "notes", "global")).ok).toBe(false);
    });

    test("plugin data has three scopes, a bubble only once there is one, and no reserved plugin names", async () => {
      const c = await createConversation(home.path(), "scopes");
      expect(await pluginData(c.id, "notes", "global")).toEqual({ ok: true, data: join(paths.data(c.id), "global", "notes") });
      expect(existsSync(join(paths.globalData, "notes"))).toBe(true);
      expect((await pluginData(c.id, "notes", "bubble")).ok).toBe(false);
      const bubble = await bubbleOf(c.id);
      expect(await pluginData(c.id, "notes", "bubble")).toEqual({ ok: true, data: join(paths.data(c.id), "bubble", "notes") });
      expect(existsSync(join(paths.bubbleData(bubble), "notes"))).toBe(true);
      expect((await pluginData(c.id, "global", "conversation")).ok).toBe(false);
    });

    test("removing the conversation folder removes its links and keeps what they point at", async () => {
      const c = await createConversation(home.path(), "removed");
      const bubble = await bubbleOf(c.id);
      const global = await pluginData(c.id, "keep", "global"), shared = await pluginData(c.id, "keep", "bubble");
      if (!global.ok || !shared.ok) throw new Error("plugin data");
      await writeFile(join(global.data, "kept.txt"), "global");
      await writeFile(join(shared.data, "kept.txt"), "bubble");
      await rm(paths.conversation(c.id), { recursive: true, force: true });
      expect(await readFile(join(paths.globalData, "keep", "kept.txt"), "utf8")).toBe("global");
      expect(await readFile(join(paths.bubbleData(bubble), "keep", "kept.txt"), "utf8")).toBe("bubble");
    });
  });
});

describe("merging bubbles", () => {
  const home = tempHome("bubble-merge");
  const NOW = "2026-05-01T00:00:00.000Z";
  const options = { dryRun: false, force: false, now: NOW };

  async function bubble(name: string): Promise<{ chat: string; id: string }> {
    const chat = await createConversation(home.path(), name);
    const made = await createBubble(chat.id, name);
    if (!made.ok) throw new Error(made.error);
    return { chat: chat.id, id: made.data.id };
  }

  const entry = (text: string, at: string, retired: string | null = null): Entry => ({ text, at, author: "orchestrator", sources: [], retired });
  const node = (entries: Entry[], title = "T", summary = "S"): MemoryNode => ({ id: "goals/x", title, summary, keywords: [], updated: "", revision: 3, entries });
  const line = (key: string, text: string) => ({ key, text, confidence: "explicit" as const, source: "", quote: "", at: NOW });

  describe("merge helpers", () => {
    test("same-id entries are unioned by date, exact duplicates dropped, a retirement kept", () => {
      const a = [entry("one", "2026-01-01"), entry("three", "2026-03-01")];
      const b = [entry("two", "2026-02-01"), entry("one", "2026-01-01", "2026-04-01")];
      const { entries, added } = unionEntries(a, b);
      expect(added).toBe(1);
      expect(entries.map(e => [e.text, e.retired])).toEqual([["one", "2026-04-01"], ["two", null], ["three", null]]);
    });

    test("the target's title and summary win; an empty one falls back to the source's", () => {
      expect(mergeNode(node([]), node([entry("n", "2026-01-01")], "other", "theirs"), NOW).node).toMatchObject({ title: "T", summary: "S", revision: 4, updated: NOW });
      expect(mergeNode(node([], "", ""), node([], "other", "theirs"), NOW).node).toMatchObject({ title: "other", summary: "theirs" });
      const same = node([entry("n", "2026-01-01")]);
      expect(mergeNode(same, node([entry("n", "2026-01-01")]), NOW).node).toBe(same);
    });

    test("behavior drops normalized duplicates and renames a clashing key", () => {
      const merged = unionBehavior([line("tone", "Be brief.")], [line("tone2", "  be   BRIEF "), line("tone", "Use tables")]);
      expect(merged.duplicates).toEqual(["tone2"]);
      expect(merged.rekeyed).toEqual([{ from: "tone", to: "tone-2" }]);
      expect(merged.lines.map(l => l.key)).toEqual(["tone", "tone-2"]);
    });

  });

  describe("mergeBubbles", () => {
    test("a dry run reports and writes nothing", async () => {
      const from = await bubble("dry-from"), into = await bubble("dry-into");
      expect((await writeNode(from.id, { node: "goals/dry", title: "Dry", summary: "dry run", keywords: null, add: [{ text: "fact", sources: [] }], retire: [], revision: null }, "o")).ok).toBe(true);
      const plan = await mergeBubbles(from.id, into.id, { ...options, dryRun: true });
      expect(plan.ok && plan.data.nodes.added).toEqual(["goals/dry"]);
      expect(await memoryNodes(into.id)).toEqual([]);
      expect((await readConversation(from.chat))?.bubble).toBe(from.id);
      expect((await readBubble(from.id))?.name).toBe("dry-from");
    });

    test("memory, notebook, behavior, chats, plugins and data move; the source stays as a renamed backup", async () => {
      const from = await bubble("src"), into = await bubble("dst");
      const page = await putPage(from.id, { title: "Log", summary: "a log", content: "hello" }, "o");
      if (!page.ok) throw new Error(page.error);
      await cp(join(paths.bubble(from.id), "notebook"), join(paths.bubble(into.id), "notebook"), { recursive: true });
      await writeNode(from.id, { node: "goals/shared", title: "From title", summary: "from", keywords: null, add: [{ text: `see ${page.data.id}`, sources: [page.data.id] }], retire: [], revision: null }, "o", "2026-02-01T00:00:00.000Z");
      await writeNode(into.id, { node: "goals/shared", title: "Into title", summary: "into", keywords: null, add: [{ text: `mine ${page.data.id}`, sources: [] }], retire: [], revision: null }, "o", "2026-01-01T00:00:00.000Z");
      await writeNode(from.id, { node: "decisions/only-from", title: "Only", summary: "only from", keywords: null, add: [{ text: "x", sources: [] }], retire: [], revision: null }, "o");
      await setBehavior({ kind: "bubble", bubble: into.id }, line("a", "Be brief"));
      await setBehavior({ kind: "bubble", bubble: from.id }, line("b", "be brief."));
      await setBehavior({ kind: "bubble", bubble: from.id }, line("c", "Use tables"));
      await setBubblePlugin(into.id, "tasks", "off");
      await setBubblePlugin(from.id, ["tasks", "images"], "on");
      await mkdir(join(paths.bubbleData(from.id), "p"), { recursive: true });
      await mkdir(join(paths.bubbleData(into.id), "p"), { recursive: true });
      await writeFile(join(paths.bubbleData(from.id), "p", "new.json"), "from");
      await writeFile(join(paths.bubbleData(from.id), "p", "same.json"), "from");
      await writeFile(join(paths.bubbleData(into.id), "p", "same.json"), "into");

      const merged = await mergeBubbles("src", "dst", options);
      if (!merged.ok) throw new Error(merged.error);
      const plan = merged.data;
      expect(plan.pages.renamed.length).toBe(1);
      const renamed = plan.pages.renamed[0]?.to ?? "";
      const nodes = await memoryNodes(into.id);
      expect(nodes.map(n => n.id)).toEqual(["decisions/only-from", "goals/shared"]);
      const shared = nodes.find(n => n.id === "goals/shared");
      expect(shared?.title).toBe("Into title");
      expect(shared?.entries.map(e => e.text)).toEqual([`mine ${page.data.id}`, `see ${renamed}`]);
      expect(shared?.entries[1]?.sources).toEqual([renamed]);
      expect(await readFile(join(paths.bubble(into.id), "memory", "INDEX.md"), "utf8")).toContain("- decisions/only-from — only from");
      expect((await listPages(into.id)).map(p => p.id).sort()).toEqual([page.data.id, renamed].sort());
      expect(existsSync(join(paths.bubble(into.id), "notebook", `${renamed}.txt`))).toBe(true);
      expect((await behavior({ kind: "bubble", bubble: into.id })).map(l => l.key)).toEqual(["a", "c"]);
      expect((await readBubble(into.id))?.plugins).toEqual({ on: ["images"], off: ["tasks"] });
      expect(plan.plugins.conflicts).toEqual(["tasks"]);
      expect(plan.data).toEqual({ copied: ["p/new.json"], clashes: ["p/same.json"] });
      expect(await readFile(join(paths.bubbleData(into.id), "p", "same.json"), "utf8")).toBe("into");
      expect((await readConversation(from.chat))?.bubble).toBe(into.id);
      expect((await readBubble(from.id))?.name).toBe("src (merged into dst)");
      expect((await listBubbles()).some(b => b.id === from.id)).toBe(true);
    });

    test("a behavior union over the cap fails before writing unless --force keeps the target's lines first", async () => {
      const from = await bubble("cap-from"), into = await bubble("cap-into");
      for (let n = 0; n < BEHAVIOR.lines; n++) await setBehavior({ kind: "bubble", bubble: into.id }, line(`i${n}`, `into ${n}`));
      await setBehavior({ kind: "bubble", bubble: from.id }, line("f", "from line"));
      const refused = await mergeBubbles(from.id, into.id, options);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toContain("cap-from: f — from line");
      expect((await readConversation(from.chat))?.bubble).toBe(from.id);
      const forced = await mergeBubbles(from.id, into.id, { ...options, force: true });
      expect(forced.ok && forced.data.behavior.dropped).toEqual(["f"]);
      expect((await behavior({ kind: "bubble", bubble: into.id })).length).toBe(BEHAVIOR.lines);
    });

    test("a merged source leaves the Bubbles page, the picker and the folder's count, and comes back when a chat joins it", async () => {
      const from = await bubble("hide-from"), into = await bubble("hide-into");
      const pageIds = async (): Promise<string[]> => (await bubbleEntries(home.path())).entries.map(e => e.bubble.id);
      expect(await pageIds()).toContain(from.id);
      expect((await mergeBubbles(from.id, into.id, options)).ok).toBe(true);
      expect((await readBubble(from.id))?.mergedInto).toBe(into.id);
      expect(await pageIds()).not.toContain(from.id);
      expect(await pageIds()).toContain(into.id);
      expect((await bubbleChoices(home.path())).options.join("\n")).not.toContain("hide-from");
      expect((await bubblesFor(home.path())).some(b => b.id === from.id)).toBe(false);
      expect((await listBubbles()).some(b => b.id === from.id)).toBe(true);
      const back = await createConversation(home.path(), "back");
      expect((await joinBubble(back.id, from.id)).ok).toBe(true);
      expect(await pageIds()).toContain(from.id);
      const marked = await markMerged(from.id, into.id);
      expect(marked.ok && marked.data.mergedInto).toBeNull();
    });

    test("a merged source whose target was deleted since shows again", async () => {
      const from = await bubble("orphan-from"), into = await bubble("orphan-into");
      expect((await mergeBubbles(from.id, into.id, options)).ok).toBe(true);
      const shown = async (): Promise<boolean[]> => [(await bubbleEntries(home.path())).entries.some(e => e.bubble.id === from.id), (await bubblesFor(home.path())).some(b => b.id === from.id)];
      expect(await shown()).toEqual([false, false]);
      for (const chat of [from.chat, into.chat]) await rm(paths.conversation(chat), { recursive: true, force: true });
      await rm(paths.bubble(into.id), { recursive: true, force: true });
      expect(await shown()).toEqual([true, true]);
    });

    test("bubbles are compared again when their memory changes, not on every look", async () => {
      const from = await bubble("late-from"), into = await bubble("late-into");
      const look = async (): Promise<string | null | undefined> => (await recogniseMerged(await listBubbles(), await listConversations())).find(b => b.id === from.id)?.mergedInto;
      expect((await writeNode(from.id, { node: "goals/late", title: "Late", summary: "late", keywords: null, add: [{ text: "late fact", sources: [] }], retire: [], revision: null }, "o")).ok).toBe(true);
      await rm(paths.conversation(from.chat), { recursive: true, force: true });
      const reads = spyOn(notebook, "pageIndex");
      try {
        expect(await look()).toBeNull();
        const first = reads.mock.calls.length;
        expect(await look()).toBeNull();
        expect(reads.mock.calls.length).toBe(first);
      } finally { reads.mockRestore(); }
      expect((await replaceNodes(into.id, await memoryNodes(from.id))).ok).toBe(true);
      expect(await look()).toBe(into.id);
    });

    test("a source merged before there was a marker is recognised by its contents, never by its name", async () => {
      const from = await bubble("old-from"), into = await bubble("old-into"), decoy = await bubble("decoy (merged into old-into)");
      const write = (id: string, text: string) => writeNode(id, { node: "goals/old", title: "Old", summary: "old", keywords: null, add: [{ text, sources: [] }], retire: [], revision: null }, "o");
      await write(from.id, "from fact");
      await write(into.id, "into fact");
      await write(decoy.id, "its own fact");
      const page = await putPage(from.id, { title: "Log", summary: "a log", content: "hello" }, "o");
      expect(page.ok).toBe(true);
      expect((await mergeBubbles(from.id, into.id, options)).ok).toBe(true);
      const file = join(paths.bubble(from.id), "bubble.json");
      await writeFile(file, JSON.stringify({ ...await readBubble(from.id), name: "renamed since", mergedInto: undefined }));
      await rm(paths.conversation(decoy.chat), { recursive: true, force: true });
      const empty = await bubble("empty (merged into old-into)");
      await rm(paths.conversation(empty.chat), { recursive: true, force: true });

      const marks = new Map((await recogniseMerged(await listBubbles(), await listConversations())).map(b => [b.id, b.mergedInto]));
      expect([from, into, decoy, empty].map(b => marks.get(b.id))).toEqual([into.id, null, null, null]);
      expect((await readBubble(from.id))?.mergedInto).toBe(into.id);
    });

    test("a bubble cannot merge into itself", async () => {
      const one = await bubble("self");
      expect((await mergeBubbles(one.id, one.id, options)).ok).toBe(false);
    });
  });
});

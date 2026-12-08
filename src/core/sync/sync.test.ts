import { describe, expect, test } from "bun:test";
import { tempHome } from "../../test/home";
import { adoptBubble, memoryNodes, readBubble, setBubblePlugin } from "../bubbles";
import { setBehavior } from "../bubbles/behavior";
import { writeNode } from "../bubbles/nodes";
import { putPage } from "../bubbles/notebook";
import { observe, tick, wins, type Item } from "./items";
import { applyItems, localItems } from "./local";

describe("hybrid clock and later write wins", () => {
  const cases: { name: string; clock: { ms: number; counter: number }; now: number; want: string }[] = [
    { name: "wall clock ahead of the clock", clock: { ms: 1000, counter: 4 }, now: 2000, want: "0000000002000:000000:d-0000000a" },
    { name: "wall clock behind a stamp already seen", clock: { ms: 5000, counter: 2 }, now: 2000, want: "0000000005000:000003:d-0000000a" },
    { name: "same millisecond", clock: { ms: 2000, counter: 0 }, now: 2000, want: "0000000002000:000001:d-0000000a" },
  ];
  for (const c of cases) test(c.name, () => { expect(tick(c.clock, "d-0000000a", c.now).stamp).toBe(c.want); });

  test("a write made after seeing another device's stamp wins over it, even when the local wall clock is behind", () => {
    const remote = "0000000009000:000000:d-000000ff";
    const clock = observe({ ms: 1000, counter: 0 }, remote);
    const local = tick(clock, "d-0000000a", 1000).stamp;
    expect(wins({ stamp: local }, { stamp: remote })).toBe(true);
    expect(wins({ stamp: remote }, { stamp: local })).toBe(false);
  });

  test("equal times are decided by the device id, and anything beats nothing", () => {
    expect(wins({ stamp: "0000000001000:000000:d-000000ff" }, { stamp: "0000000001000:000000:d-0000000a" })).toBe(true);
    expect(wins({ stamp: "0000000001000:000000:d-0000000a" }, null)).toBe(true);
  });
});

describe("a bubble flattened into items and applied on another device", () => {
  tempHome("sync-items");

  test("memory, pages, behavior, switches and the name arrive unchanged, and a tombstone removes an item", async () => {
    const from = "bubble-0000aaaa", into = "bubble-0000bbbb";
    expect((await adoptBubble(from, "shared")).ok).toBe(true);
    expect((await writeNode(from, { node: "decisions/db", title: "DB", summary: "Postgres", keywords: ["db"], add: [{ text: "use postgres", sources: [] }], retire: [], revision: null }, "orchestrator")).ok).toBe(true);
    expect((await putPage(from, { title: "notes", summary: "some notes", content: "line one\nline two" }, "worker")).ok).toBe(true);
    expect((await setBehavior({ kind: "bubble", bubble: from }, { key: "short", text: "keep replies short", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" })).ok).toBe(true);
    expect((await setBubblePlugin(from, "rex", "on")).ok).toBe(true);

    const local = await localItems(from);
    const items: Item[] = await Promise.all(local.map(async (item, n) => ({ key: item.key, stamp: `0000000001000:${String(n).padStart(6, "0")}:d-0000000a`, deleted: false, hash: item.hash, body: await item.body() })));
    expect((await applyItems(into, items)).warnings).toEqual([]);

    const hashes = async (bubble: string): Promise<string[]> => (await localItems(bubble)).map(item => `${item.key}=${item.hash}`).sort();
    expect(await hashes(into)).toEqual(await hashes(from));
    expect((await readBubble(into))?.name).toBe("shared");

    const entry = local.find(item => item.key.includes("#e:"))?.key ?? "";
    await applyItems(into, [{ key: entry, stamp: "0000000002000:000000:d-0000000a", deleted: true, hash: "", body: null }]);
    expect((await memoryNodes(into)).find(node => node.id === "decisions/db")?.entries).toEqual([]);
  });
});

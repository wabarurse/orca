import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { paths } from "../config";
import type { Bubble } from "../core/bubbles";
import { bubbleDetails, bubbleRows, type BubbleEntry } from "./bubbles";
import { plainText } from "./components";
import { renderWork } from "./work";

const bubble = (id: string, name: string, directory: string): Bubble => ({ id, name, directory, createdAt: "2026-12-19T10:00:00.000Z", plugins: { on: [], off: [] }, mergedInto: null });
const entry = (b: Bubble, here: boolean): BubbleEntry => ({ bubble: b, nodes: 3, overview: null, conversations: [], here, unfinished: null });
const FOUND = { entries: [entry(bubble("bubble-8b077e7b", "orca", "/work/orca"), true), entry(bubble("bubble-0a1b2c3d", "phoebe-design-system", "/work/phoebe"), false)], loose: [] };

describe("bubbles page", () => {
  test("each bubble row shows its id after the chat count, before another folder", () => {
    const rows = bubbleRows(FOUND, "c-00000001");
    expect(rows.map(r => r.info)).toEqual(["0 chats · bubble-8b077e7b", "0 chats · bubble-0a1b2c3d · /work/phoebe"]);
    expect(rows.map(r => r.name)).toEqual(["orca", "phoebe-design-system"]);
  });

  test("the details name the bubble's folder under the orca home", () => {
    const rows = bubbleRows(FOUND, "c-00000001");
    const row = rows[0];
    if (row === undefined) throw new Error("no row");
    const lines = bubbleDetails(FOUND, row)[0]?.lines ?? [];
    expect(lines[0]).toBe("id bubble-8b077e7b");
    expect(lines[1]?.startsWith("files ")).toBe(true);
    expect(lines[1]?.endsWith(join("bubbles", "bubble-8b077e7b"))).toBe(true);
    expect(join(paths.bubbles, "bubble-8b077e7b").endsWith((lines[1] ?? "").slice("files ".length).replace(/^~/, ""))).toBe(true);
  });

  test("the id keeps names whole and the columns aligned at 100 columns", () => {
    const rows = bubbleRows(FOUND, "c-00000001");
    const screen = renderWork({ tabs: [{ id: "bubbles", title: "Bubbles", count: null, native: true }], active: 0, rows, index: 0, top: 0, pick: null, details: [], detailTop: 0, status: "", error: null }, 100, 24).map(plainText);
    const orca = screen.find(l => l.includes("bubble-8b077e7b")) ?? "";
    const phoebe = screen.find(l => l.includes("bubble-0a1b2c3d")) ?? "";
    expect(phoebe).toContain("phoebe-design-system");
    expect(orca.indexOf("bubble-8b077e7b")).toBe(phoebe.indexOf("bubble-0a1b2c3d"));
  });
});

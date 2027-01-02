import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { tempHome } from "../test/home";
import { runHeadless, type HeadlessOptions } from "./headless";
import { readBubble } from "./bubbles";
import { listConversations } from "./conversations";
import { socketPathFile } from "./host/where";

const options = (model: string): HeadlessOptions => ({ prompt: "hi", json: false, model, cwd: "/tmp", conversation: null, bundle: "orchestrator", yes: false, bubble: null, images: [], effort: null, lock: null, out: () => {}, resolve: null });

describe("headless start-up", () => {
  tempHome("headless-warm");
  let spy: ReturnType<typeof spyOn<typeof fetch, "preconnect">> | undefined;
  afterEach(() => { spy?.mockRestore(); spy = undefined; });

  test("the provider connection and the plugin host are started as soon as the run holds its conversation", async () => {
    const urls: string[] = [];
    spy = spyOn(fetch, "preconnect").mockImplementation((url) => { urls.push(String(url)); });
    const code = await runHeadless(options("claude-sonnet-5-5"));
    expect(code).toBe(1);
    expect(urls).toEqual(["https://api.anthropic.com"]);
    const [created] = await listConversations();
    expect(created === undefined ? false : existsSync(socketPathFile(created.id))).toBe(true);
  });

  test("a scripted run opens no provider connection", async () => {
    const urls: string[] = [];
    spy = spyOn(fetch, "preconnect").mockImplementation((url) => { urls.push(String(url)); });
    process.env.ORCA_SCRIPTED = "/nonexistent";
    try { await runHeadless(options("claude-sonnet-5-5")); } finally { delete process.env.ORCA_SCRIPTED; }
    expect(urls).toEqual([]);
  });

  test("a headless chat with no bubble goes into the misc bubble", async () => {
    process.env.ORCA_SCRIPTED = "/nonexistent";
    try { await runHeadless(options("claude-sonnet-5-5")); } finally { delete process.env.ORCA_SCRIPTED; }
    const chats = await listConversations();
    expect(chats.length).toBeGreaterThan(0);
    const bubbles = new Set(chats.map(c => c.bubble));
    expect(bubbles.size).toBe(1);
    const [id = null] = [...bubbles];
    expect((id === null ? null : await readBubble(id))?.name).toBe("misc");
  });
});

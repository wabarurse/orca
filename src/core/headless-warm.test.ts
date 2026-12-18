import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { tempHome } from "../test/home";
import { runHeadless, type HeadlessOptions } from "./headless";
import { listConversations } from "./conversations";
import { socketPathFile } from "./host/where";

const options = (model: string): HeadlessOptions => ({ prompt: "hi", json: false, model, cwd: "/tmp", conversation: null, bundle: "orchestrator", yes: false, out: () => {}, resolve: null });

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
});

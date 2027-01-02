import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { ok } from "../config";
import { fakeProvider } from "../test/fake-provider";
import { tempHome } from "../test/home";
import { createConversation } from "./conversations";
import { socketPathFile } from "./host/where";
import { runtimeFor } from "./runner/runtime";
import { openSession } from "./session";

describe("opening a session", () => {
  tempHome("session-open");

  test("the model is resolved while the plugin host is still starting, not after it answered", async () => {
    const conversation = await createConversation("/tmp", "open");
    const seen: { hostServing: boolean | null; calls: number } = { hostServing: null, calls: 0 };
    const provider = fakeProvider([]);
    const opened = await openSession({
      conversation: conversation.id, agent: "orchestrator", bundle: "orchestrator", branch: null, cwd: "/tmp", fresh: false, requireInput: false,
      emit: () => {}, signal: new AbortController().signal, runtime: runtimeFor(conversation.id, "orchestrator", async () => true), compactRequested: () => false,
      model: null, effort: null, keep: null, trace: null, lock: null,
      resolve: async () => {
        seen.calls++;
        seen.hostServing ??= existsSync(socketPathFile(conversation.id));
        return ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null });
      },
    });
    expect(opened.ok).toBe(true);
    expect(seen.calls).toBe(1);
    expect(seen.hostServing).toBe(false);
  });
});

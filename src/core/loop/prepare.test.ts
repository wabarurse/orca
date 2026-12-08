import { describe, expect, test } from "bun:test";
import { fail, ok, paths, type Result } from "../../config";
import { fakeProvider, text } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation } from "../conversations";
import { pending, put } from "../inbox";
import { spanRecorder } from "../spans";
import type { Runtime } from "../tools/registry";
import { openTranscript } from "../transcript";
import { abortable, createAgent, type AgentSetup, type Resolved } from "./agent";
import { requireFits, type Window } from "./budget";
import { emptyHooks } from "./hooks";

describe("preparing a request", () => {
  const home = tempHome("prepare");
  const runtime: Runtime = { spawn: async () => { throw new Error("no"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false };

  async function setup(resolve: () => Promise<Result<Resolved>>, context: AgentSetup["context"], signal: AbortSignal) {
    const conversation = await createConversation(home.path(), "prepare");
    const transcript = openTranscript(paths.transcript(conversation.id, "orchestrator"));
    const agent = createAgent({
      conversation: conversation.id, agent: "orchestrator", role: "orchestrator", branch: null, cwd: home.path(), data: home.path(), trusted: false, pluginSkills: [], guard: [],
      transcript, tools: [], system: "test", resolve, context, hooks: emptyHooks(), runtime, emit: () => {}, signal,
      concurrency: 1, rolling: null, requireInput: true, compactRequested: () => false, spans: spanRecorder(conversation.id, "orchestrator", () => {}),
    });
    await put(conversation.id, "orchestrator", "user", "hello", { images: [], delivery: "steer" });
    return { conversation: conversation.id, transcript, agent };
  }

  test("a model that cannot be resolved ends the turn with that error after the input was read, and no provider is asked", async () => {
    const error = "unknown model \"list\" saved for this chat: it is a command word, not a model id.";
    const s = await setup(async () => fail(error), async () => ({}), new AbortController().signal);
    expect(await s.agent.run()).toEqual({ status: "failed", text: "", error });
    expect(await pending(s.conversation, "orchestrator")).toEqual([]);
    expect(s.transcript.chain().map(m => m.role)).toEqual(["user"]);
  });

  test("stopping while the model is being resolved cancels the turn at once", async () => {
    const abort = new AbortController();
    let asked = (): void => undefined;
    const resolving = new Promise<void>(done => { asked = done; });
    const s = await setup(() => { asked(); return new Promise<Result<Resolved>>(() => {}); }, async () => ({}), abort.signal);
    const running = s.agent.run();
    await resolving;
    abort.abort(new Error("stopped"));
    expect(await running).toEqual({ status: "cancelled", text: "", error: null });
  });

  test("stopping while the reference context is being read cancels the turn at once", async () => {
    const abort = new AbortController();
    const provider = fakeProvider([[text("never")]]);
    let asked = (): void => undefined;
    const reading = new Promise<void>(done => { asked = done; });
    const s = await setup(async () => ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null }),
      () => { asked(); return new Promise<Record<string, string>>(() => {}); }, abort.signal);
    const running = s.agent.run();
    await reading;
    abort.abort(new Error("stopped"));
    expect(await running).toEqual({ status: "cancelled", text: "", error: null });
    expect(provider.calls.length).toBe(0);
  });

  test("abortable passes a result or an error through and rejects with the abort reason as soon as the signal fires", async () => {
    const idle = new AbortController();
    expect(await abortable(Promise.resolve(7), idle.signal)).toBe(7);
    expect(await abortable(Promise.reject(new Error("broken")), idle.signal).catch((error: unknown) => String(error))).toBe("Error: broken");
    const stopped = new AbortController();
    const waiting = abortable(new Promise<number>(() => {}), stopped.signal).catch((error: unknown) => String(error));
    stopped.abort(new Error("stopped"));
    expect(await waiting).toBe("Error: stopped");
    expect(await abortable(Promise.resolve(7), stopped.signal).catch((error: unknown) => String(error))).toBe("Error: stopped");
  });

  test("a context that does not fit a window orca only assumed says that the model is unknown", () => {
    const window = (model: string): Window => ({ model, system: "x".repeat(600_000), tools: [], contextLimit: null, measured: null });
    const blocked = (model: string): string => {
      try { requireFits(window(model), [], "model request"); return ""; }
      catch (error) { return String(error); }
    };
    expect(blocked("list")).toContain("context blocked: model request does not fit the model's window");
    expect(blocked("list")).toContain("orca does not know the model \"list\" and assumed a 128000-token window; orca model list shows the available models.");
    expect(blocked("claude-opus-4-6")).toContain("context blocked: model request does not fit the model's window");
    expect(blocked("claude-opus-4-6")).not.toContain("orca does not know the model");
  });
});

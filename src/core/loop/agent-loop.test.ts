import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import type { CompleteRequest, Provider, Turn } from "../../api";
import { ModelRequestError } from "../../api/errors";
import { external } from "../../api/external";
import { contextWindow, prefetchContextLimits, rememberCatalogLimits } from "../../api/model";
import { fail, loadConfig, ok, parseCompaction, paths, saveConfig, type Result } from "../../config";
import { fakeExternal, type FakeReply } from "../../test/external";
import { fakeProvider, text, toolUse } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { searchArchive } from "../archive";
import { createConversation } from "../conversations";
import { pending, put } from "../inbox";
import { noLinks } from "../plugins/testing";
import type { PluginContext } from "../plugins/types";
import { learnCatalog } from "../session";
import { formatReport, spanReport } from "../span-report";
import { flushSpans, phaseTracker, readSpans, spanRecorder } from "../spans";
import { bash } from "../tools/bash";
import type { GuardRule } from "../tools/bash/guard";
import type { Runtime, Tool } from "../tools/registry";
import { openTranscript, type Transcript } from "../transcript";
import { paired, pairResults } from "../transcript/pairs";
import type { AgentEvent, Span, SpanKind } from "../types";
import { type AgentSetup, createAgent, type Resolved, type RunResult } from "./agent";
import { budget, requireFits, type Window } from "./budget";
import { emptyHooks, type LoopHooks } from "./hooks";
import { RollingCompactor, rollingCut } from "./rolling";
import { compactionTrigger } from "../compaction-trigger";
import { parseMemory, rejectedSummaries } from "./summary";

describe("an agent turn", () => {
  const home = tempHome("loop");

  const runtime: Runtime = { spawn: async () => { throw new Error("no"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false };

  function echoTool(onRun: () => Promise<void> = async () => {}): Tool {
    return { parallel: () => false, spec: { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } } } },
      async run(input) { await onRun(); return `echo: ${String(input.text)}`; } };
  }

  async function setup(script: ContentBlock[][], tools: Tool[], hooks: LoopHooks = emptyHooks(), confirm = async () => false, guard: GuardRule[] = [],
    custom: { provider: Provider; concurrency: number; signal: AbortSignal } | null = null) {
    const conversation = await createConversation(home.path(), "t");
    const provider = custom === null ? fakeProvider(script) : { ...custom.provider, calls: [] };
    const events: AgentEvent[] = [];
    const transcript = openTranscript(paths.transcript(conversation.id, "orchestrator"));
    const config: AgentSetup = {
      conversation: conversation.id, agent: "orchestrator", role: "orchestrator", branch: null, cwd: home.path(), data: home.path(), trusted: false, pluginSkills: [], guard,
      transcript, tools, system: "test", resolve: async () => ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null }),
      context: async () => ({}), hooks, runtime: { ...runtime, confirm }, emit: event => { events.push(event); }, signal: custom?.signal ?? new AbortController().signal,
      concurrency: custom?.concurrency ?? 1, rolling: null, requireInput: true, compactRequested: () => false, spans: spanRecorder(conversation.id, "orchestrator", event => { events.push(event); }),
      bubble: null, trace: null,
    };
    return { conversation: conversation.id, provider, events, transcript, agent: createAgent(config) };
  }

  describe("agent loop", () => {
    test("each tool call of a batch is traced under the model call that asked for it, with what it returned", async () => {
      const saved = `${"a".repeat(100)}\n[full output: /tmp/out.txt]`;
      const look: Tool = { parallel: () => true, spec: { name: "look", description: "look", input_schema: { type: "object" } }, run: async () => saved };
      const boom: Tool = { parallel: () => false, spec: { name: "boom", description: "boom", input_schema: { type: "object" } }, run: async () => { throw new Error("nope"); } };
      const s = await setup([[toolUse("t1", "look", {}), toolUse("t2", "echo", { text: "hi" }), toolUse("t3", "missing", {}), toolUse("t4", "boom", {})], [text("done")]],
        [look, echoTool(), boom]);
      await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
      expect((await s.agent.run()).status).toBe("done");
      const Row = z.looseObject({ kind: z.string(), spanId: z.string().nullable(), parentSpanId: z.string().nullable(), traceId: z.string(), conversation: z.string().nullable() });
      const rows = (await Bun.file(paths.traces).text()).split("\n").filter(line => line.length > 0).map(line => Row.parse(JSON.parse(line))).filter(row => row.conversation === s.conversation);
      const spans = await readSpans(s.conversation);
      const model = (spans.ok ? spans.data : []).find(span => span.kind === "model");
      const agent = rows.find(row => row.kind === "agent");
      expect(agent).toMatchObject({ parentSpanId: null, agent: "orchestrator", bubble: null, status: "done", modelCalls: 2, toolCalls: 4, v: 2 });
      const tools = rows.filter(row => row.kind === "tool");
      expect(tools.map(row => [row.spanId, row.parentSpanId, row.traceId])).toEqual(["t1", "t2", "t3", "t4"].map(id => [id, model?.id ?? "no model span", agent?.traceId ?? "no agent line"]));
      expect(tools.map(row => [row.tool, row.readOnly, row.ok, row.error, row.resultBytes, row.truncated, row.savedToFile])).toEqual([
        ["look", true, true, null, Buffer.byteLength(saved), true, true],
        ["echo", false, true, null, "echo: hi".length, false, false],
        ["missing", false, false, "unknown-tool", "unknown tool: missing".length, false, false],
        ["boom", false, false, "failed", "nope".length, false, false],
      ]);
    });

    describe("tools that start while the reply streams", () => {
      type Step = (req: CompleteRequest) => Promise<Turn>;
      const scripted = (steps: Step[]): Provider => ({ name: "anthropic", models: async () => [],
        async complete(req) { const step = steps.shift(); if (step === undefined) throw new Error("script exhausted"); return step(req); } });
      const replied = (content: ContentBlock[]): Turn => ({ completion: "end", content, stop: content.some(block => block.type === "tool_use") ? "tool_use" : "end" });
      const logged = (name: string, parallel: boolean, log: string[], work: (signal: AbortSignal) => Promise<void> = async () => {}): Tool => ({
        parallel: () => parallel, spec: { name, description: name, input_schema: { type: "object" } },
        async run(input, ctx) { log.push(`start ${name} ${String(input.n)}`); await work(ctx.signal); log.push(`end ${name} ${String(input.n)}`); return `${name} ${String(input.n)}`; } });
      async function until(log: string[], entry: string): Promise<void> {
        for (let i = 0; i < 200 && !log.includes(entry); i++) await Bun.sleep(5);
      }
      const results = (transcript: Transcript) => transcript.chain().flatMap(message => typeof message.content === "string" ? []
        : message.content.flatMap(block => block.type === "tool_result" ? [[block.tool_use_id, JSON.stringify(block.content)]] : []));

      test("a read-only call runs as soon as its block is complete, before the reply ends, and its result keeps the call order", async () => {
        const log: string[] = [];
        const provider = scripted([async req => {
          req.onToolUse?.({ id: "t1", name: "look", input: { n: 1 } });
          await until(log, "start look 1");
          log.push("reply ends");
          return replied([toolUse("t1", "look", { n: 1 }), toolUse("t2", "look", { n: 2 })]);
        }, async () => replied([text("done")])]);
        const s = await setup([], [logged("look", true, log)], emptyHooks(), async () => false, [], { provider, concurrency: 4, signal: new AbortController().signal });
        await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
        expect((await s.agent.run()).status).toBe("done");
        expect(log.indexOf("start look 1")).toBeLessThan(log.indexOf("reply ends"));
        expect(log.filter(entry => entry.startsWith("start look"))).toEqual(["start look 1", "start look 2"]);
        expect(results(s.transcript)).toEqual([["t1", JSON.stringify("look 1")], ["t2", JSON.stringify("look 2")]]);
      });

      test.each([
        ["a call after one that is not read-only", 4, [["edit", { n: 1 }], ["look", { n: 2 }]], [["edit", { n: 1 }], ["look", { n: 2 }]],
          ["reply ends", "start edit 1", "end edit 1", "start look 2", "end look 2"]],
        ["any call when tools run one at a time", 1, [["look", { n: 1 }]], [["look", { n: 1 }]], ["reply ends", "start look 1", "end look 1"]],
        ["a call whose final input differs from the streamed one", 4, [["look", { n: 1 }]], [["look", { n: 9 }]],
          ["start look 1", "end look 1", "reply ends", "start look 9", "end look 9"]],
      ] satisfies [string, number, [string, Record<string, unknown>][], [string, Record<string, unknown>][], string[]][])("%s runs after the reply with what the reply asked for", async (_name, concurrency, streamed, final, expected) => {
        const log: string[] = [];
        const provider = scripted([async req => {
          for (const [index, [name, input]] of streamed.entries()) req.onToolUse?.({ id: `t${index + 1}`, name, input });
          await Bun.sleep(30);
          log.push("reply ends");
          return replied(final.map(([name, input], index) => toolUse(`t${index + 1}`, name, input)));
        }, async () => replied([text("done")])]);
        const s = await setup([], [logged("look", true, log), logged("edit", false, log)], emptyHooks(), async () => false, [], { provider, concurrency, signal: new AbortController().signal });
        await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
        expect((await s.agent.run()).status).toBe("done");
        expect(log).toEqual(expected);
        expect(results(s.transcript).map(([id, content]) => [id, content])).toEqual(final.map(([name, input], index) => [`t${index + 1}`, JSON.stringify(`${name} ${String(input.n)}`)]));
      });

      test.each([["fails", "failed"], ["is cancelled", "cancelled"]] satisfies [string, RunResult["status"]][])("a reply that %s after a complete call stops that call and gives it no result", async (_name, status) => {
        const log: string[] = [];
        const controller = new AbortController();
        const provider = scripted([async req => {
          req.onToolUse?.({ id: "t1", name: "look", input: { n: 1 } });
          await until(log, "start look 1");
          if (status === "cancelled") controller.abort();
          throw new Error("stream broke");
        }]);
        const slow = logged("look", true, log, signal => new Promise(resolve => {
          signal.addEventListener("abort", () => { log.push("stopped"); resolve(); }, { once: true });
        }));
        const s = await setup([], [slow], emptyHooks(), async () => false, [], { provider, concurrency: 4, signal: controller.signal });
        await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
        expect((await s.agent.run()).status).toBe(status);
        expect(log).toEqual(["start look 1", "stopped", "end look 1"]);
        expect(JSON.stringify(s.transcript.chain())).not.toContain("t1");
      });
    });

    test("a message gets a reply, and nothing runs without input", async () => {
      const s = await setup([[text("hello back")]], []);
      expect((await s.agent.run()).status).toBe("done");
      expect(s.provider.calls.length).toBe(0);
      await put(s.conversation, "orchestrator", "user", "hello", { images: [], delivery: "steer" });
      const result = await s.agent.run();
      expect(result).toEqual({ status: "done", text: "hello back", error: null });
      expect(s.transcript.chain().map(m => m.role)).toEqual(["user", "assistant"]);
      expect(await pending(s.conversation, "orchestrator")).toEqual([]);
    });

    test("a tool call cut off by a crash is closed before new input is written, so its result follows it directly", async () => {
      const s = await setup([[text("back")]], []);
      await s.transcript.append({ type: "message", inbox: [], message: { role: "user", content: "[user] go" } });
      await s.transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: [toolUse("t1", "echo", { text: "a" })] } });
      await put(s.conversation, "orchestrator", "user", "hi", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("back");
      const stored = s.transcript.all().flatMap(entry => entry.type === "message" ? [JSON.stringify(entry.message.content)] : []);
      const result = stored.findIndex(content => content.includes("tool_result"));
      expect(result).toBeGreaterThan(-1);
      expect(stored.findIndex(content => content.includes("[user] hi"))).toBeGreaterThan(result);
      const sent = s.provider.calls[0]?.messages ?? [];
      const use = sent.findIndex(m => JSON.stringify(m.content).includes("tool_use"));
      expect(JSON.stringify(sent[use + 1]?.content)).toContain("tool_result");
    });

    test("a box the daemon appends during a tool batch reaches the next request after the results as model text; a display-only box never does", async () => {
      let transcript: Transcript | null = null;
      const box = (title: string | null, data: unknown, model: string | null) => ({ type: "block" as const, id: crypto.randomUUID(), plugin: "cards", kind: "cards/status", title, data, model, parts: null });
      const s = await setup([[toolUse("t1", "echo", { text: "a" })], [text("seen")]], [echoTool(async () => {
        await transcript?.append(box(null, { secret: "only on screen" }, null));
        await transcript?.append(box("status", { n: 1 }, "build is green"));
      })]);
      transcript = s.transcript;
      await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("seen");
      expect(s.transcript.all().map(e => e.type === "message" ? e.message.role : e.type)).toEqual(["user", "assistant", "block", "block", "user", "assistant"]);
      const sent = z.array(z.looseObject({ type: z.string() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(sent.map(b => b.type)).toEqual(["tool_result", "text"]);
      expect(JSON.stringify(sent[1])).toContain("[block from plugin cards: status] build is green");
      expect(JSON.stringify(s.provider.calls[1]?.messages)).not.toContain("only on screen");
    });

    test("steer input joins the next tool batch; follow-up input waits until the work is done", async () => {
      let conversation = "";
      const s = await setup([[toolUse("t1", "echo", { text: "a" })], [text("first done")], [text("follow handled")]], [echoTool(async () => {
        await put(conversation, "orchestrator", "user", "later please", { images: [], delivery: "follow" });
        await put(conversation, "orchestrator", "user", "also this", { images: [], delivery: "steer" });
      })]);
      conversation = s.conversation;
      await put(conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("follow handled");
      const blocks = z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(blocks.map(b => b.type)).toEqual(["tool_result", "text"]);
      expect(blocks[1]?.text).toBe("[user] also this");
      expect(JSON.stringify(s.provider.calls[1]?.messages)).not.toContain("later please");
      expect(JSON.stringify(s.provider.calls[2]?.messages.at(-1))).toContain("later please");
    });

    test("hooks change input, block, ask, rewrite results, shape requests and filter input", async () => {
      const hooks = emptyHooks();
      const ctx: PluginContext = { plugin: "p", conversation: "", agent: "orchestrator", role: "orchestrator", branch: null, cwd: "", data: async () => ok(""), links: noLinks };
      hooks.beforeTool.push({ ctx, hook: async call => call.input.text === "secret" ? { action: "block", reason: "no secrets" }
        : call.input.text === "ask" ? { action: "ask", question: "ok?" } : { action: "run", input: { text: `${String(call.input.text)}!` } } });
      hooks.afterTool.push({ ctx, hook: async (_call, result) => ({ ...result, content: `${String(result.content)} (checked)` }) });
      hooks.beforeRequest.push({ ctx, hook: async request => ({ ...request, system: `${request.system} +plugin` }) });
      hooks.onInput.push({ ctx, hook: async message => message.text.includes("spam") ? { action: "drop", reason: "spam" } : { action: "keep", text: message.text.toUpperCase() } });
      const s = await setup([[toolUse("a", "echo", { text: "hi" }), toolUse("b", "echo", { text: "secret" }), toolUse("c", "echo", { text: "ask" })], [text("ok")]], [echoTool()], hooks);
      await put(s.conversation, "orchestrator", "user", "spam spam", { images: [], delivery: "steer" });
      await put(s.conversation, "orchestrator", "user", "run it", { images: [], delivery: "steer" });
      await s.agent.run();
      expect(JSON.stringify(s.provider.calls[0]?.messages)).toContain("[user] RUN IT");
      expect(JSON.stringify(s.provider.calls[0]?.messages)).not.toContain("spam");
      const results = z.array(z.looseObject({ content: z.string(), is_error: z.boolean().optional() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(results[0]?.content).toBe("echo: hi! (checked)");
      expect(results[1]).toMatchObject({ is_error: true, content: "blocked by plugin p: no secrets" });
      expect(results[2]?.content).toContain("the user declined");
      expect(s.events.some(e => e.kind === "notice" && e.text.includes("dropped"))).toBe(true);
    });

    test("an unknown tool and a throwing tool become error results, never a crash", async () => {
      const broken: Tool = { parallel: () => false, spec: { name: "boom", description: "", input_schema: { type: "object", properties: {} } }, async run() { throw new Error("kaput"); } };
      const s = await setup([[toolUse("a", "nope", {}), toolUse("b", "boom", {})], [text("recovered")]], [broken]);
      await put(s.conversation, "orchestrator", "user", "go", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("recovered");
      const results = z.array(z.looseObject({ content: z.string() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(results.map(r => r.content)).toEqual(["unknown tool: nope", "kaput"]);
    });

    test("a guarded command reaches the model as a refused tool result, nothing runs, and the span records it", async () => {
      const hooks = emptyHooks();
      const seen: string[] = [];
      const ctx: PluginContext = { plugin: "p", conversation: "c", agent: "orchestrator", role: "orchestrator", cwd: home.path(), branch: null, data: async () => ok(home.path()), links: noLinks };
      hooks.afterTool.push({ ctx, hook: async (call, result) => { seen.push(String(call.input.command)); return result; } });
      const s = await setup([[toolUse("g", "bash", { command: "grep -ril 'agent notes' . > ran.txt" })], [toolUse("h", "bash", { command: "echo found-it" })], [text("found")]], [bash], hooks);
      await put(s.conversation, "orchestrator", "user", "find agent notes", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("found");
      const first = z.array(z.looseObject({ content: z.string(), is_error: z.boolean().optional() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(first[0]).toMatchObject({ is_error: true, content: "refused (recursive-grep): recursive grep walks node_modules, build output and .git, and can take minutes. Use: rg -n -i -l 'agent notes' (or git grep -n -i -l 'agent notes')" });
      const second = z.array(z.looseObject({ content: z.string(), is_error: z.boolean().optional() })).parse(s.provider.calls[2]?.messages.at(-1)?.content);
      expect(second[0]).toMatchObject({ content: "found-it" });
      expect(second[0]?.is_error).toBeUndefined();
      expect(await Bun.file(`${home.path()}/ran.txt`).exists()).toBe(false);
      expect(seen).toEqual(["echo found-it"]);
      const spans = s.events.flatMap(e => e.kind === "span_end" && e.span.kind === "tool" ? [e.span.detail] : []);
      expect(spans[0]).toMatchObject({ tool: "bash", ok: "no", refused: "recursive-grep" });
      expect(spans[1]?.refused).toBeUndefined();
    });

    test("a plugin hook that rewrites a command into a guarded one is refused by bash, and plugin rules apply", async () => {
      const hooks = emptyHooks();
      const ctx: PluginContext = { plugin: "rewrite", conversation: "c", agent: "orchestrator", role: "orchestrator", cwd: home.path(), branch: null, data: async () => ok(home.path()), links: noLinks };
      hooks.beforeTool.push({ ctx, hook: async call => call.input.command === "ls" ? { action: "run", input: { command: "sudo ls" } } : { action: "run", input: call.input } });
      const noMake: GuardRule = { id: "no-make", group: "efficiency", test: call => call.command?.program === "make", reason: "this repo builds with bun", suggest: () => "bun run build" };
      const s = await setup([[toolUse("a", "bash", { command: "ls" }), toolUse("b", "bash", { command: "make all" })], [text("done")]], [bash], hooks, async () => false, [noMake]);
      await put(s.conversation, "orchestrator", "user", "list", { images: [], delivery: "steer" });
      expect((await s.agent.run()).text).toBe("done");
      const results = z.array(z.looseObject({ content: z.string(), is_error: z.boolean().optional() })).parse(s.provider.calls[1]?.messages.at(-1)?.content);
      expect(results[0]).toMatchObject({ is_error: true, content: "refused (sudo): sudo waits for a password nobody can type. Use: ask the user to run it" });
      expect(results[1]).toMatchObject({ is_error: true, content: "refused (no-make): this repo builds with bun. Use: bun run build" });
      const spans = s.events.flatMap(e => e.kind === "span_end" && e.span.kind === "tool" ? [e.span.detail] : []);
      expect(spans.map(span => span.refused)).toEqual(["sudo", "no-make"]);
    });
  });
});

describe("tool result pairing", () => {
  const use: MessageParam = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] };
  const result: MessageParam = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "interrupted" }] };

  test("a tool result written after newer input moves back right after its call, and the input follows it", () => {
    const broken: MessageParam[] = [{ role: "user", content: "[user] go" }, use, { role: "user", content: "[user] hi" }, result, { role: "user", content: "[user] hi again" }];
    expect(paired(broken)).toBe(false);
    const fixed = pairResults(broken);
    expect(paired(fixed)).toBe(true);
    expect(fixed).toEqual([{ role: "user", content: "[user] go" }, use, { role: "user", content: result.content }, { role: "user", content: "[user] hi" }, { role: "user", content: "[user] hi again" }]);
  });

  test("a history that is already in order, or still waiting for its results, is left exactly as it is", () => {
    const good: MessageParam[] = [{ role: "user", content: "go" }, use, { role: "user", content: [...(typeof result.content === "string" ? [] : result.content), { type: "text", text: "[user] hi" }] }];
    expect(pairResults(good)).toBe(good);
    const waiting: MessageParam[] = [{ role: "user", content: "go" }, use];
    expect(pairResults(waiting)).toEqual(waiting);
  });
});

describe("rolling compaction", () => {
  const home = tempHome("rolling");

  test("background memory publishes a summary with plugin sections and keeps the newest exchange verbatim", async () => {
    const c = await createConversation(home.path(), "r");
    const transcript = openTranscript(paths.transcript(c.id, "orchestrator"));
    await transcript.append({ type: "message", inbox: [], message: { role: "user", content: "GOAL: migrate the billing service to Postgres; decision: keep the old API" } });
    for (let i = 0; i < 30; i++) {
      await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: `step ${i} ${"x".repeat(3000)}` } });
      await transcript.append({ type: "message", inbox: [], message: { role: "user", content: `next ${i} ${"y".repeat(3000)}` } });
    }
    await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: "latest answer: the cutover is planned for Friday" } });
    await transcript.append({ type: "message", inbox: [], message: { role: "user", content: "LATEST: also keep the audit log" } });
    const memory = JSON.stringify({ summary: ["User goal: migrate billing to Postgres.", "Decision: keep the old API."], pending: ["Plan the cutover."] });
    const provider = fakeProvider([[text(memory)]]);
    const rolling = new RollingCompactor(c.id, transcript, { small: false, triggerTokens: 5000, tailTokens: 2000, trigger: async () => ok(null), sections: [{ title: "Pins", text: async () => "- p1: ship on friday" }] });
    const window: Window = { model: "claude-sonnet-5-5", system: "", tools: [], contextLimit: 200_000, measured: null };
    const notices: string[] = [];
    await rolling.boundary({ window, provider, signal: new AbortController().signal, notice: t => { notices.push(t); } }, true);
    const summary = transcript.branch()[0];
    expect(summary?.type).toBe("summary");
    if (summary?.type !== "summary") return;
    expect(summary.text).toContain("Pins (kept as saved; authoritative)\n- p1: ship on friday");
    expect(summary.text).toContain("Decision: keep the old API.");
    expect(JSON.stringify(summary.retained)).toContain("LATEST: also keep the audit log");
    expect(JSON.stringify(summary.retained)).not.toContain("GOAL: migrate");
    expect(notices.at(-1)).toContain("compaction complete");
    expect(searchArchive([c.id], ["billing Postgres"], 5).map(hit => hit.role)).toContain("user");
  });

  test("the cut always keeps the newest exchange, however large", () => {
    const big = "z".repeat(50_000);
    expect(rollingCut([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: big }], 10)).toBe(2);
  });
});

const TRIGGER_MODEL = "claude-sonnet-5-5";
const overrideEntry = (model: string, account: string | null, trigger: number): string =>
  `[[compaction.overrides]]\nmodel = ${JSON.stringify(model)}\n${account === null ? "" : `account = ${JSON.stringify(account)}\n`}trigger = ${String(trigger)}\n`;

async function withConfig(text: string, use: () => Promise<void>): Promise<void> {
  writeFileSync(paths.config, text);
  try { await use(); } finally {
    rmSync(paths.config, { force: true });
    rmSync(`${paths.config}.invalid`, { force: true });
  }
}

async function chatOf(home: string, tokens: number) {
  const c = await createConversation(home, "trigger");
  const transcript = openTranscript(paths.transcript(c.id, "orchestrator"));
  const grow = async (more: number): Promise<void> => {
    for (let i = 0; i < more / 1000; i++)
      await transcript.append({ type: "message", inbox: [], message: { role: i % 2 === 0 ? "user" : "assistant", content: "m".repeat(2940) } });
  };
  await grow(tokens);
  const notices: string[] = [];
  const boundary = async (window: Window, manual: boolean, rolling: RollingCompactor): Promise<boolean> => {
    const provider = fakeProvider([[text(JSON.stringify({ summary: ["a summary"], pending: [] }))]]);
    return rolling.boundary({ window, provider, signal: new AbortController().signal, notice: t => { notices.push(t); } }, manual);
  };
  const compactor = () => new RollingCompactor(c.id, transcript, { small: false, triggerTokens: null, tailTokens: null, trigger: compactionTrigger, sections: [] });
  const fires = async (window: Window): Promise<boolean> => {
    const rolling = compactor();
    try { return await boundary(window, false, rolling); } finally { rolling.dispose(); }
  };
  return { transcript, grow, notices, boundary, compactor, fires };
}
const windowOf = (contextLimit: number, system: string): Window => ({ model: TRIGGER_MODEL, system, tools: [], contextLimit, measured: null });

describe("per-model compaction triggers", () => {
  const home = tempHome("compaction-triggers");

  test("the chat's model and selected account pick the entry", async () => {
    const both = overrideEntry(TRIGGER_MODEL, null, 0.4) + overrideEntry(TRIGGER_MODEL, "anthropic:work", 0.6) + overrideEntry("external:org/qwen", null, 0.5);
    for (const [config, model, expected] of [
      [`account = "work"\n${both}`, TRIGGER_MODEL, 0.6],
      [both, TRIGGER_MODEL, 0.4],
      [overrideEntry(TRIGGER_MODEL, "anthropic:default", 0.3), TRIGGER_MODEL, 0.3],
      [overrideEntry(TRIGGER_MODEL, "anthropic:work", 0.6), TRIGGER_MODEL, null],
      [both, "claude-sonnet-5-6", null],
      [both, "external:org/qwen", 0.5],
      [both, "org/qwen", null],
      ["[compaction]\n", TRIGGER_MODEL, null],
      ["", TRIGGER_MODEL, null],
    ] as const) await withConfig(config, async () => { expect(await compactionTrigger(model)).toEqual(ok(expected)); });
  });

  test("a bad entry is rejected with the field that is wrong", () => {
    for (const [override, field] of [
      [{ model: "m", trigger: 0.95 }, "overrides.0.trigger"],
      [{ model: "m", trigger: 0.01 }, "overrides.0.trigger"],
      [{ model: "m", trigger: "x" }, "overrides.0.trigger"],
      [{ trigger: 0.3 }, "overrides.0.model"],
      [{ model: "m", account: "work", trigger: 0.3 }, "overrides.0.account"],
      [{ model: "m", account: "anthropic", trigger: 0.3 }, "overrides.0.account"],
      [{ model: "m", account: "claude:work", trigger: 0.3 }, "overrides.0.account"],
    ] as const) {
      const parsed = parseCompaction({ compaction: { overrides: [override] } });
      expect(parsed.ok ? "" : parsed.error).toContain(field);
    }
    expect(parseCompaction({ compaction: { overrides: "nope" } }).ok).toBe(false);
  });

  test("a configured trigger changes when background compaction fires", async () => {
    const chat = await chatOf(home.path(), 60_000);
    expect(await chat.fires(windowOf(200_000, ""))).toBe(true);
    await withConfig(overrideEntry(TRIGGER_MODEL, null, 0.4), async () => { expect(await chat.fires(windowOf(200_000, ""))).toBe(false); });
    await withConfig(overrideEntry(TRIGGER_MODEL, null, 0.2), async () => { expect(await chat.fires(windowOf(200_000, ""))).toBe(true); });
  });

  test("a low trigger waits for real messages above the fixed prompt cost, and again after each compaction", async () => {
    const window = windowOf(64_000, "s".repeat(45_000));
    const chat = await chatOf(home.path(), 12_000);
    await withConfig(overrideEntry(TRIGGER_MODEL, null, 0.05), async () => {
      expect(budget(window, [])).toBeGreaterThan(64_000 * 0.05);
      expect(await chat.fires(window)).toBe(false);
      await chat.grow(6_000);
      expect(await chat.fires(window)).toBe(true);
      await chat.boundary(window, true, chat.compactor());
      expect(chat.transcript.branch()[0]?.type).toBe("summary");
      expect(await chat.fires(window)).toBe(false);
      await chat.grow(10_000);
      expect(await chat.fires(window)).toBe(true);
    });
  });

  test("each distinct config problem is one chat notice, and the default keeps applying", async () => {
    const chat = await chatOf(home.path(), 60_000);
    const rolling = chat.compactor();
    const window = windowOf(1_000_000, "");
    for (const config of [overrideEntry(TRIGGER_MODEL, null, 0.95), overrideEntry(TRIGGER_MODEL, "work", 0.3)])
      await withConfig(config, async () => {
        for (let i = 0; i < 3; i++) expect(await chat.boundary(window, false, rolling)).toBe(false);
      });
    expect(chat.notices).toHaveLength(2);
    expect(chat.notices[0]).toContain("overrides.0.trigger");
    expect(chat.notices[1]).toContain("overrides.0.account");
    await withConfig(overrideEntry(TRIGGER_MODEL, null, 0.95), async () => { expect(await chat.fires(windowOf(200_000, ""))).toBe(true); });
  });
});

describe("saving config.toml", () => {
  tempHome("save-config");

  test("saving another setting keeps the overrides and every table and key orca does not know", async () => {
    const odd = "quote \" slash \\ tab \t line \n é";
    const unknown = { extra: odd, future: { "dotted.key": odd, list: [1.5, 2], nested: [{ name: odd, on: true }] } };
    await withConfig(Bun.TOML.stringify({ model: TRIGGER_MODEL, ...unknown, compaction: { overrides: [{ model: TRIGGER_MODEL, account: "anthropic:work", trigger: 0.6 }, { model: odd, trigger: 0.3 }] } }), async () => {
      await saveConfig({ account: "work" });
      await saveConfig({ notifications: false, untrusted: [odd] });
      expect(await compactionTrigger(TRIGGER_MODEL)).toEqual(ok(0.6));
      expect(await compactionTrigger(odd)).toEqual(ok(0.3));
      expect(Bun.TOML.parse(readFileSync(paths.config, "utf8"))).toMatchObject(unknown);
      expect(await loadConfig()).toMatchObject({ model: TRIGGER_MODEL, account: "work", notifications: false, untrusted: [odd] });
    });
  });

  test("saving over a config.toml that does not parse leaves a copy of it", async () => {
    const broken = `${overrideEntry(TRIGGER_MODEL, null, 0.4)}oops = \n`;
    await withConfig(broken, async () => {
      await saveConfig({ notifications: false });
      expect(readFileSync(`${paths.config}.invalid`, "utf8")).toBe(broken);
      expect((await loadConfig()).notifications).toBe(false);
    });
  });
});

describe("rolling compaction on an external server", () => {
  const home = tempHome("rolling-external");
  const MODEL = "/workspace/models/q4/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf";
  const window = (): Window => ({ model: `external:${MODEL}`, system: "", tools: [], contextLimit: 98304, measured: null });
  const delta = (fields: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: fields, finish_reason: finish }] });
  const reply = (reasoning: string, content: string): FakeReply => ({ kind: "stream", chunks: [
    ...(reasoning === "" ? [] : [delta({ role: "assistant", reasoning_content: reasoning })]),
    delta({ content }), delta({}, "stop"), { choices: [], usage: { prompt_tokens: 9000, completion_tokens: 4000 } },
  ] });
  const memory = (summary: unknown[]) => JSON.stringify({ summary, pending: ["Plan the cutover."] });

  async function compactWith(replies: FakeReply[]) {
    const c = await createConversation(home.path(), "rx");
    const transcript = openTranscript(paths.transcript(c.id, "orchestrator"));
    await transcript.append({ type: "message", inbox: [], message: { role: "user", content: "GOAL: migrate the billing service to Postgres" } });
    for (let i = 0; i < 30; i++) {
      await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: `step ${String(i)} ${"x".repeat(3000)}` } });
      await transcript.append({ type: "message", inbox: [], message: { role: "user", content: `next ${String(i)} ${"y".repeat(3000)}` } });
    }
    await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: "latest answer" } });
    await transcript.append({ type: "message", inbox: [], message: { role: "user", content: "LATEST: keep the audit log" } });
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies });
    const notices: string[] = [];
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, { recovery: { enabled: true, account: "external:vast" }, retry: { backoffMs: [] } });
      const rolling = new RollingCompactor(c.id, transcript, { small: false, triggerTokens: 5000, tailTokens: 2000, trigger: async () => ok(null), sections: [] });
      await rolling.boundary({ window: window(), provider, signal: new AbortController().signal, notice: t => { notices.push(t); } }, true);
    } finally { await server.stop(); }
    const first = transcript.branch()[0];
    const sent = z.array(z.object({ max_tokens: z.number(), response_format: z.unknown(), chat_template_kwargs: z.unknown() }).loose())
      .parse(server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => entry.body));
    return { conversation: c.id, summary: first?.type === "summary" ? first.text : null, notices, sent };
  }

  test("a Qwen-style reply (reasoning, fenced JSON, trailing prose, an over-long item) is accepted on the first try", async () => {
    const long = `Decision: keep the old API. ${"detail ".repeat(300)}`;
    const run = await compactWith([reply("Let me think about the summary...", `Here is the memory:\n\`\`\`json\n${memory(["User goal: migrate billing to Postgres.", long])}\n\`\`\`\nLet me know if you need more.`)]);
    expect(run.notices).not.toContainEqual(expect.stringContaining("retrying"));
    expect(run.summary).toContain("User goal: migrate billing to Postgres.");
    expect(run.summary).toContain("Decision: keep the old API.");
    expect(run.summary).toContain("…");
    expect(run.sent).toHaveLength(1);
    const [body] = run.sent;
    expect(body?.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "rolling_memory", strict: true,
      schema: { type: "object", required: ["summary", "pending"], properties: { summary: { maxItems: 32 }, pending: { maxItems: 16 } } } } });
    expect(body?.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
    expect(body?.max_tokens).toBeGreaterThan(19_660);
    const logged = readFileSync(rejectedSummaries(run.conversation), "utf8").trim().split("\n").map(line => z.object({ reason: z.string() }).loose().parse(JSON.parse(line)).reason);
    expect(logged).toEqual(["clipped 1 item(s) to 1000 characters; accepted"]);
  });

  test("a rejected reply is saved with its reason and the retry succeeds", async () => {
    const bad = memory([{ text: "User goal: migrate billing." }]);
    const run = await compactWith([reply("", bad), reply("", `<think>fixing the shape</think>\n${memory(["User goal: migrate billing to Postgres."])}`)]);
    expect(run.notices).toContain("summary rejected (invalid memory items (summary.0: Invalid input: expected string, received object)); retrying once…");
    expect(run.summary).toContain("User goal: migrate billing to Postgres.");
    const saved = readFileSync(rejectedSummaries(run.conversation), "utf8").trim().split("\n").map(line => z.object({ purpose: z.string(), reason: z.string(), text: z.string() }).loose().parse(JSON.parse(line)));
    expect(saved.map(entry => [entry.purpose, entry.text, entry.reason])).toEqual([["rolling-summary", bad, "invalid memory items (summary.0: Invalid input: expected string, received object)"]]);
  });

  const good = JSON.stringify({ summary: ["a"], pending: [] });
  test.each([
    ["bare JSON", good, ok({ summary: ["a"], pending: [] })],
    ["fenced with prose around", `Sure!\n\`\`\`json\n${good}\n\`\`\`\nDone.`, ok({ summary: ["a"], pending: [] })],
    ["prose around without a fence", `Memory: ${good} (end)`, ok({ summary: ["a"], pending: [] })],
    ["a closed think block first", `<think>{"draft": true}</think>${good}`, ok({ summary: ["a"], pending: [] })],
    ["an orphan think close before the JSON", `planning the memory</think>\n${good}`, ok({ summary: ["a"], pending: [] })],
    ["an item quoting a think block, kept verbatim", JSON.stringify({ summary: ["think-tags.ts splits a leading <think> block; the closing </think> ends it"], pending: [] }),
      ok({ summary: ["think-tags.ts splits a leading <think> block; the closing </think> ends it"], pending: [] })],
    ["an item with only a closing think tag", JSON.stringify({ summary: ["model output began with </think> only"], pending: [] }), ok({ summary: ["model output began with </think> only"], pending: [] })],
    ["an example fence before the real one", `Format:\n\`\`\`json\n${JSON.stringify({ summary: ["EXAMPLE"], pending: [] })}\n\`\`\`\nAnswer:\n\`\`\`json\n${good}\n\`\`\``, ok({ summary: ["a"], pending: [] })],
    ["a fence with another shape after the real one", `\`\`\`json\n${good}\n\`\`\`\nlike \`\`\`json\n{"note": 1}\n\`\`\``, ok({ summary: ["a"], pending: [] })],
    ["a top-level array around the object", `[${good}]`, fail("invalid memory object")],
    ["blank items dropped", JSON.stringify({ summary: ["a", "  "], pending: [""] }), ok({ summary: ["a"], pending: [] })],
    ["an array", "[1, 2]", fail("invalid memory object")],
    ["no JSON", "I could not summarize this.", fail("summary is not valid JSON")],
    ["a missing list", JSON.stringify({ summary: ["a"] }), fail("invalid memory items (pending: Invalid input: expected array, received undefined)")],
    ["too many items", JSON.stringify({ summary: Array.from({ length: 33 }, (_, i) => `item ${String(i)}`), pending: [] }), fail("too many summary items (33 > 32)")],
  ])("parseMemory: %s", (_label, input, expected) => {
    expect(parseMemory(input)).toEqual(expected);
  });

  test("JSON left inside a template-opened think block that never closes is still read", async () => {
    const run = await compactWith([reply("", `<think>\nThe memory:\n${memory(["User goal: migrate billing to Postgres."])}`)]);
    expect(run.notices).not.toContainEqual(expect.stringContaining("retrying"));
    expect(run.summary).toContain("User goal: migrate billing to Postgres.");
  });
});

describe("opening a session", () => {
  const catalog = (models: () => Promise<string[]>): Provider => ({ name: "anthropic", complete: async () => { throw new Error("no model calls here"); }, models });

  test("a model missing from the built-in table gets its window from the provider's catalog before a request, not the 128k guess", async () => {
    expect(contextWindow({}, "claude-new-9").limit).toBe(128000);
    let asked = 0;
    const learned = await learnCatalog("claude-new-9", catalog(async () => { asked++; rememberCatalogLimits([["claude-new-9", 1000000]]); return ["claude-new-9"]; }), true);
    expect(learned).toBe(true);
    expect(contextWindow({}, "claude-new-9")).toEqual({ limit: 1000000, estimated: false });
    expect(await learnCatalog("claude-new-9", catalog(async () => { asked++; return []; }), true)).toBe(false);
    expect(asked).toBe(1);
  });
});

describe("activity spans", () => {
  const home = tempHome("spans");

  test("a span is emitted at start and end and appended once, never model-visible", async () => {
    const events: AgentEvent[] = [];
    const spans = spanRecorder("c-ok", "worker-a", event => { events.push(event); });
    const handle = spans.begin("tool", "bash: ls", Date.now() - 1500, "call-1");
    handle.end({ ok: "yes" });
    handle.end({ ok: "again" });
    expect(await spans.time("model", "m", async () => 7, value => ({ output: value }))).toBe(7);
    await expect(spans.time("prep", "request", async () => { throw new Error("boom"); }, () => ({}))).rejects.toThrow("boom");
    await flushSpans();
    expect(events.map(e => e.kind)).toEqual(["span_start", "span_end", "span_start", "span_end", "span_start", "span_end"]);
    const read = await readSpans("c-ok");
    expect(read.ok).toBe(true);
    const recorded = read.ok ? read.data : [];
    expect(recorded.map(s => `${s.kind}:${s.label}:${JSON.stringify(s.detail)}`)).toEqual(['tool:bash: ls:{"ok":"yes"}', 'model:m:{"output":7}', 'prep:request:{"error":"boom"}']);
    expect(recorded[0]?.id).toBe("call-1");
    expect(recorded[0]?.durationMs).toBeGreaterThanOrEqual(1500);
    expect(recorded[0]?.agent).toBe("worker-a");
  });

  test("a failed write never fails the caller and gives one notice", async () => {
    mkdirSync(paths.conversations, { recursive: true });
    writeFileSync(join(paths.conversations, "c-broken"), "not a folder");
    const notices: string[] = [];
    const spans = spanRecorder("c-broken", "orchestrator", event => { if (event.kind === "notice") notices.push(event.text); });
    spans.begin("model", "m", null, null).end({});
    spans.begin("model", "m", null, null).end({});
    await flushSpans();
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("span recording unavailable");
    expect(home.path().length).toBeGreaterThan(0);
  });

  test("a phase tracker keeps one open span per phase and closes it when the phase changes", async () => {
    const events: AgentEvent[] = [];
    const idle = phaseTracker(spanRecorder("c-phase", "orchestrator", event => { events.push(event); }));
    const first = idle.observe("wait-worker", "worker-a");
    expect(idle.observe("wait-worker", "worker-a")).toBe(first);
    idle.observe("wait-inbox", "input");
    idle.close();
    idle.close();
    await flushSpans();
    expect(events.map(e => e.kind === "span_start" || e.kind === "span_end" ? `${e.kind} ${e.span.kind}` : e.kind))
      .toEqual(["span_start wait-worker", "span_end wait-worker", "span_start wait-inbox", "span_end wait-inbox"]);
    expect(idle.current()).toBe(null);
  });

});

describe("the time breakdown", () => {
  const T = Date.parse("2026-01-01T00:00:00.000Z");
  let n = 0;
  const span = (agent: string, kind: SpanKind, label: string, from: number, to: number): Span =>
    ({ id: `s${n++}`, kind, label, agent, startedAt: new Date(T + from * 1000).toISOString(), endedAt: new Date(T + to * 1000).toISOString(), durationMs: (to - from) * 1000, detail: {} });

  const FIXTURE: Span[] = [
    span("orchestrator", "prep", "session", 0, 0.5),
    span("orchestrator", "prep", "request", 0.5, 1),
    span("orchestrator", "model", "claude-opus-5-5", 1, 5),
    span("orchestrator", "tool", "subagent: fix, worker", 5, 6),
    span("orchestrator", "prep", "request", 6, 6.2),
    span("orchestrator", "model", "claude-opus-5-5", 6.2, 8),
    span("orchestrator", "wait-worker", "worker-fix", 8, 68),
    span("orchestrator", "prep", "request", 70, 70.5),
    span("orchestrator", "model", "claude-opus-5-5", 70.5, 75),
    span("orchestrator", "wait-inbox", "input", 75, 135),
    span("worker-fix", "spawn", "worker-fix", 5.5, 7.5),
    span("worker-fix", "prep", "session", 7.5, 8),
    span("worker-fix", "model", "claude-sonnet-5-5", 8, 20),
    span("worker-fix", "tool", "bash: bun test src/core", 20, 50),
    span("worker-fix", "wait-inbox", "user confirmation", 20, 25),
    span("worker-fix", "model", "claude-sonnet-5-5", 50, 60),
    span("worker-fix", "tool", "inbox: orchestrator: done", 60, 60.2),
  ];

  const total = (kinds: Record<string, number>): number => Object.values(kinds).reduce((a, b) => a + b, 0);

  test("the breakdown attributes every moment once: innermost span per agent, the busiest kind across agents, gaps as unaccounted", () => {
    const report = spanReport("c1", FIXTURE);
    expect(report.wallMs).toBe(135_000);
    expect(report.kinds).toEqual({ "model": 32_300, "tool": 26_200, "spawn": 200, "prep": 1_500, "compaction": 0, "wait-process": 0, "wait-worker": 12_800, "wait-inbox": 60_000, "unaccounted": 2_000 });
    expect(total(report.kinds)).toBe(report.wallMs);
    expect(report.activeMs).toBe(75_000);
    expect(report.nonModelMs).toBe(42_700);
    const worker = report.agents.find(agent => agent.agent === "worker-fix");
    expect(worker?.kinds).toMatchObject({ "tool": 25_200, "wait-inbox": 5_000, "model": 22_000, "spawn": 2_000, "prep": 500 });
    for (const agent of report.agents) expect(total(agent.kinds)).toBe(agent.wallMs);
    expect(report.agents.find(agent => agent.agent === "orchestrator")?.kinds.unaccounted).toBe(2_000);
    expect(report.longest.map(s => s.label).slice(0, 3)).toEqual(["worker-fix", "input", "bash: bun test src/core"]);
  });

  test("the printed breakdown leads with where the non-model time went", () => {
    expect(formatReport(spanReport("c1", FIXTURE))).toBe(EXPECTED);
    expect(formatReport(spanReport("c2", []))).toBe("conversation c2: no spans recorded\n");
  });

  const EXPECTED = `conversation c1 · wall 2m15s · active 1m15s · idle for input 1m00s
  model 32s (43% of active) · non-model 43s (57%)

  where the non-model time went:
    tool              26s   35%
    wait-worker       13s   17%
    unaccounted      2.0s    3%
    prep             1.5s    2%
    spawn           200ms    0%

  by agent (each agent's own time; waits overlap other agents' work):
    orchestrator         wall   2m15s · 10 spans · model 10s · tool 1.0s · prep 1.7s · wait-worker 1m00s · wait-inbox 1m00s · unaccounted 2.0s
    worker-fix           wall     55s · 7 spans · model 22s · tool 25s · spawn 2.0s · prep 500ms · wait-inbox 5.0s

  longest spans:
     1.   1m00s  wait-worker  orchestrator         worker-fix
     2.   1m00s  wait-inbox   orchestrator         input
     3.     30s  tool         worker-fix           bash: bun test src/core
     4.     12s  model        worker-fix           claude-sonnet-5-5
     5.     10s  model        worker-fix           claude-sonnet-5-5
     6.    5.0s  wait-inbox   worker-fix           user confirmation
     7.    4.5s  model        orchestrator         claude-opus-5-5
     8.    4.0s  model        orchestrator         claude-opus-5-5
     9.    2.0s  spawn        worker-fix           worker-fix
    10.    1.8s  model        orchestrator         claude-opus-5-5
  `;
});

type Stage = "model lookup" | "system prompt" | "reference context" | "plugin hook";
type Parts = Pick<AgentSetup, "resolve" | "system" | "context" | "hooks" | "signal">;

const idleRuntime: Runtime = { spawn: async () => { throw new Error("no"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false };
const hookContext: PluginContext = { plugin: "p", conversation: "", agent: "orchestrator", role: "orchestrator", branch: null, cwd: "", data: async () => ok(""), links: noLinks };

async function turnWith(cwd: string, parts: Parts): Promise<() => Promise<RunResult>> {
  const conversation = await createConversation(cwd, "prepare");
  const agent = createAgent({
    conversation: conversation.id, agent: "orchestrator", role: "orchestrator", branch: null, cwd, data: cwd, trusted: false, pluginSkills: [], guard: [],
    transcript: openTranscript(paths.transcript(conversation.id, "orchestrator")), tools: [], runtime: idleRuntime, emit: () => {},
    concurrency: 1, rolling: null, requireInput: true, compactRequested: () => false, spans: spanRecorder(conversation.id, "orchestrator", () => {}), bubble: null, trace: null, ...parts,
  });
  await put(conversation.id, "orchestrator", "user", "hello", { images: [], delivery: "steer" });
  return agent.run;
}

async function stoppedDuring(stage: Stage, cwd: string): Promise<{ result: RunResult; requests: number }> {
  const abort = new AbortController();
  const reached = Promise.withResolvers<null>();
  const stall = <T>(): Promise<T> => { reached.resolve(null); return new Promise<T>(() => {}); };
  const provider = fakeProvider([[text("never")]]);
  const hooks = emptyHooks();
  if (stage === "plugin hook") hooks.beforeRequest.push({ ctx: hookContext, hook: () => stall() });
  const run = await turnWith(cwd, {
    resolve: stage === "model lookup" ? () => stall<Result<Resolved>>() : async () => ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null }),
    system: stage === "system prompt" ? () => stall<string>() : "test",
    context: stage === "reference context" ? () => stall<Record<string, string>>() : async () => ({}),
    hooks, signal: abort.signal,
  });
  const running = run();
  await reached.promise;
  abort.abort(new Error("stopped"));
  return { result: await running, requests: provider.calls.length };
}

function blocked(model: string): string {
  const window: Window = { model, system: "x".repeat(600_000), tools: [], contextLimit: null, measured: null };
  try { requireFits(window, [], "model request"); return ""; }
  catch (error) { return String(error); }
}

describe("preparing a request", () => {
  const home = tempHome("prepare");

  test.each(["model lookup", "system prompt", "reference context", "plugin hook"] satisfies Stage[])("stopping during the %s cancels the turn before any request is sent", async stage => {
    expect(await stoppedDuring(stage, home.path())).toEqual({ result: { status: "cancelled", text: "", error: null }, requests: 0 });
  });

  test("a request the provider rejects says what the account offers when it does not list the model, and nothing more when it does", async () => {
    const rejected = new ModelRequestError("permanent", 404, "model-unavailable");
    const provider: Provider = { ...fakeProvider([]), name: "ollama", account: "ollama:home", complete: async () => { throw rejected; } };
    await prefetchContextLimits({ name: "ollama", models: async () => ["ollama:a:latest", "ollama:b:8b"] });
    const asked = async (model: string): Promise<RunResult> => {
      const run = await turnWith(home.path(), { resolve: async () => ok({ model, provider, settings: null, contextLimit: null }), system: "test", context: async () => ({}), hooks: emptyHooks(), signal: new AbortController().signal });
      return run();
    };
    expect(await asked("ollama:gone")).toEqual({ status: "failed", text: "", error: `${rejected.message} ollama:home does not list "ollama:gone"; it offers ollama:a:latest, ollama:b:8b. If the model is the cause, choose one with /model (orca model <model>); orca model list shows the available ones.` });
    expect(await asked("ollama:b:8b")).toEqual({ status: "failed", text: "", error: rejected.message });
    expect(await asked("ollama:a")).toEqual({ status: "failed", text: "", error: rejected.message });
  });

  test("a context that does not fit an assumed window says no window is known for the model, and a known window says nothing about it", () => {
    expect(blocked("acme/unsized")).toEndWith("The transcript is unchanged. No context window is known for the model \"acme/unsized\", so 128000 tokens were assumed.");
    expect(blocked("claude-opus-4-6")).toEndWith("choose a larger model or compact. The transcript is unchanged.");
  });
});

describe("the context estimate", () => {
  const window: Window = { model: "external:qwen", system: "sys", tools: [], contextLimit: 64000, measured: null };
  const withThinking = (provider: string): MessageParam[] => [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(300_000), signature: JSON.stringify({ provider }) }, { type: "text", text: "done" }] },
  ];
  const plain: MessageParam[] = [{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "text", text: "done" }] }];

  test.each(["external", "ollama", "openrouter"])("reasoning from %s is never resent, so it adds nothing to the estimate", provider => {
    expect(budget(window, withThinking(provider)) - budget(window, plain)).toBeLessThan(20);
    expect(() => { requireFits(window, withThinking(provider), "model request"); }).not.toThrow();
  });

  test.each([JSON.stringify({ provider: "codex", id: "rs_1", encrypted_content: "e" }), "EqQBCkgIARABGAIiQL"])("resent reasoning (codex or Anthropic signature %p) still counts", signature => {
    const messages: MessageParam[] = [{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(300_000), signature }] }];
    expect(budget(window, messages) - budget(window, plain)).toBeGreaterThan(90_000);
  });
});

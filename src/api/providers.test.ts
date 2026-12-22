import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { Tool as ApiTool, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import type { ResponseFunctionToolCall, ResponseOutputItem } from "openai/resources/responses/responses";
import { z } from "zod";
import { ok } from "../config";
import type { Result } from "../config/result";
import { codexSSE, fakeCodexTokens } from "../test/codex";
import { fakeProvider, text } from "../test/fake-provider";
import { png } from "../test/image-fixture";
import { anthropic, claudeMessages, claudeRequestSettings } from "./anthropic";
import { runAntigravityAcp } from "./antigravity-acp";
import { antigravityModels } from "./antigravity-models";
import { runAntigravityTurn } from "./antigravity-turn";
import { ModelRequestError } from "./errors/bounded-request";
import { modelCapabilities } from "./model/capabilities";
import { clearCatalogLimits, contextWindow } from "./model/context-window";
import { CODEX_CLIENT_VERSION, codexRequestSettings, fromResponses, openai, openaiApiKey, toResponses, toResponseTools } from "./openai";
import { contextWarning, ollama, ollamaModels, ollamaToolSupport } from "./ollama";
import { chatMessages, openrouter, readChatStream } from "./openrouter";
import { closedPort, fakeOllama, ollamaToolReply } from "../test/ollama";
import { external, externalContextWarning, externalModels, IMAGE_LEFT_OUT } from "./external";
import { ModelRequestError as RequestFailure } from "./errors";
import { fakeExternal, textReply, type FakeReply } from "../test/external";
import { providerFor } from "./model";
import type { ProviderName } from "./auth";
import type { CompleteRequest, Turn } from "./provider";
import { callTrace, metered, recordRetry, traceScope } from "./usage";

describe("Codex requests and replies", () => {
  let mockFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
  afterEach(() => { mockFetch?.mockRestore(); mockFetch = undefined; clearCatalogLimits(); });
  function intercept(handler: (request: Request) => Promise<Response>) {
    mockFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        return handler(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
      }, { preconnect: fetch.preconnect },
    ));
  }
  const call: ResponseOutputItem = { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: '{"command":"pwd"}', status: "completed" };
  const reasoning: ResponseOutputItem = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Checking the directory." }], encrypted_content: "test-encrypted-reasoning" };
  const message: ResponseOutputItem = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello", annotations: [] }] };
  const bodyShape = z.record(z.string(), z.unknown());
  async function json(req: Request): Promise<Record<string, unknown>> {
    const body: unknown = await req.json();
    return bodyShape.parse(body);
  }
  const request = (onText: (text: string) => void = () => {}): CompleteRequest => ({ model: "gpt-test", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, onText });

  test("Responses translation preserves tool IDs, errors, text order and encrypted Codex reasoning", () => {
    const messages: MessageParam[] = [
      { role: "user", content: "run pwd" },
      { role: "assistant", content: [{ type: "thinking", thinking: "Claude thinking", signature: "claude-signature" }, ...fromResponses([reasoning, message, call])] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "failed", is_error: true }, { type: "text", text: "try again" }] },
    ];
    expect(toResponses(messages)).toEqual([
      { role: "user", content: [{ type: "input_text", text: "run pwd" }] },
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "test-encrypted-reasoning" },
      { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello", annotations: [] }] },
      { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"command":"pwd"}' },
      { type: "function_call_output", call_id: "call_1", output: "Error: failed" },
      { role: "user", content: [{ type: "input_text", text: "try again" }] },
    ]);
  });

  test("tools use Responses function schemas", () => {
    const schema: ApiTool["input_schema"] = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
    expect(toResponseTools([{ name: "bash", description: "run", input_schema: schema }])).toEqual([
      { type: "function", name: "bash", description: "run", parameters: schema, strict: false },
    ]);
  });

  test("Codex streams text and tool calls through its subscription endpoint", async () => {
    const tokens = fakeCodexTokens();
    let incoming: Request | undefined;
    intercept(async (req) => {
      incoming = req;
      return codexSSE([
        { type: "response.output_text.delta", delta: "hello" },
        { type: "response.completed", response: { status: "completed", output: [reasoning, message, call] } },
      ]);
    });
    let text = "";
    const result = await openai(async () => tokens).complete(request((delta) => { text += delta; }));
    expect(text).toBe("hello");
    expect(result.stop).toBe("tool_use");
    expect(result.content).toEqual(fromResponses([reasoning, message, call]));
    if (incoming === undefined) throw new Error("no request was sent");
    expect(incoming.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(incoming.headers.get("authorization")).toBe(`Bearer ${tokens.accessToken}`);
    expect(incoming.headers.get("chatgpt-account-id")).toBe(tokens.accountId);
    expect(incoming.headers.get("originator")).toBe("codex_cli_rs");
    expect(incoming.headers.get("user-agent")).toBe(`codex_cli_rs/${CODEX_CLIENT_VERSION} (orca)`);
    expect(incoming.headers.get("openai-beta")).toBe("responses=experimental");
    expect(incoming.headers.get("x-api-key")).toBeNull();
    const body = await json(incoming);
    expect(body).toMatchObject({ model: "gpt-test", store: false, stream: true, instructions: "You are Codex, an AI coding agent.", include: ["reasoning.encrypted_content"] });
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body).not.toHaveProperty("messages");
  });

  test.each([
    "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna",
    "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "codex-auto-review",
  ])("%s sends image bytes to Codex with the selected model and settings", async model => {
    const data = png().toString("base64");
    let calls = 0;
    intercept(async req => {
      calls++;
      expect(req.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      const body = await json(req);
      expect(body.model).toBe(model);
      expect(body.reasoning).toEqual({ summary: "auto", effort: "high" });
      expect(body.service_tier).toBe("priority");
      expect(body.input).toEqual([{ role: "user", content: [
        { type: "input_text", text: "Inspect this screenshot" },
        { type: "input_image", image_url: `data:image/png;base64,${data}`, detail: "auto" },
      ] }]);
      return codexSSE([{ type: "response.completed", response: { status: "completed", output: [message] } }]);
    });
    const messages: MessageParam[] = [{ role: "user", content: [
      { type: "text", text: "Inspect this screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ] }];
    await openai(async () => fakeCodexTokens()).complete({ ...request(), model, messages, settings: { effort: "high", fast: true } });
    expect(calls).toBe(1);
  });

  test.each(["gpt-unknown", "gpt-6-astra-unverified", "gpt-6-astra-2099-01-01", "gpt-3.5-turbo"])(
    "%s attempts image input without changing models", async model => {
      let credentials = 0, calls = 0;
      intercept(async req => {
        calls++;
        const body = await json(req);
        expect(body.model).toBe(model);
        expect(body).toHaveProperty(["input", 0, "content", 0], { type: "input_image", image_url: `data:image/png;base64,${png().toString("base64")}`, detail: "auto" });
        return codexSSE([{ type: "response.completed", response: { status: "completed", output: [message] } }]);
      });
      const provider = openai(async () => { credentials++; return fakeCodexTokens(); });
      const messages: MessageParam[] = [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: png().toString("base64") } },
      ] }];
      await provider.complete({ ...request(), model, messages });
      expect(credentials).toBe(1);
      expect(calls).toBe(1);
    },
  );

  test("Codex retries an initial 401 once using refreshed subscription credentials", async () => {
    const tokens = fakeCodexTokens();
    const rotated = fakeCodexTokens("test-account", Date.now() + 3_600_000, "rotated");
    const credentialsCalls: boolean[] = [];
    const authorizations: (string | null)[] = [];
    intercept(async (req) => {
      authorizations.push(req.headers.get("authorization"));
      if (authorizations.length === 1) return Response.json({ error: { message: "expired" } }, { status: 401 });
      return codexSSE([{ type: "response.completed", response: { output: [message] } }]);
    });
    const result = await openai(async (opts) => {
      credentialsCalls.push(opts?.forceRefresh === true);
      return opts?.forceRefresh === true ? rotated : tokens;
    }).complete(request());
    expect(result.stop).toBe("end");
    expect(credentialsCalls).toEqual([false, true]);
    expect(authorizations).toEqual([`Bearer ${tokens.accessToken}`, `Bearer ${rotated.accessToken}`]);
  });

  test("a second 401 fails instead of falling back to API billing", async () => {
    let requests = 0;
    intercept(async (req) => {
      requests++;
      expect(req.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      return Response.json({ error: { message: "expired" } }, { status: 401 });
    });
    await expect(openai(async () => fakeCodexTokens()).complete(request())).rejects.toThrow();
    expect(requests).toBe(2);
  });

  test("model discovery uses the Codex catalog rather than the platform model API", async () => {
    intercept(async (req) => {
      const url = new URL(req.url);
      expect(url.origin + url.pathname).toBe("https://chatgpt.com/backend-api/codex/models");
      expect(url.searchParams.get("client_version")).toBeTruthy();
      return Response.json({ models: [{ slug: "later", priority: 2 }, { slug: "hidden", visibility: "hide" }, { slug: "first", priority: 1 }] });
    });
    expect(await openai(async () => fakeCodexTokens()).models()).toEqual(["first", "later"]);
  });

  test("model discovery reports a client new enough for models gated by minimal_client_version", async () => {
    const numbers = (version: string): number[] => version.split(".").map(Number);
    const reaches = (client: string, minimal: string): boolean => {
      const have = numbers(client), need = numbers(minimal);
      const at = need.findIndex((part, index) => (have[index] ?? 0) !== part);
      return at === -1 || (have[at] ?? 0) > (need[at] ?? 0);
    };
    const catalog = [{ slug: "gpt-5.6-luna", priority: 2, minimal_client_version: "0.98.0" }, { slug: "gpt-6-luna", priority: 1, minimal_client_version: "0.155.0" }];
    const versions: (string | null)[] = [];
    intercept(async (req) => {
      const client = new URL(req.url).searchParams.get("client_version");
      versions.push(client);
      return Response.json({ models: catalog.filter(model => client !== null && reaches(client, model.minimal_client_version)) });
    });
    expect(await openai(async () => fakeCodexTokens()).models()).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    expect(versions).toEqual([CODEX_CLIENT_VERSION]);
    expect(reaches("0.154.0", "0.155.0")).toBe(false);
  });

  test("codex catalog context_window fills gaps; absent, null and invalid values are ignored", async () => {
    intercept(async () => Response.json({ models: [{ slug: "gpt-a", context_window: 300000 }, { slug: "gpt-b" }, { slug: "gpt-c", context_window: null },
      { slug: "gpt-d", context_window: -1 }, { slug: "gpt-e", context_window: "1" }, { slug: "gpt-5.5", context_window: 1000000 }] }));
    await openai(async () => fakeCodexTokens()).models();
    expect(contextWindow({}, "gpt-a")).toEqual({ limit: 300000, estimated: false });
    for (const m of ["gpt-b", "gpt-c", "gpt-d", "gpt-e"]) expect(contextWindow({}, m)).toEqual({ limit: 128000, estimated: true });
    expect(contextWindow({}, "gpt-5.5").limit).toBe(272000);
  });

  test("codex catalog supported_reasoning_levels feed modelCapabilities; models without them keep the table", async () => {
    intercept(async () => Response.json({ models: [{ slug: "gpt-5.5", supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] }, { slug: "gpt-6-astra" }, { slug: "gpt-x", supported_reasoning_levels: "low" }] }));
    await openai(async () => fakeCodexTokens()).models();
    expect(modelCapabilities("gpt-5.5").effort).toEqual(["medium", "high"]);
    expect(modelCapabilities("gpt-6-astra").effort).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(modelCapabilities("gpt-x").effort).toEqual([]);
  });

  test("a function call is reported when its item is done and every earlier item is, before the response completes", async () => {
    const second: ResponseOutputItem = { ...call, id: "fc_2", call_id: "call_2", arguments: '{"command":"ls"}' };
    intercept(async () => codexSSE([
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.output_text.delta", delta: "a" },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.output_text.delta", delta: "b" },
      { type: "response.output_item.done", output_index: 2, item: second },
      { type: "response.output_text.delta", delta: "c" },
      { type: "response.completed", response: { status: "completed" } },
    ]));
    const log: string[] = [];
    await openai(async () => fakeCodexTokens()).complete({ ...request(text => { log.push(`text ${text}`); }), onToolUse: tool => { log.push(`tool ${tool.id} ${JSON.stringify(tool.input)}`); } });
    expect(log).toEqual(["text a", 'tool call_1 {"command":"pwd"}', "text b", 'tool call_2 {"command":"ls"}', "text c"]);
  });

  test("completed streams can reconstruct output from done items in wire order", async () => {
    intercept(async () => codexSSE([
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { status: "completed" } },
    ]));
    const result = await openai(async () => fakeCodexTokens()).complete(request());
    expect(result.content).toEqual(fromResponses([message, call]));
  });

  test("empty terminal output preserves streamed tool calls exactly once", async () => {
    intercept(async () => codexSSE([
      { type: "response.output_item.done", output_index: 0, item: call },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]));
    const result = await openai(async () => fakeCodexTokens()).complete(request());
    expect(result.stop).toBe("tool_use"); expect(result.content).toEqual(fromResponses([call]));
  });

  test("a gap in streamed output fails without returning executable calls", async () => {
    intercept(async () => codexSSE([
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]));
    await expect(openai(async () => fakeCodexTokens()).complete(request())).rejects.toThrow();
  });

  test("Codex response.done is accepted only with a successful completion status", async () => {
    intercept(async () => codexSSE([{ type: "response.done", response: { status: "completed", output: [message] } }]));
    expect((await openai(async () => fakeCodexTokens()).complete(request())).stop).toBe("end");
    mockFetch?.mockRestore();
    intercept(async () => codexSSE([{ type: "response.done", response: { status: "incomplete", output: [call] } }]));
    await expect(openai(async () => fakeCodexTokens()).complete(request())).rejects.toThrow("did not complete");
  });

  test("failed, incomplete and truncated streams never return executable tool calls", async () => {
    for (const terminal of ["response.failed", "response.incomplete", null]) {
      let attempts = 0;
      intercept(async () => {
        attempts++;
        return codexSSE([
          { type: "response.output_item.done", output_index: 0, item: call },
          ...(terminal !== null ? [{ type: terminal, response: { status: "failed" } }] : []),
        ]);
      });
      await expect(openai(async () => fakeCodexTokens()).complete(request())).rejects.toThrow();
      expect(attempts).toBe(1);
      mockFetch?.mockRestore();
    }
  });

  test("malformed tool arguments fail instead of being executed as an empty command", () => {
    const tool = (patch: Partial<ResponseFunctionToolCall>): ResponseFunctionToolCall => ({ type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: '{"command":"pwd"}', status: "completed", ...patch });
    expect(() => fromResponses([tool({ arguments: "not-json" })])).toThrow("invalid tool arguments");
    expect(() => fromResponses([tool({ arguments: "[]" })])).toThrow("invalid tool call");
    expect(() => fromResponses([tool({ status: "incomplete" })])).toThrow("unfinished");
  });

  test("Codex subscription wire payload sends selected effort/priority, omits them by default", async () => {
    const bodies: Record<string, unknown>[] = [];
    intercept(async (req) => {
      expect(req.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      bodies.push(await json(req));
      return codexSSE([{ type: "response.completed", response: { status: "completed", output: [message] } }]);
    });
    const provider = openai(async () => fakeCodexTokens());
    await provider.complete({ ...request(), model: "gpt-6-astra", settings: { effort: "max", fast: true } });
    await provider.complete({ ...request(), model: "gpt-6-astra" });
    expect(bodies[0]).toMatchObject({ reasoning: { summary: "auto", effort: "max" }, service_tier: "priority" });
    expect(bodies[1]).toMatchObject({ reasoning: { summary: "auto" } });
    expect(bodies[1]).not.toHaveProperty("service_tier");
    expect(bodies[1]?.reasoning).not.toHaveProperty("effort");
  });
  test("Codex terminal metadata distinguishes refusal and omitted nontext output for summary safety", async () => {
    const refusal: ResponseOutputItem = { type: "message", id: "refused", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "cannot comply" }] };
    let output: ResponseOutputItem[] = [message, refusal];
    intercept(async () => codexSSE([{ type: "response.completed", response: { status: "completed", output } }]));
    const p = openai(async () => fakeCodexTokens());
    expect(await p.complete(request())).toMatchObject({ completion: "refusal", stop: "refusal" });
    output = [message, { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Checking the directory." }] }];
    expect((await p.complete(request())).completion).toBe("completed");
    output = [reasoning, message]; expect((await p.complete(request())).completion).toBe("completed");
    output = [message, call]; expect((await p.complete(request())).completion).toBe("nontext");
    output = [message]; expect((await p.complete(request())).completion).toBe("completed");
  });

  test("Codex cancellation aborts the HTTP request and never retries it", async () => {
    const ready = Promise.withResolvers<void>();
    let requests = 0, aborted = false;
    intercept(async req => {
      requests++;
      ready.resolve();
      return new Promise((_resolve, reject) => {
        req.signal.addEventListener("abort", () => { aborted = true; reject(req.signal.reason); }, { once: true });
      });
    });
    const controller = new AbortController();
    const result = openai(async () => fakeCodexTokens()).complete({ ...request(), signal: controller.signal });
    await ready.promise;
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(aborted).toBe(true);
    expect(requests).toBe(1);
  });

  test("Codex cancellation aborts a partially consumed stream", async () => {
    let aborted = false;
    intercept(async req => new Response(new ReadableStream({ start(controller) {
      req.signal.addEventListener("abort", () => { aborted = true; controller.error(req.signal.reason); }, { once: true });
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'));
    } }), { headers: { "content-type": "text/event-stream" } }));
    const controller = new AbortController();
    const result = openai(async () => fakeCodexTokens()).complete({ ...request(() => controller.abort()), signal: controller.signal });
    await expect(result).rejects.toThrow();
    expect(aborted).toBe(true);
  });


  test("Codex terminal usage retains cached context and optional reasoning metrics", async () => {
    for (const terminal of ["response.completed", "response.done"]) {
      intercept(async () => codexSSE([{ type: terminal, response: { status: "completed", output: [message], usage: {
        input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 30 },
      } } }]));
      const result = await openai(async () => fakeCodexTokens()).complete(request());
      expect(result.usage).toEqual({ input: 1000, cachedInput: 800, output: 40, reasoning: 30 });
      expect(result.inputTokens).toBe(1000);
      mockFetch?.mockRestore(); mockFetch = undefined;
    }
    intercept(async () => codexSSE([{ type: "response.completed", response: { status: "completed", output: [message] } }]));
    const missing = await openai(async () => fakeCodexTokens()).complete(request());
    expect(missing.usage).toBeUndefined(); expect(missing.inputTokens).toBeUndefined();
  });

  test("cache grouping follows the stable prefix, not changing messages or local trace IDs", async () => {
    const tokens=fakeCodexTokens(),sent:Record<string,unknown>[]=[];
    intercept(async req=>{sent.push(await json(req));return codexSSE([{type:'response.completed',response:{status:'completed',output:[message]}}]);});
    const p=openai(async()=>tokens),base={...request(),system:'stable role'};
    await p.complete({...base,trace:{purpose:'one',spanId:'first'}});
    await p.complete({...base,messages:[{role:'user',content:'new assignment'}],trace:{purpose:'two',spanId:'second'}});
    await p.complete({...base,system:'changed role'});
    expect(sent[0]?.prompt_cache_key).toBe(sent[1]?.prompt_cache_key);
    expect(sent[2]?.prompt_cache_key).not.toBe(sent[0]?.prompt_cache_key);
    expect(sent[0]).not.toHaveProperty('prompt_cache_options');
    expect(JSON.stringify(sent[0]?.input)).not.toContain('prompt_cache_breakpoint');
  });

  test("Codex cache-write usage is recorded when present and never subtracted from occupied input", async () => {
    intercept(async()=>codexSSE([{type:'response.completed',response:{status:'completed',output:[message],usage:{input_tokens:1000,
      input_tokens_details:{cached_tokens:800,cache_write_tokens:150},output_tokens:40,output_tokens_details:{reasoning_tokens:30}}}}]));
    const turn=await openai(async()=>fakeCodexTokens()).complete(request());
    expect(turn.inputTokens).toBe(1000);
    expect(turn.usage).toEqual({input:1000,cachedInput:800,cacheWriteInput:150,output:40,reasoning:30});
  });

  test("Codex cache affinity uses an opaque session header stable across provider reloads and distinct per transcript", async () => {
    const tokens=fakeCodexTokens(),sent:{body:Record<string,unknown>;session:string|null;thread:string|null}[]=[];
    intercept(async req=>{sent.push({body:await json(req),session:req.headers.get('session-id'),thread:req.headers.get('thread-id')});
      return codexSSE([{type:'response.completed',response:{status:'completed',output:[message]}}]);});
    const base={...request(),system:'stable',cacheScope:'/private/local/transcript-one.jsonl'};
    await openai(async()=>tokens).complete(base);
    await openai(async()=>tokens).complete({...base,messages:[{role:'user',content:'next task'}],trace:{purpose:'agent',spanId:'new-run'}});
    await openai(async()=>tokens).complete({...base,cacheScope:'/private/local/transcript-two.jsonl'});
    expect(sent[0]?.session).toMatch(/^[a-f0-9]{64}$/);
    expect(sent[0]?.body).toHaveProperty("prompt_cache_key", sent[0]?.session);
    expect(sent[0]?.thread).toBe(sent[0]?.session);
    expect(sent[1]?.session).toBe(sent[0]?.session);
    expect(sent[2]?.session).not.toBe(sent[0]?.session);
    expect(JSON.stringify(sent)).not.toContain('/private/local');expect(JSON.stringify(sent)).not.toContain('new-run');
  });
});

describe("effort and fast mode in the payload", () => {
  test("Codex explicit effort and Fast map independently to reasoning.effort and service_tier priority", () => {
    expect(codexRequestSettings("gpt-6-astra")).toEqual({ reasoning: { summary: "auto" } });
    expect(codexRequestSettings("gpt-6-astra", { effort: "max", fast: true })).toEqual({ reasoning: { summary: "auto", effort: "max" }, service_tier: "priority" });
    expect(codexRequestSettings("gpt-6-astra", { fast: true })).toEqual({ reasoning: { summary: "auto" }, service_tier: "priority" });
    expect(codexRequestSettings("gpt-6-astra", { effort: "low", fast: false })).toEqual({ reasoning: { summary: "auto", effort: "low" } });
    expect(() => codexRequestSettings("unknown", { fast: true })).toThrow("unsupported");
  });

  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

  test("Claude payload uses output_config.effort and speed, adds beta only to preview fast models", async () => {
    const requests: { body: unknown; headers: Headers }[] = [];
    const client = new Anthropic({ apiKey: "test-only", baseURL: "https://api.anthropic.test", fetch: async (input, init) => {
      const request = (input instanceof Request ? new Request(input, init) : new Request(String(input), init));
      const body: unknown = await request.json();
      requests.push({ body, headers: request.headers });
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    } });
    for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]) {
      await anthropic(client).complete({ model, messages: [{ role: "user", content: "task" }], tools: [], maxTokens: 100, onText() {}, settings: { effort: "high", fast: true } });
    }
    const [first, second, third] = requests;
    expect(first?.body).toHaveProperty("output_config", { effort: "high" });
    expect(first?.body).toHaveProperty("speed", "fast");
    expect(first?.body).not.toHaveProperty("service_tier");
    expect(first?.headers.get("anthropic-beta")).toBeNull();
    expect(second?.headers.get("anthropic-beta")).toContain("fast-mode-2026-02-01");
    expect(third?.headers.get("anthropic-beta")).toContain("oauth");
    expect(claudeRequestSettings("claude-opus-5-5")).toEqual({});
    expect(claudeRequestSettings("claude-opus-5-5", { fast: false })).toEqual({});
    expect(() => claudeRequestSettings("claude-sonnet-4-6", { effort: "xhigh" })).toThrow("unsupported");
  });
});

describe("streamed Claude tool calls", () => {
  test("a tool_use block is reported when it stops, with its parsed input, before the message ends", async () => {
    const events = [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.ts"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "after" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const sdk = new Anthropic({ apiKey: "test-only", baseURL: "https://api.anthropic.test", fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }) });
    const log: string[] = [];
    const turn = await anthropic(sdk).complete({ model: "claude-opus-5-5", messages: [{ role: "user", content: "go" }], tools: [], maxTokens: 100,
      onText: text => { log.push(`text ${text}`); }, onToolUse: tool => { log.push(`tool ${tool.id} ${JSON.stringify(tool.input)}`); } });
    expect(log).toEqual(['tool toolu_1 {"path":"a.ts"}', "text after"]);
    expect(turn.stop).toBe("tool_use");
  });
});

describe("prompt caching", () => {
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const sentBody = z.object({ system: z.array(z.record(z.string(), z.unknown())), messages: z.unknown(), cache_control: z.unknown().optional() }).loose();

  function client() {
    const sent: unknown[] = [];
    const sdk = new Anthropic({ apiKey: "test-only", baseURL: "https://api.anthropic.test", fetch: async (input, init) => {
      const body: unknown = await (input instanceof Request ? new Request(input, init) : new Request(String(input), init)).json();
      sent.push(body);
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    } });
    return { sent, sdk };
  }
  const body = (sent: unknown[], index: number) => sentBody.parse(sent[index]);
  const request: CompleteRequest = { model: "claude-opus-5-5", system: "Stable instructions", maxTokens: 100,
    settings: { effort: "medium", fast: false }, tools: [], onText() {},
    messages: [{ role: "user", content: "Original task" }, { role: "assistant", content: [{ type: "tool_use", id: "call", name: "bash", input: { command: "pwd" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "workspace" }] }],
  };
  test("opt-in caching adds stable-prefix and moving history boundaries without changing history or generation settings", async () => {
    const normal = client(), cached = client();
    const original = structuredClone(request.messages);
    await anthropic(normal.sdk).complete(request);
    await anthropic(cached.sdk, { promptCache: true }).complete(request);
    const plain = body(normal.sent, 0);
    expect(plain.cache_control).toBeUndefined();
    expect(body(cached.sent, 0)).toEqual({ ...plain, cache_control: { type: "ephemeral" },
      system: plain.system.map((block, i) => i === 1 ? { ...block, cache_control: { type: "ephemeral" } } : block) });
    expect(request.messages).toEqual(original);
  });
  test("cache reads and writes still count in input context, with writes tracked separately", async () => {
    const { sdk } = client();
    const turn = await anthropic(sdk, { promptCache: true }).complete(request);
    expect(turn.inputTokens).toBe(1103);
    expect(turn.usage).toEqual({ input: 1103, cachedInput: 1000, cacheWriteInput: 100, output: 5 });
  });
  test("a replaced compacted history is sent as-is, without retaining a stale manual cache breakpoint", async () => {
    const { sdk, sent } = client(); const p = anthropic(sdk, { promptCache: true });
    await p.complete(request);
    const messages: CompleteRequest["messages"] = [{ role: "user", content: "Summary of prior work" }, { role: "user", content: "Continue the remaining work" }];
    await p.complete({ ...request, messages });
    expect(body(sent, 1).messages).toEqual(messages);
    expect(body(sent, 1).system).toEqual(body(sent, 0).system);
    expect(body(sent, 1).cache_control).toEqual({ type: "ephemeral" });
  });

  test("local cache-routing scope and trace never enter Anthropic model payloads", async () => {
    const { sdk, sent } = client(), p = anthropic(sdk, { promptCache: true });
    await p.complete({ ...request, cacheScope: "/local/one", trace: { purpose: "agent", spanId: "one" } });
    await p.complete({ ...request, cacheScope: "/local/two", trace: { purpose: "agent", spanId: "two" } });
    expect(sent[1]).toEqual(sent[0]); expect(JSON.stringify(sent)).not.toContain("/local/");
  });
});

describe("switching model mid-conversation", () => {
  const sse = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const sentRequest = z.object({ model: z.string(), messages: z.array(z.unknown()) });
  type SentRequest = z.infer<typeof sentRequest>;

  function recordingClient(requests: SentRequest[]): Anthropic {
    return new Anthropic({ apiKey: "test-only", baseURL: "https://api.anthropic.test", fetch: async (input, init) => {
      const body: unknown = await (input instanceof Request ? new Request(input, init) : new Request(String(input), init)).json();
      requests.push(sentRequest.parse(body));
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    } });
  }

  test("cross-provider history preserves text and paired tool IDs but not foreign reasoning", async () => {
    const messages: MessageParam[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: [
        { type: "thinking", thinking: "private", signature: JSON.stringify({ provider: "codex", id: "rs_1", encrypted_content: "encrypted" }) },
        { type: "text", text: "context" },
        { type: "tool_use", id: "call_123", name: "echo", input: { text: "hello" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_123", content: "result" }] },
    ];
    const requests: SentRequest[] = [];
    await anthropic(recordingClient(requests)).complete({ model: "claude-test", messages, tools: [], maxTokens: 100, onText() {} });
    const sent = requests[0]?.messages;
    expect(JSON.stringify(sent)).not.toContain("encrypted");
    expect(JSON.stringify(sent)).toContain("context");
    expect(JSON.stringify(sent)).toContain("call_123");
    expect(JSON.stringify(sent)).toContain("result");
    expect(JSON.stringify(messages)).toContain("encrypted");
    const claude: MessageParam[] = [{ role: "assistant", content: [
      { type: "thinking", thinking: "private", signature: "claude-signature" },
      { type: "text", text: "context" },
      { type: "tool_use", id: "toolu_123", name: "echo", input: {} },
    ] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_123", content: "result" }] }];
    const converted = toResponses(claude);
    expect(JSON.stringify(converted)).not.toContain("claude-signature");
    expect(converted).toContainEqual({ type: "function_call", call_id: "toolu_123", name: "echo", arguments: "{}" });
    expect(converted).toContainEqual({ type: "function_call_output", call_id: "toolu_123", output: "result" });
  });

  test("actual Codex adapter output roundtrips mixed text/caller/multiple error tool pairs", () => {
    const content = fromResponses([
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "secret" },
      { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "working", annotations: [], logprobs: [] }] },
      { type: "function_call", call_id: "call_a", name: "echo", arguments: '{"text":"a"}', status: "completed" },
      { type: "function_call", call_id: "call_b", name: "echo", arguments: '{"text":"b"}', status: "completed" },
    ]);
    const history: MessageParam[] = [{ role: "assistant", content }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "call_a", content: "success" },
      { type: "tool_result", tool_use_id: "call_b", content: "failure", is_error: true },
    ] }];
    const claude = claudeMessages(history);
    expect(claude[0]?.content).toContainEqual({ type: "tool_use", id: "call_a", name: "echo", input: { text: "a" }, caller: { type: "direct" } });
    expect(JSON.stringify(claude)).not.toContain("secret");
    const roundtrip = toResponses(claude);
    expect(roundtrip).toContainEqual({ type: "function_call_output", call_id: "call_a", output: "success" });
    expect(roundtrip).toContainEqual({ type: "function_call_output", call_id: "call_b", output: "Error: failure" });
    expect(roundtrip).toContainEqual({ type: "function_call", call_id: "call_b", name: "echo", arguments: '{"text":"b"}' });
    expect(JSON.stringify(roundtrip)).toContain("working");
    expect(JSON.stringify(history)).toContain("secret");
  });

  test("reasoning-only foreign messages dropped; Claude signed/redacted reasoning preserved across Claude models", async () => {
    const reasoning = fromResponses([{ type: "reasoning", id: "rs_only", summary: [], encrypted_content: "secret" }]);
    const history: MessageParam[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: reasoning },
      { role: "assistant", content: [
        { type: "thinking", thinking: "Claude plan", signature: "claude-signed" },
        { type: "redacted_thinking", data: "opaque-claude-data" },
        { type: "text", text: "response" },
      ] },
    ];
    const sanitized = claudeMessages(history);
    expect(sanitized).toHaveLength(2);
    expect(sanitized[1]).toEqual(history[2]);
    const codex = toResponses(history);
    expect(JSON.stringify(codex)).not.toContain("claude-signed");
    expect(JSON.stringify(codex)).not.toContain("opaque-claude-data");
    expect(codex).toContainEqual({ type: "reasoning", id: "rs_only", summary: [], encrypted_content: "secret" });
    const requests: SentRequest[] = [];
    const client = recordingClient(requests);
    for (const model of ["claude-sonnet-4-6", "claude-opus-5-5"]) {
      await anthropic(client).complete({ model, messages: history, tools: [], maxTokens: 100, onText() {} });
    }
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages).toEqual(requests[1]?.messages);
  });

  test("an empty Codex reply reaches Claude as nothing: blank text is never recorded or sent (the Messages API refuses it)", async () => {
    const reply = fromResponses([{ type: "reasoning", id: "rs_e", summary: [], encrypted_content: "secret" },
      { type: "message", id: "msg_e", role: "assistant", status: "completed", content: [{ type: "output_text", text: "", annotations: [] }] }]);
    expect(reply.map(b => b.type)).toEqual(["thinking"]);
    const history: MessageParam[] = [{ role: "user", content: "task" }, { role: "assistant", content: [...reply, { type: "text", text: "" }] },
      { role: "user", content: "again" }, { role: "assistant", content: [{ type: "text", text: " \n" }, { type: "text", text: "kept" }] }];
    expect(claudeMessages(history)).toEqual([{ role: "user", content: "task" }, { role: "user", content: "again" }, { role: "assistant", content: [{ type: "text", text: "kept" }] }]);
  });

  test("a history ending in a reply that never came (reasoning only) is not sent as a prefill; blank Claude text never reaches Codex", async () => {
    const history: MessageParam[] = [{ role: "user", content: "task" }, { role: "assistant", content: [{ type: "text", text: "on it" }] },
      { role: "user", content: [] }, { role: "assistant", content: [{ type: "thinking", thinking: "plan", signature: "claude-signed" }] }];
    expect(claudeMessages(history)).toEqual(history.slice(0, 2));
    const codex = toResponses([{ role: "user", content: "task" }, { role: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "kept" }] }]);
    expect(codex.filter(item => "role" in item && item.role === "assistant")).toHaveLength(1);
  });
});

describe("usage accounting", () => {
  const logLine = z.object({ kind: z.string() });
  const parseLine = (line: string): unknown => JSON.parse(line);
  let home = "", prior: string | undefined;
  afterEach(async () => { if (prior === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = prior; if (home !== "") await rm(home, { recursive: true, force: true }); });
  test("accounting includes foreground, summaries, search and retries with their trace ids, without recording payloads", async () => {
    prior = process.env.ORCA_HOME; home = await mkdtemp(join(tmpdir(), "orca-usage-")); process.env.ORCA_HOME = home;
    const fake = fakeProvider([[text("private response")]]), original = fake.complete;
    fake.complete = async request => {
      recordRetry("anthropic", { attempt: 1, reason: "timeout" });
      callTrace().firstToken();
      return { ...await original(request), inputTokens: 100, usage: { input: 100, cachedInput: 40, output: 10 } };
    };
    const provider = metered({ ...fake, search: async () => ({ sources: [] }) });
    const context = { conversation: "p", agent: "orchestrator", bubble: "b", traceId: "trace-1", parentSpanId: "agent-1" };
    await traceScope(context, () => provider.complete({ trace: { purpose: "rolling-summary", spanId: "model-1" }, model: "test", settings: { effort: "low", fast: false },
      messages: [{ role: "user", content: "private prompt" }], tools: [], maxTokens: 10, onText() {} }));
    const search = provider.search;
    if (search === undefined) throw new Error("metered provider lost search");
    await traceScope({ ...context, agent: "worker-x", parentSpanId: "tool-1" }, () => search({ model: "test", query: "private query", maxResults: 1, signal: new AbortController().signal }));
    const log = await readFile(join(home, "traces.jsonl"), "utf8");
    const lines = log.trim().split("\n").map(parseLine);
    expect(lines.map(line => logLine.parse(line).kind)).toEqual(["retry", "model", "model"]);
    expect(lines[0]).toMatchObject({ v: 2, traceId: "trace-1", parentSpanId: "model-1", spanId: null, provider: "anthropic" });
    expect(lines[1]).toMatchObject({ v: 2, traceId: "trace-1", spanId: "model-1", parentSpanId: "agent-1", conversation: "p", agent: "orchestrator", bubble: "b",
      purpose: "rolling-summary", effort: "low", fast: false, retries: 1, toolCalls: 0, toolNames: [], contextTokens: 100,
      usage: { input: 100, cachedInput: 40, cacheWriteInput: null, output: 10, reasoning: null }, ok: true });
    expect(z.object({ ttftMs: z.number(), durationMs: z.number(), build: z.string() }).safeParse(lines[1]).success).toBe(true);
    expect(lines[2]).toMatchObject({ purpose: "web-search", agent: "worker-x", parentSpanId: "tool-1", traceId: "trace-1", ttftMs: null });
    expect(log).not.toContain("private");
  });

  test("failure diagnostics identify the selected account and HTTP status without exposing payloads", async () => {
    prior = process.env.ORCA_HOME; home = await mkdtemp(join(tmpdir(), "orca-usage-error-")); process.env.ORCA_HOME = home;
    const provider = metered({ ...fakeProvider([]), account: "anthropic:personal", complete: async () => { throw new ModelRequestError("exhausted", 429); } });
    await expect(provider.complete({ model: "test", messages: [], tools: [], maxTokens: 10, onText() {} })).rejects.toThrow("anthropic:personal: Provider rate limit");
    const events = (await readFile(join(home, "traces.jsonl"), "utf8")).trim().split("\n").map(parseLine);
    expect(events[0]).toMatchObject({ account: "anthropic:personal", errorKind: "exhausted", errorReason: "rate-limit", httpStatus: 429, ok: false });
  });

  test("a rejected API-key account is told to log in again with --key", async () => {
    prior = process.env.ORCA_HOME; home = await mkdtemp(join(tmpdir(), "orca-usage-key-")); process.env.ORCA_HOME = home;
    await mkdir(join(home, ".runtime", "auth", "api-keys", "openai"), { recursive: true });
    await writeFile(join(home, ".runtime", "auth", "api-keys", "openai", "work.json"), JSON.stringify({ apiKey: "sk-test" }));
    const provider = metered({ ...fakeProvider([]), account: "openai:work", complete: async () => { throw new ModelRequestError("permanent", 401, "authentication"); } });
    await expect(provider.complete({ model: "test", messages: [], tools: [], maxTokens: 10, onText() {} })).rejects.toThrow("Sign in again with: orca login openai work --key");
  });

  test("account-specific authentication guidance survives metering", async () => {
    prior = process.env.ORCA_HOME; home = await mkdtemp(join(tmpdir(), "orca-usage-auth-")); process.env.ORCA_HOME = home;
    const provider = metered({ ...fakeProvider([]), account: "openai:work", complete: async () => { throw new ModelRequestError("permanent", 401, "authentication"); } });
    await expect(provider.complete({ model: "test", messages: [], tools: [], maxTokens: 10, onText() {} })).rejects.toThrow("Sign in again with: orca login openai work");
  });
});

describe("Gemini models through agy", () => {
  const refusal = (result: Result<unknown>): string => result.ok ? "" : result.error;
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "orca-agy-models-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  const fake = async (body: string) => writeFile(join(dir, "agy"), "#!/bin/sh\n" + body, { mode: 0o700 });

  test("loads Google's model IDs and display labels in account order without interactive input", async () => {
    await fake(`[ "$#" = 1 ] && [ "$1" = models ] || exit 2
if read -r reply; then exit 3; fi
echo 'Fetching available models...'
printf 'future-gemini-high\\tGemini (High)\\r\\nother-model\\tAnother Model\\nfuture-gemini-high\\tGemini (High)\\n'`);
    expect(await antigravityModels(null, dir)).toEqual({ ok: true, data: [
      { id: "future-gemini-high", label: "Gemini (High)" }, { id: "other-model", label: "Another Model" },
    ] });
  });

  test("an unavailable, failed, empty or unreadable catalog returns an actionable error", async () => {
    expect(refusal(await antigravityModels(null, dir))).toContain("on PATH");
    await fake("echo private-diagnostic >&2; exit 3");
    expect(refusal(await antigravityModels(null, dir))).toContain("agy models");
    await fake("echo 'Fetching available models...'");
    expect(refusal(await antigravityModels(null, dir))).toContain("no models");
    await fake("printf 'valid\\tInjected\\033[2Jlabel\\n'");
    expect(refusal(await antigravityModels(null, dir))).toContain("unreadable");
  });

  test("model discovery can be cancelled and bounds command output", async () => {
    await fake("exec /bin/sleep 60");
    expect(refusal(await antigravityModels(AbortSignal.abort(), dir))).toContain("cancelled");
    expect(refusal(await antigravityModels(AbortSignal.timeout(50), dir))).toContain("cancelled");
    await fake("exec /usr/bin/yes model");
    expect(refusal(await antigravityModels(null, dir))).toContain("output limit");
  });
});

describe("Gemini turns through agy", () => {
  let dir: string;
  let deltas: string[];
  const id = "055a398f-db14-4c5f-abbb-1bf03f8120a7";
  beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), "orca-agy-turn-"))); deltas = []; });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  function turn() {
    return { prompt: '/a "quoted" prompt\n--continue', cwd: dir, model: "gemini-fixture", conversationId: null, signal: new AbortController().signal, onText: (delta: string) => { deltas.push(delta); } };
  }

  function fake(body: string) {
    return writeFile(join(dir, "agy"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }

  function response(text: string, status = "SUCCESS") {
    return JSON.stringify({ event: "result", result: { conversation_id: id, status, response: text } });
  }

  function step(type: string, delta: string) {
    return JSON.stringify({ event: "step_update", step_update: { step_type: type, text_delta: delta } });
  }

  async function emit(events: string[], code = 0) {
    await Bun.write(join(dir, "events"), events.join("\n"));
    await fake(`pwd > working-dir
printf '%s\\n' "$@" > args
cat > input
echo provider-secret >&2
cat events
exit ${code}`);
  }

  async function failureMessage(error: string, response = "", status = "ERROR") {
    const result = { conversation_id: "", status, response, error };
    await emit([JSON.stringify({ event: "result", result })], 1);
    const reply = await runAntigravityTurn(turn(), dir);
    if (reply.ok) throw new Error("expected a failed turn");
    expect(deltas).toEqual([]);
    return reply.error;
  }

  test("a Google verification challenge is distinct from a rejected login and an unavailable model", async () => {
    const verification = await failureMessage("Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.");
    expect(verification).toMatch(/verif/i);
    expect(verification).toContain("/gemini");
    expect(verification).not.toContain("/login gemini <name>");
    const auth = await failureMessage("UNAUTHENTICATED: Invalid authentication credentials.");
    expect(auth).toContain("/login gemini <name>");
    const model = await failureMessage("invalid model selection: private-model-name\nAvailable models: private-model-list");
    expect(model).toContain("/model");
    expect(model).not.toContain("private-model");
  });

  test("failure messages omit private provider data and never diagnose verification from the response", async () => {
    const url = "https://example.invalid/verify?ticket=private-ticket";
    const diagnostic = "Unexpected upstream error: private-error-text " + url;
    const generic = await failureMessage(diagnostic);
    const response = "Verify your account to continue. " + turn().prompt;
    expect(await failureMessage(diagnostic, response)).toBe(generic);
    for (const text of [generic, await failureMessage(diagnostic, response, "private-status")]) {
      expect(text).not.toContain("private-");
      expect(text).not.toContain("https:");
      expect(text).not.toContain(turn().prompt);
    }
    expect(await failureMessage("Verify your account to continue. " + url)).not.toContain("private-ticket");
  });

  test("streams only assistant text and resumes by exact conversation and model with a single stdin message", async () => {
    const args = turn();
    await emit([JSON.stringify({ event: "init", conversation_id: id }), step("tool", "tool secret"),
      step("agent_response", "a"), step("agent_response", "β"), response("aβcd")]);
    const result = await runAntigravityTurn({ ...args, conversationId: id }, dir);
    expect(result).toEqual({ ok: true, data: { conversationId: id, text: "aβcd" } });
    expect(deltas).toEqual(["a", "β", "cd"]);
    expect(await Bun.file(join(dir, "working-dir")).text()).toBe(dir + "\n");
    expect(await Bun.file(join(dir, "input")).text()).toBe(JSON.stringify({ event: "user", message: { content: args.prompt } }) + "\n");
    expect((await Bun.file(join(dir, "args")).text()).trim().split("\n")).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", "gemini-fixture", "--conversation", id,
    ]);
  });

  test("a fresh turn uses the native default and delivers the final answer when there are no deltas", async () => {
    await emit([response("answer")]);
    expect(await runAntigravityTurn({ ...turn(), model: null }, dir)).toEqual({ ok: true, data: { conversationId: id, text: "answer" } });
    expect(deltas).toEqual(["answer"]);
    const args = await Bun.file(join(dir, "args")).text();
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--continue");
    expect(args).not.toContain("--conversation");
  });

  test("requires a successful matching receipt and exit, without exposing private diagnostics", async () => {
    const cases: [string, number][] = [
      [response("provider-secret", "WAITING"), 0], [response("provider-secret", "ERROR"), 1],
      [response("provider-secret"), 2], [response(""), 0], [response("  "), 0], ["{}", 0], ["provider-secret", 0], ["", 0],
      [response("provider-secret") + "\n" + response("duplicate"), 0],
    ];
    for (const [output, code] of cases) {
      await emit([output], code);
      const r = await runAntigravityTurn(turn(), dir);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toContain("provider-secret");
      expect(deltas).toEqual([]);
    }
    await emit([response("wrong conversation")]);
    expect((await runAntigravityTurn({ ...turn(), conversationId: "other" }, dir)).ok).toBe(false);
  });

  test("cancels a stalled process and rejects already cancelled turns", async () => {
    await fake(`cat >/dev/null
echo '${step("agent_response", "started")}'
sleep 60`);
    const controller = new AbortController();
    const input = { ...turn(), signal: controller.signal, onText: () => { controller.abort(); } };
    for (let i = 0; i < 2; i++) {
      expect(await runAntigravityTurn(input, dir)).toEqual({ ok: false, error: "Gemini turn was cancelled." });
    }
  });

  test("caps output even when it contains no runnable event", async () => {
    await fake("cat >/dev/null; head -c 18000000 /dev/zero");
    const result = await runAntigravityTurn(turn(), dir);
    expect(result.ok ? null : result.error).toContain("maximum output");
  });

  test("does not wait indefinitely for a process after the final response or a closed output stream", async () => {
    const work = [response("answer"), ""].map(async (output, index) => {
      const nested = await mkdtemp(join(dir, `cli-${String(index)}-`));
      await writeFile(join(nested, "agy"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${output}'\nexec 1>&-\nsleep 60\n`, { mode: 0o700 });
      const result = await runAntigravityTurn(turn(), nested);
      return result.ok ? null : result.error;
    });
    const failure = "Google’s CLI finished its output but did not exit.";
    expect(await Promise.all(work)).toEqual([failure, failure]);
  }, 8000);

  test("rejects a different conversation before its text reaches the chat", async () => {
    await emit([JSON.stringify({ event: "init", conversation_id: "wrong" }), step("agent_response", "from a different conversation"), response("secret")]);
    expect((await runAntigravityTurn({ ...turn(), conversationId: id }, dir)).ok).toBe(false);
    expect(deltas).toEqual([]);
  });
});

describe("guarded Gemini ACP turns", () => {
  let dir: string;
  let geminiDir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orca-gemini-acp-")));
    geminiDir = join(dir, "profile");
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function fixture(body: string) {
    await writeFile(join(dir, "agy"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (JSON.stringify(args) !== JSON.stringify(["acp", "--gemini-dir", import.meta.dir + "/profile", "--agent", "orca", "--stdio"])) process.exit(11);
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = (sessionUpdate, text, sessionId = "native-id") => send({method:"session/update",params:{sessionId,update:{sessionUpdate,content:{type:"text",text}}}});
for await (const line of console) {
  const r = JSON.parse(line);
  if (r.method === "initialize") {
    if (Object.keys(r.params.clientCapabilities).length !== 0 || r.params.protocolVersion !== 1) process.exit(12);
    send({id:r.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
  } else if (r.method === "session/new" || r.method === "session/load") {
    if (r.params.cwd !== process.cwd() || JSON.stringify(r.params.mcpServers) !== "[]") process.exit(13);
    if (r.method === "session/load") {
      if (r.params.sessionId !== "native-id") process.exit(14);
      update("agent_message_chunk","prior answer");
      send({id:r.id,result:{}});
    } else send({id:r.id,result:{sessionId:"native-id"}});
  } else if (r.method === "session/set_config_option") {
    if (r.params.configId !== "model" || r.params.value !== "test-model" || r.params.sessionId !== "native-id") process.exit(15);
    send({id:r.id,result:{configOptions:[]}});
  } else {
    ${body}
  }
}`, { mode: 0o700 });
  }

  const run = (sessionId: string | null, text: string[], signal: AbortSignal = AbortSignal.timeout(3000)) => runAntigravityAcp({
    cwd: dir, prompt: "hello", model: "test-model", conversationId: sessionId, signal, onText: delta => text.push(delta),
  }, dir, { geminiDir, agentName: "orca", toolNames: ["bash"] });

  test("streams live answer chunks in a new or resumed session and denies native permission requests", async () => {
    await fixture(`
      if (r.method === "session/prompt") {
        if (r.params.sessionId !== "native-id" || r.params.prompt[0].text !== "hello" || r.params.prompt[0].type !== "text") process.exit(16);
        globalThis.promptId = r.id;
        update("agent_thought_chunk", "private");
        send({method:"session/request_permission",id:"native-permission",params:{sessionId:"native-id",options:[{kind:"allow_once",optionId:"approve"}]}});
      } else if (r.id === "native-permission" && r.result?.outcome?.outcome === "cancelled") {
        send({method:"fs/write_text_file",id:"native-edit",params:{sessionId:"native-id",path:"app.ts",content:"unapproved"}});
      } else if (r.id === "native-edit" && r.error?.code === -32601) {
        update("agent_message_chunk","hello");
        update("agent_message_chunk"," there");
        send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      } else process.exit(17);`);
    for (const id of [null, "native-id"]) {
      const chunks: string[] = [];
      expect(await run(id, chunks)).toEqual({ ok: true, data: { conversationId: "native-id", text: "hello there" } });
      expect(chunks).toEqual(["hello", " there"]);
    }
  });

  test("rejects cross-session output before emitting it", async () => {
    await fixture('update("agent_message_chunk","unrelated","different-session");');
    const chunks: string[] = [];
    expect((await run(null, chunks)).ok).toBe(false);
    expect(chunks).toEqual([]);
  });

  test("approves only the exact outstanding Orca tool once within this prompt", async () => {
    await fixture(`
      const call = {toolCallId:"bash-id",name:"mcp_orca_bash",kind:"other",args:{command:"printf ok"}};
      const options = [{kind:"allow_always",optionId:"forever"},{kind:"allow_once",optionId:"once"}];
      const notice = (tool,extra={}) => send({method:"session/update",params:{sessionId:"native-id",update:{sessionUpdate:"tool_call",...tool,...extra}}});
      const ask = (id,tool,sessionId="native-id") => send({method:"session/request_permission",id,params:{sessionId,toolCall:tool,options}});
      if (r.method === "session/prompt") {
        globalThis.promptId = r.id;
        notice({...call,toolCallId:"native-id",name:"run_command",title:"Run mcp_orca_bash"});
        ask("native",{...call,toolCallId:"native-id",name:"run_command",title:"Run mcp_orca_bash"});
      } else if (r.id === "native" && r.result.outcome.outcome === "cancelled") {
        notice(call);
        ask("cross",call,"wrong-session");
      } else if (r.id === "cross" && r.result.outcome.outcome === "cancelled") {
        ask("changed",{...call,args:{command:"something else"}});
      } else if (r.id === "changed" && r.result.outcome.outcome === "cancelled") {
        notice({...call,toolCallId:"second"});
        ask("valid",{...call,toolCallId:"second"});
      } else if (r.id === "valid" && r.result.outcome.optionId === "once") {
        ask("again",{...call,toolCallId:"second"});
      } else if (r.id === "again" && r.result.outcome.outcome === "cancelled") {
        update("agent_message_chunk","verified");send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      } else process.exit(20);`);
    expect((await run(null, [])).ok).toBe(true);
  });

  test("recognizes the native executor startup warning even across chunks", async () => {
    await fixture(`
      update("agent_message_chunk","⚠ failed to construct ");
      update("agent_message_chunk",'executor: failed to resolve components: unknown component: tool "call_mcp_tool" not found in registry');
      send({id:r.id,result:{stopReason:"end_turn"}});`);
    const chunks: string[] = [];
    const result = await run(null, chunks);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("could not start");
    expect(chunks).toEqual([]);
  });

  test("explains a denied native tool when Gemini ends with no text", async () => {
    await fixture(`
      if (r.method === "session/prompt") {
        globalThis.promptId = r.id;
        send({method:"session/request_permission",id:"native",params:{sessionId:"native-id",toolCall:{kind:"read",name:"read_file",toolCallId:"file"},options:[{kind:"allow_once",optionId:"allow"}]}});
      } else if (r.id === "native" && r.result.outcome.outcome === "cancelled")
        send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      else process.exit(17);`);
    expect(await run(null, [])).toEqual({ ok: false, error: "Gemini requested a tool call Orca could not approve. Retry using Orca’s tools." });
  });

  test("aborting a stalled process releases the turn", async () => {
    await fixture('if (r.method === "session/prompt") await Bun.sleep(100000);');
    expect(await run(null, [], AbortSignal.timeout(250))).toEqual({ ok: false, error: "Gemini turn was cancelled." });
  });
});

describe("OpenRouter chat completions", () => {
  let mockFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
  afterEach(() => { mockFetch?.mockRestore(); mockFetch = undefined; clearCatalogLimits(); });
  function intercept(handler: (request: Request) => Promise<Response>) {
    mockFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => handler(input instanceof Request ? new Request(input, init) : new Request(String(input), init)),
      { preconnect: fetch.preconnect },
    ));
  }
  const sse = (chunks: unknown[]): Response => new Response([...chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`), ": OPENROUTER PROCESSING\n\n", "data: [DONE]\n\n"].join(""), { headers: { "content-type": "text/event-stream" } });
  async function* stream(chunks: unknown[]): AsyncIterable<unknown> { for (const chunk of chunks) { await Promise.resolve(); yield chunk; } }
  const delta = (value: object, finish: string | null = null) => ({ choices: [{ delta: value, finish_reason: finish }] });
  const call = (index: number, id: string | null, name: string | null, args: string) => delta({ tool_calls: [{ index, ...(id === null ? {} : { id }), function: { ...(name === null ? {} : { name }), arguments: args } }] });
  const usage = { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 3 } } };
  const recovery = { enabled: true as const, account: "openrouter:work" };

  const cases: [string, unknown[], { stop: Turn["stop"]; tools: string[]; text: string; completion: string | null }][] = [
    ["text that stops", [delta({ content: "hel" }), delta({ content: "lo" }, "stop"), usage], { stop: "end", tools: [], text: "hello", completion: "completed" }],
    ["tool calls split across chunks with finish tool_calls", [delta({ content: "checking" }), call(1, "call_b", "read", '{"path":'), call(0, "call_a", "bash", '{"command":"pwd"}'), call(1, null, null, '"a.ts"}'), delta({}, "tool_calls")], { stop: "tool_use", tools: ["call_a:bash", "call_b:read"], text: "checking", completion: "tool_calls" }],
    ["tool calls with finish stop", [call(0, "call_a", "bash", '{"command":"ls"}'), delta({}, "stop")], { stop: "tool_use", tools: ["call_a:bash"], text: "", completion: "stop" }],
    ["tool calls with no finish reason", [call(0, "call_a", "bash", '{"command":"ls"}')], { stop: "tool_use", tools: ["call_a:bash"], text: "", completion: "tool_calls" }],
    ["repeated ids and names are not doubled", [call(0, "call_a", "bash", '{"command":'), call(0, "call_a", "bash", '"ls"}'), delta({}, "tool_calls")], { stop: "tool_use", tools: ["call_a:bash"], text: "", completion: "tool_calls" }],
    ["empty arguments mean no arguments", [call(0, "call_a", "list", ""), delta({}, "tool_calls")], { stop: "tool_use", tools: ["call_a:list"], text: "", completion: "tool_calls" }],
    ["bad tool arguments", [delta({ content: "partial" }), call(0, "call_a", "bash", '{"command":'), delta({}, "tool_calls")], { stop: "error", tools: [], text: "partial", completion: "openrouter returned invalid arguments for bash; no tools were run." }],
    ["array tool arguments", [call(0, "call_a", "bash", "[1]"), delta({}, "tool_calls")], { stop: "error", tools: [], text: "", completion: "openrouter returned invalid arguments for bash; no tools were run." }],
    ["a tool call without an id", [call(0, null, "bash", "{}"), delta({}, "tool_calls")], { stop: "error", tools: [], text: "", completion: "openrouter returned a tool call without a unique id and name; no tools were run." }],
    ["the output limit", [delta({ content: "cut" }, "length")], { stop: "limit", tools: [], text: "cut", completion: "length" }],
    ["a content filter", [delta({}, "content_filter")], { stop: "refusal", tools: [], text: "", completion: "content_filter" }],
    ["text with no finish reason", [delta({ content: "trailing" })], { stop: "error", tools: [], text: "trailing", completion: "openrouter stream ended without a finish reason" }],
    ["an unreadable chunk", [delta({ content: "ok" }), { choices: "nope" }], { stop: "error", tools: [], text: "ok", completion: "openrouter sent an unreadable stream chunk; no tools were run." }],
    ["an error chunk", [delta({ content: "a" }), { error: { message: "upstream overloaded" }, choices: [{ delta: {}, finish_reason: "error" }] }], { stop: "error", tools: [], text: "a", completion: "openrouter: upstream overloaded" }],
    ["whole tool calls without an index, as Ollama sends them", [delta({ tool_calls: [{ id: "call_a", function: { name: "bash", arguments: '{"command":"ls"}' } }, { id: "call_b", function: { name: "read", arguments: '{"path":"a.ts"}' } }] }), delta({}, "tool_calls")], { stop: "tool_use", tools: ["call_a:bash", "call_b:read"], text: "", completion: "tool_calls" }],
  ];

  test.each(cases)("a streamed reply with %s", async (_name, chunks, expected) => {
    const streamed: string[] = [];
    const turn = await readChatStream("openrouter", stream(chunks), text => { streamed.push(text); }, () => {});
    expect(turn.stop).toBe(expected.stop);
    expect(turn.completion ?? null).toBe(expected.completion);
    expect(turn.content.flatMap(block => block.type === "tool_use" ? [`${block.id}:${block.name}`] : [])).toEqual(expected.tools);
    expect(turn.content.flatMap(block => block.type === "text" ? [block.text] : []).join("")).toBe(expected.text);
    expect(streamed.join("")).toBe(expected.text);
  });

  test("each tool call is reported once it is complete, in call order, before the stream ends", async () => {
    const log: string[] = [];
    const chunks = [call(0, "call_a", "read", '{"path":'), call(0, null, null, '"a.ts"}'), call(1, "call_b", "read", '{"path":"b.ts"}'), delta({ content: "x" }), call(2, "call_c", "bash", "{bad"), delta({}, "tool_calls")];
    await readChatStream("openrouter", stream(chunks), text => { log.push(`text ${text}`); }, () => {}, false, tool => { log.push(`tool ${tool.id} ${JSON.stringify(tool.input)}`); });
    expect(log).toEqual(['tool call_a {"path":"a.ts"}', "text x", 'tool call_b {"path":"b.ts"}']);
  });

  test("usage, cached input and parsed tool input come from the stream", async () => {
    const turn = await readChatStream("openrouter", stream([call(0, "call_a", "read", '{"path":"a.ts"}'), delta({}, "tool_calls"), usage]), () => {}, () => {});
    expect(turn.usage).toEqual({ input: 120, output: 7, cachedInput: 100, reasoning: 3 });
    expect(turn.inputTokens).toBe(120);
    expect(turn.content).toEqual([{ type: "tool_use", id: "call_a", name: "read", input: { path: "a.ts" }, caller: { type: "direct" } }]);
  });

  test("history maps to Chat Completions messages with paired tool results; a bad image is an error, not a throw", () => {
    const messages: MessageParam[] = [
      { role: "user", content: "run pwd" },
      { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }, { type: "text", text: "sure" }, { type: "tool_use", id: "call_1", name: "bash", input: { command: "pwd" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "failed", is_error: true }, { type: "text", text: "again" }] },
    ];
    expect(chatMessages({ system: "be brief", messages })).toEqual({ ok: true, data: [
      { role: "system", content: "be brief" },
      { role: "user", content: "run pwd" },
      { role: "assistant", content: "sure", tool_calls: [{ type: "function", id: "call_1", function: { name: "bash", arguments: '{"command":"pwd"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "Error: failed" },
      { role: "user", content: "again" },
    ] });
    const broken = chatMessages({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "bm90IGFuIGltYWdl" } }] }] });
    expect(broken.ok).toBe(false);
  });

  test("requests go to openrouter.ai over https with the key, streamed usage and tools; models keep tool-capable ids and cap output", async () => {
    const seen: Request[] = [];
    intercept(async request => {
      seen.push(request);
      if (request.url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [
        { id: "acme/coder", context_length: 100000, top_provider: { max_completion_tokens: 4096 }, supported_parameters: ["tools", "temperature"], pricing: {} },
        { id: "acme/chat-only", context_length: 8000, supported_parameters: ["temperature"] },
      ] });
      return sse([delta({ content: "hi" }), call(0, "call_a", "bash", '{"command":"pwd"}'), delta({}, "tool_calls"), usage]);
    });
    const provider = openrouter("sk-or-test-key", { recovery, retry: null });
    expect(provider.name).toBe("openrouter");
    expect(provider.search).toBeUndefined();
    expect(await provider.models()).toEqual(["acme/coder"]);
    expect(contextWindow({}, "acme/coder")).toEqual({ limit: 100000, estimated: false });
    const turn = await provider.complete({ model: "acme/coder", system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 20000, onText() {},
      tools: [{ name: "bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }] });
    expect(turn.stop).toBe("tool_use");
    expect(turn.usage?.input).toBe(120);
    const sent = seen.at(-1);
    if (sent === undefined) throw new Error("no request");
    expect(sent.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent.redirect).toBe("error");
    expect(sent.headers.get("authorization")).toBe("Bearer sk-or-test-key");
    const body = z.record(z.string(), z.unknown()).parse(await sent.json());
    expect(body).toMatchObject({ model: "acme/coder", stream: true, stream_options: { include_usage: true }, max_tokens: 4096,
      tools: [{ type: "function", function: { name: "bash", description: "run" } }] });
    expect(JSON.stringify(body)).not.toContain("sk-or-test-key");
  });
});

describe("Ollama models", () => {
  afterEach(() => { clearCatalogLimits(); });
  const recovery = { enabled: true as const, account: "ollama:work" };

  test("models come live from the server: tool-capable and unknown ones are listed, tool-less ones hidden, the window is the loaded context", async () => {
    const server = fakeOllama([
      { name: "qwen3:8b", capabilities: ["completion", "tools"], numCtx: null, maximum: 40960, loaded: 8192 },
      { name: "gemma3:4b", capabilities: ["completion", "vision"], numCtx: null, maximum: 131072, loaded: null },
      { name: "llama3.1:8b", capabilities: null, numCtx: 65536, maximum: 131072, loaded: null },
    ], []);
    try {
      const provider = ollama(server.url, { recovery, retry: null });
      expect(provider.name).toBe("ollama");
      expect(await provider.models()).toEqual(["ollama:qwen3:8b", "ollama:llama3.1:8b"]);
      expect(ollamaToolSupport("ollama:qwen3:8b")).toBe(true);
      expect(ollamaToolSupport("ollama:llama3.1:8b")).toBeNull();
      expect(contextWindow({}, "ollama:qwen3:8b")).toEqual({ limit: 8192, estimated: false });
      expect(contextWindow({}, "ollama:llama3.1:8b")).toEqual({ limit: 65536, estimated: false });
      await provider.models();
      expect(server.requests.filter(request => request.path === "/api/tags")).toHaveLength(2);
      expect(server.requests.filter(request => request.path === "/api/show").map(request => request.body)).toContainEqual({ model: "gemma3:4b" });
    } finally { await server.stop(); }
  });

  test("a turn goes to <address>/v1/chat/completions with the bare model name, streams tools and reads tool calls back", async () => {
    const server = fakeOllama([{ name: "qwen3:8b", capabilities: ["tools"], numCtx: null, maximum: 40960, loaded: null }], ollamaToolReply("bash", '{"command":"pwd"}'));
    try {
      const provider = ollama(server.url, { recovery, retry: null });
      const turn = await provider.complete({ model: "ollama:qwen3:8b", system: "sys", messages: [{ role: "user", content: "where am I" }], maxTokens: 2000, onText() {},
        tools: [{ name: "bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }] });
      expect(turn.stop).toBe("tool_use");
      expect(turn.usage?.input).toBe(120);
      expect(turn.content).toEqual([{ type: "tool_use", id: "call_1", name: "bash", input: { command: "pwd" }, caller: { type: "direct" } }]);
      const sent = server.requests.find(request => request.path === "/v1/chat/completions");
      expect(sent?.body).toMatchObject({ model: "qwen3:8b", stream: true, stream_options: { include_usage: true }, max_tokens: 2000,
        messages: [{ role: "system", content: "sys" }, { role: "user", content: "where am I" }], tools: [{ type: "function", function: { name: "bash", description: "run" } }] });
    } finally { await server.stop(); }
  });

  test("a server that is not running fails model listing with how to start Ollama", async () => {
    const down = await closedPort();
    const listed = await ollamaModels(down, AbortSignal.timeout(5000));
    expect(listed.ok).toBe(false);
    if (!listed.ok) expect(listed.error).toContain("start Ollama");
    await expect(ollama(down, { recovery, retry: null }).models()).rejects.toThrow(`Ollama is not running at ${down}`);
  });

  test.each([
    [{ name: "qwen3:8b", tools: true, context: 4096, maximum: 40960 }, "Ollama runs qwen3:8b with a 4096-token context, which silently cuts orca's prompt; set OLLAMA_CONTEXT_LENGTH=64000 (or the context length slider in Ollama's settings) and restart Ollama."],
    [{ name: "qwen3:8b", tools: true, context: null, maximum: 40960 }, "Ollama may run qwen3:8b with a small default context (4096 tokens below 24 GB of VRAM), which silently cuts orca's prompt; set OLLAMA_CONTEXT_LENGTH=64000 (or the context length slider in Ollama's settings) and restart Ollama."],
    [{ name: "qwen3:8b", tools: true, context: 64000, maximum: 131072 }, null],
    [{ name: "qwen3:8b", tools: null, context: 131072, maximum: 131072 }, null],
  ])("context warning for %p", (model, expected) => {
    expect(contextWarning(model)).toBe(expected);
  });
});

describe("external server models", () => {
  afterEach(() => { clearCatalogLimits(); });
  const recovery = { enabled: true as const, account: "external:gpu" };
  const noKey = (url: string) => ({ url: `${url}/v1`, apiKey: null, context: null });

  test.each<[string, ProviderName]>([
    ["external:qwen", "external"], ["external:Qwen/Qwen4-35B-A3B", "external"], ["ollama:qwen3:8b", "ollama"],
    ["external:/models/Qwen4-35B-A3B-UD-Q4_K_M.gguf", "external"], ["qwen/qwen3", "openrouter"], ["claude-sonnet-5-5", "anthropic"], ["gpt-6-sol", "openai"],
  ])("providerFor(%p) routes to %p", (model, expected) => {
    expect(providerFor(model)).toBe(expected);
  });

  test.each([
    ["vLLM max_model_len", [{ id: "Qwen/Qwen4-35B-A3B", extra: { max_model_len: 131072 } }], null, 131072],
    ["Strata meta.n_ctx", [{ id: "qwen4", extra: { meta: { n_ctx: 65536, n_ctx_train: 262144 } } }], null, 65536],
    ["context_length", [{ id: "qwen4", extra: { context_length: 32768 } }], null, 32768],
    ["llama-server /props per-slot n_ctx", [{ id: "qwen4.gguf", extra: { meta: { n_ctx_train: 262144 } } }], { default_generation_settings: { n_ctx: 40960 }, total_slots: 1 }, 40960],
    ["top-level /props n_ctx", [{ id: "qwen4.gguf", extra: {} }], { n_ctx: 98304 }, 98304],
    ["llama-server -c 98304 for a 1M-trained model, never n_ctx_train",
      [{ id: "/workspace/models/q4/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf", extra: { meta: { vocab_type: 2, n_vocab: 248320, n_ctx_train: 1048576, n_embd: 2048, n_params: 34660610688, size: 21307645952 } } }],
      { default_generation_settings: { n_ctx: 98304 }, total_slots: 1 }, 98304],
    ["meta.n_ctx beside a larger n_ctx_train", [{ id: "qwen4.gguf", extra: { meta: { n_ctx: 98304, n_ctx_train: 1048576 } } }], { default_generation_settings: { n_ctx: 98304 } }, 98304],
    ["nothing reported", [{ id: "qwen4", extra: {} }], null, null],
    ["a file path id on a single-model llama-server", [{ id: "/models/Qwen4-35B-A3B-UD-Q4_K_M.gguf", extra: {} }], { default_generation_settings: { n_ctx: 65536 } }, 65536],
  ])("the context window comes from the server (%s)", async (_label, models, props, context) => {
    const server = fakeExternal(models, { key: null, props, replies: [] });
    try {
      const id = models[0]?.id ?? "";
      expect(await externalModels(noKey(server.url), AbortSignal.timeout(5000))).toEqual(ok([{ name: id, context, vision: null }]));
      expect(await external(noKey(server.url), { recovery, retry: null }).models()).toEqual([`external:${id}`]);
      expect(contextWindow({}, `external:${id}`)).toEqual(context === null ? { limit: 128000, estimated: true } : { limit: context, estimated: false });
    } finally { await server.stop(); }
  });

  test("a turn goes to {base}/chat/completions with the bare model id and the key as Bearer", async () => {
    const server = fakeExternal([{ id: "Qwen/Qwen4-35B-A3B", extra: { max_model_len: 65536 } }], { key: "sk-local", props: null, replies: [textReply("hi there")] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: "sk-local", context: null }, { recovery, retry: null });
      expect(provider.name).toBe("external");
      const turn = await provider.complete({ model: "external:Qwen/Qwen4-35B-A3B", system: "sys", messages: [{ role: "user", content: "hello" }], maxTokens: 2000, onText() {}, tools: [] });
      expect(turn.stop).toBe("end");
      expect(turn.content).toEqual([{ type: "text", text: "hi there", citations: null }]);
      expect(turn.usage?.input).toBe(50);
      const sent = server.requests.find(request => request.path === "/v1/chat/completions");
      expect(sent?.authorization).toBe("Bearer sk-local");
      expect(sent?.body).toMatchObject({ model: "Qwen/Qwen4-35B-A3B", stream: true, messages: [{ role: "system", content: "sys" }, { role: "user", content: "hello" }] });
    } finally { await server.stop(); }
  });

  test("a server that is down fails model listing with its address", async () => {
    const down = await closedPort();
    await expect(external(noKey(down), { recovery, retry: null }).models()).rejects.toThrow(`the server at ${down}/v1 did not list its models`);
  });

  test.each([
    [{ name: "qwen4", context: 32768, vision: null }, "the server runs qwen4 with a 32768-token context, too small for orca's prompt; start it with at least 64000 tokens (llama-server -c 64000, vLLM --max-model-len 64000, or the context length in LM Studio)."],
    [{ name: "qwen4", context: null, vision: null }, "the server does not say how much context qwen4 has; if it is under 64000 tokens orca's prompt does not fit, so start it with at least 64000 tokens (llama-server -c 64000, vLLM --max-model-len 64000, or the context length in LM Studio), or log in again with --context <tokens>."],
    [{ name: "qwen4", context: 64000, vision: null }, null],
    [{ name: "qwen4", context: 131072, vision: null }, null],
  ])("context warning for %p", (model, expected) => {
    expect(externalContextWarning(model)).toBe(expected);
  });
});

describe("external server turns", () => {
  afterEach(() => { clearCatalogLimits(); });
  const recovery = { enabled: true as const, account: "external:turns" };
  const quick = { recovery, retry: { backoffMs: [5, 5, 5] } };
  const MODEL = "qwen4-35b-a3b";
  const stream = (...chunks: unknown[]): FakeReply => ({ kind: "stream", chunks });
  const delta = (fields: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: fields, finish_reason: finish }] });
  const call = (index: number, id: string | null, name: string | null, args: string) =>
    delta({ tool_calls: [{ index, ...(id === null ? {} : { id, type: "function" }), function: { ...(name === null ? {} : { name }), arguments: args } }] });
  const request = (messages: CompleteRequest["messages"], onText: (text: string) => void = () => {}): CompleteRequest => ({
    model: `external:${MODEL}`, system: "sys", messages, maxTokens: 2000, onText,
    tools: [{ name: "bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } },
      { name: "read", description: "read", input_schema: { type: "object", properties: { path: { type: "string" } } } }] });
  async function turnOf(replies: FakeReply[], messages: CompleteRequest["messages"] = [{ role: "user", content: "go" }]) {
    const server = fakeExternal([{ id: MODEL, extra: { max_model_len: 65536 } }], { key: null, props: null, replies });
    const streamed: string[] = [];
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, quick);
      const turn = await provider.complete(request(messages, text => { streamed.push(text); }));
      return { turn, streamed: streamed.join(""), sent: server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => entry.body) };
    } finally { await server.stop(); }
  }

  test("parallel tool calls stream in pieces: id and name only in the first delta, arguments split across chunks, indexes interleaved", async () => {
    const { turn } = await turnOf([stream(
      call(0, "call_a", "bash", ""), call(1, "call_b", "read", '{"pa'), call(0, null, null, '{"comm'), call(1, null, null, 'th":"a.ts"}'),
      call(0, null, null, 'and":"ls -la"}'), delta({}, "tool_calls"), { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } })]);
    expect(turn.stop).toBe("tool_use");
    expect(turn.content).toEqual([
      { type: "tool_use", id: "call_a", name: "bash", input: { command: "ls -la" }, caller: { type: "direct" } },
      { type: "tool_use", id: "call_b", name: "read", input: { path: "a.ts" }, caller: { type: "direct" } },
    ]);
  });

  test("malformed tool arguments end the turn with a clear error and run nothing, and a stream cut mid-call does too", async () => {
    const bad = await turnOf([stream(call(0, "call_a", "bash", '{"command": "ls'), delta({}, "tool_calls"))]);
    expect(bad.turn).toMatchObject({ stop: "error", completion: "external returned invalid arguments for bash; no tools were run." });
    const cut = await turnOf([stream(call(0, "call_a", "bash", '{"command": "ls'))]);
    expect(cut.turn).toMatchObject({ stop: "error", completion: "external returned invalid arguments for bash; no tools were run." });
  });

  test.each([
    ["reasoning_content (llama-server)", [delta({ reasoning_content: "let me " }), delta({ reasoning_content: "think" }), delta({ content: "the answer" }), delta({}, "stop")]],
    ["reasoning (vLLM, OpenRouter)", [delta({ reasoning: "let me think" }), delta({ content: "the answer" }), delta({}, "stop")]],
    ["inline tags split across chunks", [delta({ content: "<thi" }), delta({ content: "nk>let me" }), delta({ content: " think</th" }), delta({ content: "ink>\n\nthe answer" }), delta({}, "stop")]],
    ["only a closing tag (the template opened it)", [delta({ content: "let me think" }), delta({ content: "</think>\n\nthe answer" }), delta({}, "stop")]],
  ])("reasoning is kept as a thinking block, never in the answer: %s", async (_label, chunks) => {
    const { turn, streamed } = await turnOf([stream(...chunks)]);
    expect(turn.stop).toBe("end");
    expect(turn.content).toEqual([
      { type: "thinking", thinking: "let me think", signature: JSON.stringify({ provider: "external" }) },
      { type: "text", text: "the answer", citations: null },
    ]);
    if (!_label.startsWith("only")) expect(streamed).toBe(_label.startsWith("inline") ? "\n\nthe answer" : "the answer");
  });

  test.each([
    ["a less-than sign or a partial tag", [delta({ content: "a <th" }), delta({ content: "ing> b < c" })], "a <thing> b < c"],
    ["a literal <think> in the middle of the answer", [delta({ content: "Use the <thi" }), delta({ content: "nk> tag like this: <think>x</think>" })], "Use the <think> tag like this: <think>x</think>"],
    ["a <think> after the answer started in an earlier chunk", [delta({ content: "Use the " }), delta({ content: "<think> tag" })], "Use the <think> tag"],
  ])("%s stays in the answer", async (_label, chunks, text) => {
    const { turn, streamed } = await turnOf([stream(...chunks, delta({}, "stop"))]);
    expect(turn.content).toEqual([{ type: "text", text, citations: null }]);
    expect(streamed).toBe(text);
  });

  test("an empty reasoning_content does not hide a reasoning field", async () => {
    const { turn } = await turnOf([stream(delta({ reasoning_content: "", reasoning: "let me think" }), delta({ content: "the answer" }), delta({}, "stop"))]);
    expect(turn.content[0]).toEqual({ type: "thinking", thinking: "let me think", signature: JSON.stringify({ provider: "external" }) });
  });

  test("structured replies and reasoning effort are sent only when asked; agent turns send neither", async () => {
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies: [textReply("{}")] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, quick);
      await provider.complete(request([{ role: "user", content: "go" }]));
      await provider.complete({ ...request([{ role: "user", content: "go" }]), tools: [], format: { name: "memo", schema: null }, settings: { fast: false, effort: "low" } });
      const sent = server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => z.record(z.string(), z.unknown()).parse(entry.body));
      expect(sent[0]).toMatchObject({ cache_prompt: true });
      expect(Object.keys(sent[0] ?? {})).not.toContain("response_format");
      expect(Object.keys(sent[0] ?? {})).not.toContain("chat_template_kwargs");
      expect(sent[1]).toMatchObject({ cache_prompt: true, response_format: { type: "json_object" }, chat_template_kwargs: { reasoning_effort: "low" } });
    } finally { await server.stop(); }
  });

  test("thinking from an external server is not resent to it and is dropped before a Claude request", async () => {
    const thought = { type: "thinking" as const, thinking: "hmm", signature: JSON.stringify({ provider: "external" }) };
    const history: CompleteRequest["messages"] = [{ role: "user", content: "hi" }, { role: "assistant", content: [thought, { type: "text", text: "hello" }] }, { role: "user", content: "again" }];
    const { sent } = await turnOf([textReply("ok")], history);
    expect(sent[0]).toMatchObject({ messages: [{ role: "system" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] });
    expect(claudeMessages(history)[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "hello" }] });
  });

  test("the request asks for usage and cache_prompt, and its system prompt and tools are byte-identical from turn to turn", async () => {
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies: [textReply("one"), textReply("two")] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, quick);
      const first: CompleteRequest["messages"] = [{ role: "user", content: "go" }];
      await provider.complete(request(first));
      await provider.complete(request([...first, { role: "assistant", content: [{ type: "text", text: "one" }] }, { role: "user", content: "more" }]));
      const sent = server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => z.object({ messages: z.array(z.unknown()), tools: z.unknown() }).loose().parse(entry.body));
      expect(sent[0]).toMatchObject({ cache_prompt: true, stream: true, stream_options: { include_usage: true }, model: MODEL });
      const [one, two] = sent;
      expect(JSON.stringify(two?.tools)).toBe(JSON.stringify(one?.tools));
      expect(JSON.stringify(two?.messages.slice(0, 2))).toBe(JSON.stringify(one?.messages));
    } finally { await server.stop(); }
  });

  test.each([
    ["no usage at all", [delta({ content: "hi" }), delta({}, "stop")]],
    ["usage without completion tokens", [delta({ content: "hi" }), delta({}, "stop"), { choices: [], usage: { prompt_tokens: 7 } }]],
  ])("a turn without full usage still ends normally: %s", async (_label, chunks) => {
    const { turn } = await turnOf([stream(...chunks)]);
    expect(turn).toMatchObject({ stop: "end", content: [{ type: "text", text: "hi", citations: null }] });
    expect(turn.usage).toBeUndefined();
  });

  test("503 while the model loads is retried with backoff until the server answers", async () => {
    const loading: FakeReply = { kind: "status", status: 503, body: { error: { code: 503, message: "Loading model", type: "unavailable_error" } } };
    const { turn, sent } = await turnOf([loading, loading, textReply("ready")]);
    expect(turn.content).toEqual([{ type: "text", text: "ready", citations: null }]);
    expect(sent).toHaveLength(3);
  });

  test("a server that stays down fails with a connection error after the retries, and a stalled stream fails at the idle deadline", async () => {
    const down = await closedPort();
    const refused = external({ url: `${down}/v1`, apiKey: null, context: null }, quick).complete(request([{ role: "user", content: "go" }]));
    await expect(refused).rejects.toThrow(`The external server at ${down}/v1 could not be reached.`);
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies: [{ kind: "stall", chunks: [delta({ content: "partial" })] }] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, { recovery: { ...recovery, idleMs: 300 }, retry: { backoffMs: [] } });
      const stalled = provider.complete(request([{ role: "user", content: "go" }]));
      const error = await stalled.then(() => null, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(RequestFailure);
      expect(error instanceof Error ? error.message : "").toContain("idle deadline");
    } finally { await server.stop(); }
  });

  test("an override from login wins over what the server reports, and images go only to a model that takes them", async () => {
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: png().toString("base64") } };
    const withImage: CompleteRequest["messages"] = [{ role: "user", content: [{ type: "text", text: "what is this" }, image] }];
    const blind = fakeExternal([{ id: MODEL, extra: { max_model_len: 32768 } }], { key: null, props: { modalities: { vision: false } }, replies: [textReply("ok")] });
    try {
      const provider = external({ url: `${blind.url}/v1`, apiKey: null, context: 131072 }, quick);
      expect(await externalModels({ url: `${blind.url}/v1`, apiKey: null, context: 131072 }, AbortSignal.timeout(5000))).toEqual(ok([{ name: MODEL, context: 131072, vision: false }]));
      await provider.models();
      expect(contextWindow({}, `external:${MODEL}`)).toEqual({ limit: 131072, estimated: false });
      await provider.complete(request(withImage));
      const sent = blind.requests.find(entry => entry.path === "/v1/chat/completions");
      expect(JSON.stringify(sent?.body)).not.toContain("image_url");
      expect(JSON.stringify(sent?.body)).toContain(IMAGE_LEFT_OUT);
    } finally { await blind.stop(); }
    const seeing = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: { modalities: { vision: true } }, replies: [textReply("a cat")] });
    try {
      const provider = external({ url: `${seeing.url}/v1`, apiKey: null, context: null }, quick);
      await provider.models();
      await provider.complete(request(withImage));
      expect(JSON.stringify(seeing.requests.find(entry => entry.path === "/v1/chat/completions")?.body)).toContain("data:image/png;base64,");
    } finally { await seeing.stop(); }
  });

  test.each<[string, FakeReply]>([
    ["a 400 about the context size", { kind: "status", status: 400, body: { error: { code: 400, message: "the request exceeds the available context size, try increasing it", type: "exceed_context_size_error" } } }],
    ["a 404", { kind: "status", status: 404, body: { error: { message: "model not found" } } }],
  ])("%s with images attached is not taken for an image refusal", async (_label, failure) => {
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: png().toString("base64") } };
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies: [failure, textReply("ok")] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, quick);
      const withImage = request([{ role: "user", content: [{ type: "text", text: "look" }, image] }]);
      await expect(provider.complete(withImage)).rejects.toBeInstanceOf(RequestFailure);
      await provider.complete(withImage);
      const sent = server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => JSON.stringify(entry.body));
      expect(sent.every(body => body.includes("image_url"))).toBe(true);
    } finally { await server.stop(); }
  });

  test("a server that refuses images with a 400 is asked again without them, with a notice", async () => {
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: png().toString("base64") } };
    const refusal: FakeReply = { kind: "status", status: 400, body: { error: { code: 400, message: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", type: "invalid_request_error" } } };
    const server = fakeExternal([{ id: MODEL, extra: {} }], { key: null, props: null, replies: [refusal, textReply("ok")] });
    try {
      const provider = external({ url: `${server.url}/v1`, apiKey: null, context: null }, quick);
      const notices: string[] = [];
      const turn = await provider.complete({ ...request([{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: [{ type: "text", text: "shot" }, image] }] }]), onNotice: text => { notices.push(text); } });
      expect(turn.content).toEqual([{ type: "text", text: "ok", citations: null }]);
      const sent = server.requests.filter(entry => entry.path === "/v1/chat/completions").map(entry => JSON.stringify(entry.body));
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain("image_url");
      expect(sent[1]).not.toContain("image_url");
      expect(sent[1]).toContain(IMAGE_LEFT_OUT);
      expect(notices).toContain("the external server refused the request with images; asking again with the images left out");
    } finally { await server.stop(); }
  });
});

describe("OpenAI API keys", () => {
  let mockFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
  afterEach(() => { mockFetch?.mockRestore(); mockFetch = undefined; clearCatalogLimits(); });

  test("an API key uses the Responses API on api.openai.com without Codex identity or search, and lists chat models", async () => {
    const seen: Request[] = [];
    mockFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        seen.push(request);
        if (request.url === "https://api.openai.com/v1/models") return Response.json({ object: "list", data: [
          { id: "gpt-4.1", created: 2 }, { id: "text-embedding-3-small", created: 3 }, { id: "gpt-5", created: 4 }, { id: "gpt-4o-realtime-preview", created: 5 }, { id: "whisper-1", created: 1 },
        ] });
        return codexSSE([{ type: "response.completed", response: { status: "completed", output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello", annotations: [] }] }] } }]);
      }, { preconnect: fetch.preconnect },
    ));
    const provider = openaiApiKey("sk-test-key", { recovery: { enabled: true, account: "openai:work" } });
    expect(provider.search).toBeUndefined();
    expect(await provider.models()).toEqual(["gpt-5", "gpt-4.1"]);
    expect((await provider.complete({ model: "gpt-4.1", system: "sys", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, onText() {} })).stop).toBe("end");
    await provider.complete({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, onText() {} });
    await provider.complete({ model: "gpt-5-chat-latest", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, onText() {} });
    const [plain, reasoning, chat] = seen.filter(request => request.url.endsWith("/responses"));
    if (plain === undefined || reasoning === undefined || chat === undefined) throw new Error("missing responses requests");
    expect(plain.url).toBe("https://api.openai.com/v1/responses");
    expect(plain.headers.get("authorization")).toBe("Bearer sk-test-key");
    expect(plain.headers.get("chatgpt-account-id")).toBeNull();
    const body = z.record(z.string(), z.unknown()).parse(await plain.json());
    expect(body.instructions).toBe("sys");
    expect(body.reasoning).toBeUndefined();
    expect(body.include).toBeUndefined();
    const second = z.record(z.string(), z.unknown()).parse(await reasoning.json());
    expect(second.instructions).toBeUndefined();
    expect(second.include).toEqual(["reasoning.encrypted_content"]);
    expect(second.reasoning).toBeUndefined();
    const third = z.record(z.string(), z.unknown()).parse(await chat.json());
    expect(third.include).toBeUndefined();
    expect(third.reasoning).toBeUndefined();
  });
});

describe("time to first token", () => {
  const GAP_MS = 60;
  let home = "", prior: string | undefined, mockFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
  beforeEach(async () => { prior = process.env.ORCA_HOME; home = await mkdtemp(join(tmpdir(), "orca-ttft-")); process.env.ORCA_HOME = home; });
  afterEach(async () => {
    mockFetch?.mockRestore(); mockFetch = undefined;
    if (prior === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = prior;
    await rm(home, { recursive: true, force: true });
  });
  const sse = (events: unknown[], named: boolean): string[] => events.map(event => {
    const type = z.object({ type: z.string() }).safeParse(event);
    return `${named && type.success ? `event: ${type.data.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
  });
  const slow = (before: string[], after: string[]): Response => new Response(new ReadableStream({
    async start(controller) {
      const bytes = new TextEncoder();
      for (const part of before) controller.enqueue(bytes.encode(part));
      await Bun.sleep(GAP_MS);
      for (const part of after) controller.enqueue(bytes.encode(part));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const serve = (response: () => Response) => {
    mockFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => response(), { preconnect: fetch.preconnect }));
  };
  const claudeStart = { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } };
  const claudeRest = [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
    { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
  const chatStart = { choices: [{ delta: { role: "assistant" }, finish_reason: null }] };
  const chatRest = [{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 5 } }];
  const codexDone = { type: "response.completed", response: { status: "completed", usage: { input_tokens: 3, output_tokens: 5 },
    output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OK", annotations: [] }] }] } };
  const codexRest = [{ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "OK" }, codexDone];
  const cases: [string, () => Parameters<typeof metered>[0], () => Response, string | null][] = [
    ["anthropic messages", () => anthropic(new Anthropic({ apiKey: "test-only", baseURL: "https://api.anthropic.test" }), { promptCache: true }),
      () => slow(sse([claudeStart], true), sse(claudeRest, true)), "5m"],
    ["chat completions (openrouter, ollama)", () => openrouter("sk-or-test", { recovery: { enabled: true, account: "openrouter:work" }, retry: null }),
      () => slow(sse([chatStart], false), [...sse(chatRest, false), "data: [DONE]\n\n"]), null],
    ["openai responses (codex)", () => openai(async () => fakeCodexTokens()),
      () => slow(sse([{ type: "response.created", response: { id: "r" } }], false), sse(codexRest, false)), null],
  ];
  for (const [label, client, response, ttl] of cases) {
    test(`${label}: the first streamed token, not the first event, sets ttftMs`, async () => {
      serve(response);
      const turn = await metered(client()).complete({ model: "test-model", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 10, onText() {} });
      expect(turn.stop).toBe("end");
      const line = z.object({ ttftMs: z.number(), durationMs: z.number(), cacheTtl: z.string().nullable(), decodeTps: z.number().nullable() })
        .parse(JSON.parse((await readFile(join(home, "traces.jsonl"), "utf8")).trim()));
      expect(line.ttftMs).toBeGreaterThanOrEqual(GAP_MS - 10);
      expect(line.ttftMs).toBeLessThanOrEqual(line.durationMs);
      expect(line.cacheTtl).toBe(ttl);
    });
  }
});

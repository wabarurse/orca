import OpenAI from "openai";
import type { ChatCompletionContentPart, ChatCompletionCreateParamsStreaming, ChatCompletionFunctionTool, ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions";
import type { ImageBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { fail, ok, type Result } from "../config";
import { providerRequest } from "./errors";
import { validatedBase64 } from "./images";
import { thinkSplit } from "./think-tags";
import type { CompleteRequest, ProviderRequest, ProviderStream, Turn } from "./provider";
import { callTrace, streamScope } from "./usage";

function imagePart(block: ImageBlockParam): Result<ChatCompletionContentPart> {
  const image = validatedBase64(block);
  if (!image.ok) return image;
  return ok({ type: "image_url", image_url: { url: `data:${image.data.mime};base64,${image.data.data}` } });
}

export function chatMessages(request: Pick<CompleteRequest, "system" | "messages">): Result<ChatCompletionMessageParam[]> {
  const messages: ChatCompletionMessageParam[] = [];
  if (request.system !== undefined && request.system !== "") messages.push({ role: "system", content: request.system });
  for (const message of request.messages) {
    if (typeof message.content === "string") { messages.push({ role: message.role, content: message.content }); continue; }
    if (message.role === "assistant") {
      const content = message.content.flatMap(block => block.type === "text" && block.text.trim() !== "" ? [block.text] : []).join("\n");
      const toolCalls = message.content.flatMap((block): ChatCompletionMessageToolCall[] => block.type === "tool_use"
        ? [{ type: "function", id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) } }] : []);
      if (toolCalls.length > 0) messages.push({ role: "assistant", content: content !== "" ? content : null, tool_calls: toolCalls });
      else if (content !== "") messages.push({ role: "assistant", content });
      continue;
    }
    const parts: ChatCompletionContentPart[] = [];
    for (const block of message.content) {
      if (block.type === "text") parts.push({ type: "text", text: block.text });
      else if (block.type === "image") {
        const part = imagePart(block);
        if (!part.ok) return part;
        parts.push(part.data);
      } else if (block.type === "tool_result") {
        const texts: string[] = [];
        if (typeof block.content === "string") texts.push(block.content);
        else for (const item of block.content ?? []) {
          if (item.type === "text") texts.push(item.text);
          else if (item.type === "image") {
            const part = imagePart(item);
            if (!part.ok) return part;
            parts.push(part.data);
          }
        }
        const output = texts.join("\n");
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.is_error === true ? `Error: ${output}` : output });
      }
    }
    if (parts.length === 0) continue;
    const texts = parts.flatMap(part => part.type === "text" ? [part.text] : []);
    messages.push({ role: "user", content: texts.length === parts.length ? texts.join("\n") : parts });
  }
  return ok(messages);
}

const toolDelta = z.object({
  index: z.number().int().nonnegative().nullish(),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});
const chunkShape = z.object({
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish(), refusal: z.string().nullish(), reasoning_content: z.string().nullish(), reasoning: z.string().nullish(),
      tool_calls: z.array(toolDelta).nullish() }).nullish(),
    finish_reason: z.string().nullish(),
  })).nullish(),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().nullish() }).nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().int().nonnegative().nullish() }).nullish(),
  }).nullish().catch(null),
  error: z.object({ message: z.string() }).nullish(),
});
const toolInput = z.record(z.string(), z.unknown());

type Call = { id: string; name: string; args: string };

const failed = (content: Turn["content"], completion: string, usage: Turn["usage"]): Turn =>
  ({ content, stop: "error", completion, ...(usage !== undefined ? { usage, inputTokens: usage.input } : {}) });

function toolUses(label: string, calls: Map<number, Call>): Result<Turn["content"]> {
  const seen = new Set<string>();
  const blocks: Turn["content"] = [];
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    if (call.id === "" || call.name === "" || seen.has(call.id)) return fail(`${label} returned a tool call without a unique id and name; no tools were run.`);
    seen.add(call.id);
    let parsed: unknown;
    try { parsed = call.args.trim() === "" ? {} : JSON.parse(call.args); }
    catch { return fail(`${label} returned invalid arguments for ${call.name}; no tools were run.`); }
    const input = toolInput.safeParse(parsed);
    if (!input.success || Array.isArray(parsed)) return fail(`${label} returned invalid arguments for ${call.name}; no tools were run.`);
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: input.data, caller: { type: "direct" } });
  }
  return ok(blocks);
}

const streamsToken = (delta: { content?: string | null | undefined; refusal?: string | null | undefined; reasoning_content?: string | null | undefined; reasoning?: string | null | undefined; tool_calls?: unknown[] | null | undefined }): boolean =>
  [delta.content, delta.refusal, delta.reasoning_content, delta.reasoning].some(part => typeof part === "string" && part !== "") || (delta.tool_calls ?? []).length > 0;

type ToolDelta = z.infer<typeof toolDelta>;

function addToolDeltas(calls: Map<number, Call>, updates: ToolDelta[]): void {
  for (const [position, update] of updates.entries()) {
    const index = update.index ?? position;
    const call = calls.get(index) ?? { id: "", name: "", args: "" };
    const id = update.id ?? "", name = update.function?.name ?? "";
    if (call.id === "" && id !== "") call.id = id;
    if (call.name === "" && name !== "") call.name = name;
    call.args += update.function?.arguments ?? "";
    calls.set(index, call);
  }
}

export async function readChatStream(label: string, stream: AsyncIterable<unknown>, onText: (text: string) => void, started: () => void, thinkTags = false): Promise<Turn> {
  const calls = new Map<number, Call>();
  const answer = thinkSplit(thinkTags, onText);
  let reasoning = "", refusal = "", finish: string | null = null, problem: string | null = null;
  let usage: Turn["usage"];
  const trace = callTrace();
  for await (const raw of stream) {
    started();
    const chunk = chunkShape.safeParse(raw);
    if (!chunk.success) { problem = `${label} sent an unreadable stream chunk; no tools were run.`; break; }
    const { choices, usage: reported, error } = chunk.data;
    if (reported !== null && reported !== undefined) {
      usage = { input: reported.prompt_tokens, output: reported.completion_tokens,
        cachedInput: reported.prompt_tokens_details?.cached_tokens ?? undefined,
        reasoning: reported.completion_tokens_details?.reasoning_tokens ?? undefined };
    }
    if (error !== null && error !== undefined) { problem = `${label}: ${error.message}`; break; }
    const choice = choices?.[0];
    if (choice === undefined) continue;
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
    const delta = choice.delta;
    if (delta === null || delta === undefined) continue;
    if (streamsToken(delta)) trace.firstToken();
    reasoning += [delta.reasoning_content, delta.reasoning].find(part => typeof part === "string" && part !== "") ?? "";
    if (typeof delta.content === "string" && delta.content !== "") answer.feed(delta.content);
    if (typeof delta.refusal === "string" && delta.refusal !== "") { refusal += delta.refusal; onText(delta.refusal); }
    addToolDeltas(calls, delta.tool_calls ?? []);
  }
  answer.end();
  const thinking = [reasoning.trim(), answer.thinking()].filter(part => part !== "").join("\n\n");
  const text = answer.text();
  const content: Turn["content"] = [];
  if (thinking !== "") content.push({ type: "thinking", thinking, signature: JSON.stringify({ provider: label }) });
  if (text !== "") content.push({ type: "text", text, citations: null });
  if (refusal !== "") content.push({ type: "text", text: refusal, citations: null });
  if (problem !== null) return failed(content, problem, usage);
  const withUsage = usage !== undefined ? { usage, inputTokens: usage.input } : {};
  if (refusal !== "" || finish === "content_filter") return { content, stop: "refusal", completion: finish ?? "refusal", ...withUsage };
  if (finish === "length") return { content, stop: "limit", completion: "length", ...withUsage };
  if (calls.size > 0 && (finish === null || finish === "tool_calls" || finish === "stop")) {
    const tools = toolUses(label, calls);
    if (!tools.ok) return failed(content, tools.error, usage);
    return { content: [...content, ...tools.data], stop: "tool_use", completion: finish ?? "tool_calls", ...withUsage };
  }
  if (finish === "stop" && calls.size === 0) return { content, stop: "end", completion: "completed", ...withUsage };
  return failed(content, finish === null ? `${label} stream ended without a finish reason` : `${label} finished with ${finish}`, usage);
}

export type ChatEndpoint = {
  name: string;
  account: string;
  baseURL: string;
  apiKey: string;
  wireModel: (model: string) => string;
  thinkTags: boolean;
  extraBody: (request: ProviderRequest) => Record<string, unknown>;
  maxTokens: (model: string) => number | null;
};
export type ChatLimits = { idleMs: number | null; totalMs: number | null; backoffMs: number[] | null };
export type ChatClient = {
  complete: (request: ProviderRequest, stream: ProviderStream) => Promise<Turn>;
  get: (path: string, query: Record<string, string> | null, signal: AbortSignal) => Promise<unknown>;
};

type Shaped = Pick<CompleteRequest, "system" | "messages" | "tools" | "maxTokens" | "model">;

export function chatBody(endpoint: Pick<ChatEndpoint, "wireModel" | "maxTokens">, request: Shaped, extra: Record<string, unknown>): Result<ChatCompletionCreateParamsStreaming> {
  const messages = chatMessages(request);
  if (!messages.ok) return messages;
  const cap = endpoint.maxTokens(request.model);
  const tools = request.tools.map((tool): ChatCompletionFunctionTool => ({
    type: "function", function: { name: tool.name, parameters: { ...tool.input_schema },
      ...(tool.description !== undefined ? { description: tool.description } : {}) },
  }));
  return ok({
    model: endpoint.wireModel(request.model), messages: messages.data, stream: true, stream_options: { include_usage: true },
    max_tokens: cap !== null && cap > 0 ? Math.min(request.maxTokens, cap) : request.maxTokens,
    ...(tools.length > 0 ? { tools } : {}),
    ...extra,
  });
}

export function chatClient(endpoint: ChatEndpoint, limits: ChatLimits): ChatClient {
  const client = new OpenAI({ apiKey: endpoint.apiKey, baseURL: endpoint.baseURL, adminAPIKey: null, organization: null, project: null,
    maxRetries: 0, fetchOptions: { redirect: "error" }, defaultHeaders: { "x-api-key": null, "api-key": null, "X-Title": "orca" } });
  return {
    async complete(request, stream) {
      const body = chatBody(endpoint, { ...request, system: request.system ?? "" }, endpoint.extraBody(request));
      if (!body.ok) return failed([], body.error, undefined);
      const recovery = { enabled: true as const, account: endpoint.account, onRetry: stream.retry,
        ...(limits.idleMs !== null ? { idleMs: limits.idleMs } : {}), ...(limits.totalMs !== null ? { totalMs: limits.totalMs } : {}) };
      return streamScope(stream.token, () => providerRequest(recovery, async (started, scope) => {
        const active = scope === undefined ? client
          : client.withOptions({ fetch: (url, init) => scope.fetch(url, { ...init, signal: scope.signal }), maxRetries: 0, logLevel: "off" });
        const chunks = await active.chat.completions.create(body.data, { signal: scope?.signal ?? request.signal, maxRetries: 0 });
        return readChatStream(endpoint.name, chunks, stream.text, started, endpoint.thinkTags);
      }, { signal: request.signal, what: endpoint.name, model: request.model, notice: stream.notice, ...(limits.backoffMs !== null ? { backoffMs: limits.backoffMs } : {}) }));
    },
    get: (path, query, signal) => client.get<unknown>(path, { ...(query !== null ? { query } : {}), signal }),
  };
}

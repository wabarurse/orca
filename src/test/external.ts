import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, paths, saveConfig } from "../config";
import { pluginHash } from "../core/plugins/loader";
import type { Provider } from "../api";
import { chatClient } from "../api/chat-completions";
import type { ModelRoute } from "../api/model";
import { wireRequest } from "../core/providers";
export type FakeExternalModel = { id: string; extra: Record<string, unknown> };
export type FakeReply = { kind: "stream"; chunks: unknown[] } | { kind: "status"; status: number; body: unknown } | { kind: "stall"; chunks: unknown[] };
export type FakeExternal = { url: string; requests: { method: string; path: string; authorization: string | null; body: unknown }[]; stop: () => Promise<void> };
export type FakeExternalOptions = { key: string | null; props: unknown; replies: FakeReply[] };

const event = (chunk: unknown): string => `data: ${JSON.stringify(chunk)}\n\n`;
const encoder = new TextEncoder();

function answer(reply: FakeReply | undefined): Response {
  if (reply === undefined) return Response.json({ error: { message: "no reply scripted" } }, { status: 500 });
  switch (reply.kind) {
    case "status": return Response.json(reply.body, { status: reply.status });
    case "stream": return new Response(`${reply.chunks.map(event).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    case "stall": return new Response(new ReadableStream<Uint8Array>({
      start(controller) { for (const chunk of reply.chunks) controller.enqueue(encoder.encode(event(chunk))); },
    }), { headers: { "content-type": "text/event-stream" } });
  }
}

export const textReply = (text: string): FakeReply => ({ kind: "stream", chunks: [
  { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  { choices: [], usage: { prompt_tokens: 50, completion_tokens: 3 } },
] });

export function fakeExternal(models: FakeExternalModel[], options: FakeExternalOptions): FakeExternal {
  const requests: FakeExternal["requests"] = [];
  let chats = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const authorization = request.headers.get("authorization");
      const body: unknown = request.method === "POST" ? await request.json().catch((): unknown => null) : null;
      requests.push({ method: request.method, path, authorization, body });
      if (options.key !== null && authorization !== `Bearer ${options.key}`) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (path === "/v1/models") return Response.json({ object: "list", data: models.map(model => ({ id: model.id, object: "model", owned_by: "me", ...model.extra })) });
      if (path === "/props" && options.props !== null) return Response.json(options.props);
      if (path === "/v1/chat/completions") return answer(options.replies[Math.min(chats++, options.replies.length - 1)]);
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${String(server.port)}`, requests, stop: () => server.stop(true) };
}

export const SERVER_ROUTE: ModelRoute = { name: "external", label: "external", prefix: "external:", namespaced: false, suffixes: [], tag: null,
  effort: false, fast: false, summaryEffort: "low", summaryRoom: "window", slowMs: 1_800_000 };

export function serverProvider(url: string): Provider {
  const client = chatClient({
    name: "external", account: "external:test", baseURL: url, apiKey: "external", wireModel: model => model.replace(/^external:/, ""), thinkTags: true, maxTokens: () => null,
    extraBody: request => ({
      cache_prompt: true,
      ...(request.format === null ? {} : { response_format: { type: "json_schema", json_schema: { name: request.format.name, strict: true, schema: request.format.schema } } }),
      ...(request.settings?.effort === undefined ? {} : { chat_template_kwargs: { reasoning_effort: request.settings.effort } }),
    }),
  }, { idleMs: null, totalMs: null, backoffMs: [] });
  return {
    name: "external", account: "external:test",
    complete: request => client.complete({ ...wireRequest(request, "test"), signal: request.signal ?? new AbortController().signal },
      { text: request.onText, token: () => undefined, notice: text => { request.onNotice?.(text); }, retry: () => undefined }),
    models: async () => [],
  };
}

export async function installExampleHost(): Promise<void> {
  const dest = join(paths.plugins, "example-host");
  mkdirSync(paths.plugins, { recursive: true });
  cpSync(join(import.meta.dir, "plugins", "example-host"), dest, { recursive: true });
  const config = await loadConfig();
  await saveConfig({ plugins: [...new Set([...config.plugins, "example-host"])], approved: [...config.approved.filter(pin => !pin.startsWith("example-host@")), `example-host@${await pluginHash(dest)}`] });
}

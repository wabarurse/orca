import { z } from "zod";

export type FakeModel = { name: string; capabilities: string[] | null; numCtx: number | null; maximum: number; loaded: number | null };
export type FakeOllama = { url: string; requests: { method: string; path: string; body: unknown }[]; stop: () => Promise<void> };

const showBody = z.object({ model: z.string() });

const sse = (chunks: unknown[]): Response => new Response(
  `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } });

export const ollamaToolReply = (name: string, args: string): unknown[] => [
  { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: args } }] }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  { choices: [], usage: { prompt_tokens: 120, completion_tokens: 8 } },
];

export function fakeOllama(models: FakeModel[], reply: unknown[]): FakeOllama {
  const requests: FakeOllama["requests"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body: unknown = request.method === "POST" ? await request.json().catch((): unknown => null) : null;
      requests.push({ method: request.method, path, body });
      if (path === "/api/tags") return Response.json({ models: models.map(model => ({ name: model.name, model: model.name, size: 1 })) });
      if (path === "/api/ps") return Response.json({ models: models.flatMap(model => model.loaded === null ? [] : [{ name: model.name, model: model.name, context_length: model.loaded }]) });
      if (path === "/api/show") {
        const asked = showBody.safeParse(body);
        const model = models.find(entry => asked.success && entry.name === asked.data.model);
        if (model === undefined) return Response.json({ error: "model not found" }, { status: 404 });
        return Response.json({
          ...(model.capabilities === null ? {} : { capabilities: model.capabilities }),
          parameters: model.numCtx === null ? "temperature 0.7" : `temperature 0.7\nnum_ctx ${String(model.numCtx)}`,
          model_info: { "general.architecture": "llama", "llama.context_length": model.maximum },
        });
      }
      if (path === "/v1/chat/completions") return sse(reply);
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${String(server.port)}`, requests, stop: () => server.stop(true) };
}

export async function closedPort(): Promise<string> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const url = `http://127.0.0.1:${String(server.port)}`;
  await server.stop(true);
  return url;
}

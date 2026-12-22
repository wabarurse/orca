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

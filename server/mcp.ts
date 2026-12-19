import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseJson } from "../src/config/result";
import type { Db } from "./db";
import { readBounded } from "./limits";
import type { Grant } from "./oauth";
import { callTool, TOOLS } from "./tools";

export const MCP_BODY_MAX = 10 * 1024 * 1024;

function mcpServer(sql: Db, grant: Grant): Server {
  const server = new Server({ name: "orca-bubbles", version: "1.0.0" }, { capabilities: { tools: {} },
    instructions: "orca bubbles: shared memory, notebook and behavior lines of the user's orca projects. Without a bubble argument every tool uses misc." });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const done = await callTool({ sql, author: grant.clientName }, request.params.name, request.params.arguments ?? {});
    return { content: [{ type: "text", text: done.ok ? done.data : done.error }], isError: !done.ok };
  });
  return server;
}

const jsonRpcError = (status: number, message: string): Response => Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });

export async function mcpRoute(sql: Db, grant: Grant, req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const text = await readBounded(req, MCP_BODY_MAX);
  if (!text.ok) return jsonRpcError(text.error.status, text.error.error);
  const body = parseJson(text.data);
  if (!body.ok) return jsonRpcError(400, "the body is not JSON");
  const server = mcpServer(sql, grant);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req, { parsedBody: body.data });
  } finally {
    await server.close();
  }
}

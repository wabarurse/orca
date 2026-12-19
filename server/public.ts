import type { Db } from "./db";
import { publicAddress } from "./limits";
import { mcpRoute } from "./mcp";
import {
  allowed, authorizeRoute, authServerMetadata, bearerGrant, registerClient, resourceMetadata, revokeRoute, tokenRoute, type Limits, type McpConfig,
} from "./oauth";

const notFound = (): Response => Response.json({ error: "no such route" }, { status: 404 });
const tooMany = (): Response => Response.json({ error: "too_many_requests", error_description: "slow down and try again in a few minutes" }, { status: 429 });

export function withoutTailscale(req: Request): Request {
  const headers = new Headers();
  for (const [name, value] of req.headers) if (!name.toLowerCase().startsWith("tailscale-")) headers.set(name, value);
  return new Request(req, { headers });
}

function unauthorized(config: McpConfig, given: boolean): Response {
  const meta = `${config.publicUrl}/.well-known/oauth-protected-resource`;
  const challenge = `Bearer resource_metadata="${meta}", scope="bubbles"${given ? ', error="invalid_token", error_description="unknown, expired or revoked token"' : ""}`;
  return Response.json({ error: given ? "invalid_token" : "unauthorized" }, { status: 401, headers: { "www-authenticate": challenge } });
}

type PublicRoute = { limit: "register" | "authorize" | "token" | null; run: (sql: Db, config: McpConfig, req: Request, limits: Limits) => Promise<Response> | Response };

const authMeta: PublicRoute = { limit: null, run: (_sql, config) => authServerMetadata(config) };
const resourceMeta: PublicRoute = { limit: null, run: (_sql, config) => resourceMetadata(config) };
const ROUTES = new Map<string, PublicRoute>([
  ["GET /.well-known/oauth-authorization-server", authMeta], ["GET /.well-known/oauth-authorization-server/mcp", authMeta],
  ["GET /.well-known/oauth-protected-resource", resourceMeta], ["GET /.well-known/oauth-protected-resource/mcp", resourceMeta],
  ["POST /register", { limit: "register", run: (sql, _config, req) => registerClient(sql, req) }],
  ["GET /authorize", { limit: "authorize", run: authorizeRoute }],
  ["POST /token", { limit: "token", run: (sql, _config, req, limits) => tokenRoute(sql, req, limits.tokenClient) }],
  ["POST /revoke", { limit: "token", run: (sql, _config, req) => revokeRoute(sql, req) }],
]);

async function mcpCall(sql: Db, config: McpConfig, req: Request, limits: Limits, address: string): Promise<Response> {
  const given = /^Bearer \S+$/i.test(req.headers.get("authorization") ?? "");
  if (given && limits.mcpRefused.full(address)) return tooMany();
  const grant = given ? await bearerGrant(sql, req) : null;
  if (grant === null) {
    if (given) limits.mcpRefused.allow(address);
    return unauthorized(config, given);
  }
  return limits.mcpClient.allow(grant.clientId) ? mcpRoute(sql, grant, req) : tooMany();
}

export function publicHandler(sql: Db, config: McpConfig, limits: Limits): (raw: Request, peer: string) => Promise<Response> {
  return async (raw, peer) => {
    const req = withoutTailscale(raw), trimmed = new URL(req.url).pathname.replace(/\/+$/, ""), path = trimmed === "" ? "/" : trimmed;
    if (path === "/mcp") return mcpCall(sql, config, req, limits, publicAddress(req, peer));
    const route = ROUTES.get(`${req.method} ${path}`);
    if (route === undefined) return notFound();
    if (route.limit !== null && !allowed(limits[route.limit], publicAddress(req, peer))) return tooMany();
    return route.run(sql, config, req, limits);
  };
}

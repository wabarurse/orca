import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { memoryNodes, MISC, miscBubble, pageIndex, pageContent, readBubble } from "../src/core/bubbles";
import { MISC_ID, tokenProof, tokenSha256 } from "../src/core/sync/items";
import { setup, silent, syncAll } from "../src/core/sync/client";
import type { BlobStore } from "./blobs";
import { setBehavior } from "../src/core/bubbles/behavior";
import { migrate } from "./db";
import { handler, mcpOverrides } from "./main";
import { oauthLimits, type McpConfig } from "./oauth";
import { publicOrigin, tailnetOrigin, type Tailnet } from "./origins";
import { publicHandler } from "./public";

const PUBLIC = "https://bubbles.example.com", TAILNET = "https://box.tailnet.ts.net:8787";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const blobs: BlobStore = { put: async () => { throw new Error("unused"); }, stream: () => new ReadableStream(), remove: async () => undefined };

let pg: PGlite, socket: PGLiteSocketServer, sql: SQL, config: McpConfig;
let tailnet: (req: Request, peer: string) => Promise<Response>;
let pub: (req: Request, peer: string) => Promise<Response>;

beforeAll(async () => {
  pg = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pg, port: 0, host: "127.0.0.1" });
  await socket.start();
  const port = Number(socket.getServerConn().split(":").at(-1));
  sql = new SQL({ url: `postgres://postgres@127.0.0.1:${port}/postgres`, max: 1 });
  await migrate(sql);
  config = { publicUrl: null, tailnet: tailnetOrigin(sql, null) };
  tailnet = handler(sql, blobs, 1024 * 1024, config, oauthLimits());
  pub = publicHandler(sql, config, oauthLimits());
});

afterAll(async () => {
  await sql.close();
  await socket.stop();
  await pg.close();
});

let peer = 1;
const withHeaders = (init: RequestInit, defaults: Record<string, string>): RequestInit => {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(defaults)) if (!headers.has(name)) headers.set(name, value);
  return { ...init, headers };
};
const viaTraefik = { "x-forwarded-host": "bubbles.example.com", "x-forwarded-proto": "http" };
const viaServe = { host: "box.tailnet.ts.net:8787", "x-forwarded-host": "box.tailnet.ts.net:8787", "x-forwarded-proto": "https" };
const publicCall = (path: string, init: RequestInit = {}): Promise<Response> => pub(new Request(`http://orca-sync:8788${path}`, withHeaders(init, viaTraefik)), `203.0.113.${peer}`);
const tailnetCall = (path: string, init: RequestInit = {}): Promise<Response> => tailnet(new Request(`http://127.0.0.1:8787${path}`, withHeaders(init, viaServe)), "127.0.0.1");
const form = (body: Record<string, string>): RequestInit => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });

const Registered = z.object({ client_id: z.string(), client_secret: z.string().nullable().default(null) });
const Tokens = z.object({ access_token: z.string(), refresh_token: z.string(), expires_in: z.number(), token_type: z.literal("Bearer") });

async function registerApp(name = "Claude", method: string | null = null): Promise<{ id: string; secret: string | null }> {
  peer++;
  const res = await publicCall("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: name, ...(method === null ? {} : { token_endpoint_auth_method: method }) }) });
  expect(res.status).toBe(201);
  const body = Registered.parse(await res.json());
  return { id: body.client_id, secret: body.client_secret };
}

const pkce = (): { verifier: string; challenge: string } => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function approveUrl(client: string, challenge: string): Promise<string> {
  const query = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-1", resource: `${PUBLIC}/mcp` });
  const res = await publicCall(`/authorize?${query.toString()}`);
  expect(res.status).toBe(302);
  const location = res.headers.get("location") ?? "";
  expect(location.startsWith(`${TAILNET}/mcp-auth/approve?`)).toBe(true);
  expect([...new URL(location).searchParams.keys()]).toEqual(["request"]);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return location;
}

async function approve(location: string, decision = "allow"): Promise<URL> {
  const url = new URL(location);
  const page = await tailnetCall(`${url.pathname}${url.search}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "", nonce = /name="form" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const done = await tailnetCall("/mcp-auth/approve", { ...form({ request, form: nonce, decision }), headers: { "content-type": "application/x-www-form-urlencoded", origin: TAILNET } });
  expect(done.status).toBe(303);
  const back = new URL(done.headers.get("location") ?? "");
  expect(back.searchParams.get("iss")).toBe(PUBLIC);
  return back;
}

async function connect(name = "Claude"): Promise<{ client: string; tokens: z.infer<typeof Tokens> }> {
  const app = await registerApp(name), { verifier, challenge } = pkce();
  const back = await approve(await approveUrl(app.id, challenge));
  expect(back.searchParams.get("state")).toBe("st-1");
  const res = await publicCall("/token", form({ grant_type: "authorization_code", code: back.searchParams.get("code") ?? "", redirect_uri: REDIRECT, client_id: app.id, code_verifier: verifier }));
  expect(res.status).toBe(200);
  return { client: app.id, tokens: Tokens.parse(await res.json()) };
}

let rpcId = 0;
async function mcp(token: string, method: string, params: object): Promise<Response> {
  return publicCall("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
}
const ToolReply = z.object({ result: z.object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })), isError: z.boolean().default(false) }) });
async function tool(token: string, name: string, args: object): Promise<{ text: string; error: boolean }> {
  const res = await mcp(token, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const reply = ToolReply.parse(await res.json());
  return { text: reply.result.content.map(c => c.text).join("\n"), error: reply.result.isError };
}

describe("the bubbles MCP connector: OAuth", () => {
  test("before any device synced, authorize says to run orca sync first; a request through tailscale serve teaches the tailnet address", async () => {
    const app = await registerApp(), { challenge } = pkce();
    const query = new URLSearchParams({ response_type: "code", client_id: app.id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" });
    const early = await publicCall(`/authorize?${query.toString()}`);
    expect([early.status, early.headers.get("location")]).toEqual([503, null]);
    expect(await early.text()).toContain("orca sync");
    expect((await tailnetCall("/v1/health", { headers: { host: "orca-sync:8787", "x-forwarded-host": "orca-sync:8787" } })).status).toBe(200);
    expect(await config.tailnet.known()).toBeNull();
    expect((await tailnetCall("/v1/health")).status).toBe(200);
    expect(await config.tailnet.known()).toBe(TAILNET);
    await Bun.sleep(50);
    expect(await tailnetOrigin(sql, null).known()).toBe(TAILNET);
    expect(await tailnetOrigin(sql, "https://set.example.ts.net").known()).toBe("https://set.example.ts.net");
  });

  test("the public address comes from the forwarded host (always https off loopback), the same for every route of that host", async () => {
    const meta = z.object({ issuer: z.string(), authorization_endpoint: z.string(), registration_endpoint: z.string(), code_challenge_methods_supported: z.array(z.string()) }).parse(await (await publicCall("/.well-known/oauth-authorization-server")).json());
    expect(meta).toEqual({ issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/authorize`, registration_endpoint: `${PUBLIC}/register`, code_challenge_methods_supported: ["S256"] });
    const resource = z.object({ resource: z.string(), authorization_servers: z.array(z.string()) }).parse(await (await publicCall("/.well-known/oauth-protected-resource/mcp")).json());
    expect(resource).toEqual({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const none = await publicCall("/mcp", { method: "POST", body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`);
    const other = z.object({ issuer: z.string() }).parse(await (await publicCall("/.well-known/oauth-authorization-server", { headers: { "x-forwarded-host": "Other.Example.com" } })).json());
    expect(other.issuer).toBe("https://other.example.com");
    const at = (headers: Record<string, string>, override: string | null = null): string | null => publicOrigin(new Request("http://orca-sync:8788/x", { headers }), override);
    expect(at({ host: "bubbles.example.com" })).toBe(PUBLIC);
    expect(at({ host: "bubbles.example.com:443", "x-forwarded-proto": "http" })).toBe(PUBLIC);
    expect(at({ host: "127.0.0.1:8788" })).toBe("http://127.0.0.1:8788");
    expect(at({ host: "evil.example/x" })).toBeNull();
    expect(at({ host: "bubbles.example.com" }, "https://fixed.example.com")).toBe("https://fixed.example.com");
    expect((await publicCall("/.well-known/oauth-authorization-server", { headers: { "x-forwarded-host": "a b" } })).status).toBe(400);
    expect(mcpOverrides({ MCP_PUBLIC_URL: null, MCP_TAILNET_URL: null })).toEqual({ ok: true, data: { publicUrl: null, tailnetUrl: null } });
    expect(mcpOverrides({ MCP_PUBLIC_URL: "http://bubbles.example.com", MCP_TAILNET_URL: null }).ok).toBe(false);
    expect(mcpOverrides({ MCP_PUBLIC_URL: "https://bubbles.example.com/", MCP_TAILNET_URL: TAILNET })).toEqual({ ok: true, data: { publicUrl: PUBLIC, tailnetUrl: TAILNET } });
  });

  test("the public port serves only the connector routes and ignores Tailscale headers", async () => {
    const device = z.object({ device: z.string(), token: z.string() }).parse(await (await tailnetCall("/v1/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "proof" }) })).json());
    const nonce = "ab".repeat(32), ask = (body: object): Promise<Response> => tailnetCall("/v1/proof", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await (await ask({ device: device.device, nonce })).json()).toEqual({ proof: tokenProof(tokenSha256(device.token), nonce) });
    expect((await ask({ device: "d-ffffffff", nonce })).status).toBe(404);
    expect((await ask({ device: device.device, nonce: "short" })).status).toBe(400);
    const login = { "tailscale-user-login": "me@github" };
    for (const path of ["/v1/health", "/v1/proof", "/v1/bubbles", "/mcp-auth/approve", "/v1/apps", "/"]) expect((await publicCall(path, { headers: login })).status).toBe(404);
    const app = await registerApp(), { challenge } = pkce();
    const location = new URL(await approveUrl(app.id, challenge));
    const viaPublic = await publicCall(`/mcp-auth/approve${location.search}`, { headers: login });
    expect(viaPublic.status).toBe(404);
  });

  test("approving needs no login but only answers through the tailnet address, from its own page, for a request /authorize made", async () => {
    const app = await registerApp(), { challenge } = pkce();
    const url = new URL(await approveUrl(app.id, challenge)), path = `${url.pathname}${url.search}`;
    const container = { host: "orca-sync:8787", "x-forwarded-host": "orca-sync:8787" };
    expect((await tailnetCall(path, { headers: container })).status).toBe(403);
    expect((await tailnetCall("/mcp-auth/approve?request=made-up")).status).toBe(400);
    const page = await tailnetCall(path);
    expect([page.status, page.headers.get("cache-control")]).toEqual([200, "no-store"]);
    const html = await page.text();
    const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "", nonce = /name="form" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const send = (decision: string, headers: Record<string, string>, token = nonce): Promise<Response> => tailnetCall("/mcp-auth/approve", { ...form({ request, form: token, decision }), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
    const fromContainer = await send("allow", { ...container, origin: TAILNET });
    expect([fromContainer.status, fromContainer.headers.get("location")]).toEqual([403, null]);
    const crossSite = await send("allow", { origin: "https://evil.example" });
    expect([crossSite.status, crossSite.headers.get("location")]).toEqual([403, null]);
    for (const origin of ["https://box.tailnet.ts.net.evil.example", "http://box.tailnet.ts.net:8787", "https://other.tailnet.ts.net:8787", "not a url"]) expect((await send("allow", { origin })).status).toBe(403);
    expect((await send("allow", { origin: TAILNET }, "guessed")).status).toBe(400);
    const denied = await send("deny", {});
    expect(denied.headers.get("cache-control")).toBe("no-store");
    const back = new URL(denied.headers.get("location") ?? "");
    expect([back.searchParams.get("error"), back.searchParams.get("iss")]).toEqual(["access_denied", PUBLIC]);
    expect((await send("allow", { origin: TAILNET })).status).toBe(400);
  });

  test("a real browser's allow goes through: Origin null (no-referrer) or a port serve dropped from Host", async () => {
    expect((await tailnetCall("/mcp-auth/approve?request=x")).headers.get("referrer-policy")).toBe("same-origin");
    const submit = async (origin: string, headers: Record<string, string>, pinned: Tailnet | null = null): Promise<Response> => {
      const app = await registerApp(), { challenge } = pkce();
      const url = new URL(await approveUrl(app.id, challenge)), saved = config.tailnet;
      if (pinned !== null) config.tailnet = pinned;
      try {
        const html = await (await tailnetCall(`${url.pathname}${url.search}`, { headers })).text();
        const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "", nonce = /name="form" value="([^"]+)"/.exec(html)?.[1] ?? "";
        return await tailnetCall("/mcp-auth/approve", { ...form({ request, form: nonce, decision: "allow" }), headers: { "content-type": "application/x-www-form-urlencoded", origin, ...headers } });
      } finally {
        config.tailnet = saved;
      }
    };
    const code = (res: Response): [number, boolean] => [res.status, new URL(res.headers.get("location") ?? "https://x.invalid").searchParams.has("code")];
    expect(code(await submit("null", {}))).toEqual([303, true]);
    const portless = { host: "box.tailnet.ts.net", "x-forwarded-host": "box.tailnet.ts.net" }, noPort = tailnetOrigin(sql, "https://box.tailnet.ts.net");
    expect(code(await submit(TAILNET, portless, noPort))).toEqual([303, true]);
    expect(code(await submit("https://box.tailnet.ts.net", {}))).toEqual([303, true]);
    expect(code(await submit("https://evil.example", portless, noPort))).toEqual([403, false]);
  });

  test("a hand-built approve link cannot pick the issuer: only what /authorize stored counts, and iss is the origin /authorize saw", async () => {
    const app = await registerApp(), { verifier, challenge } = pkce();
    const forged = new URLSearchParams({ response_type: "code", client_id: app.id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource: "https://attacker.example/mcp", orca_issuer: "https://attacker.example" });
    const direct = await tailnetCall(`/mcp-auth/approve?${forged.toString()}`);
    expect(direct.status).toBe(400);
    expect(await direct.text()).not.toContain('name="form"');
    const viaAuthorize = await publicCall(`/authorize?${forged.toString()}`);
    expect([viaAuthorize.status, viaAuthorize.headers.get("location")]).toEqual([400, null]);
    forged.delete("resource");
    const other = await publicCall(`/authorize?${forged.toString()}`, { headers: { "x-forwarded-host": "other.example.com" } });
    expect(other.status).toBe(302);
    const location = new URL(other.headers.get("location") ?? "");
    location.searchParams.set("orca_issuer", "https://attacker.example");
    location.searchParams.set("redirect_uri", "https://attacker.example/cb");
    const page = await tailnetCall(`${location.pathname}${location.search}`);
    const html = await page.text();
    expect(html).toContain("claude.ai");
    const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "", nonce = /name="form" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const done = await tailnetCall("/mcp-auth/approve", { ...form({ request, form: nonce, decision: "allow", iss: "https://attacker.example" }), headers: { "content-type": "application/x-www-form-urlencoded", origin: TAILNET } });
    const back = new URL(done.headers.get("location") ?? "");
    expect([back.origin + back.pathname, back.searchParams.get("iss"), back.searchParams.get("state")]).toEqual([REDIRECT, "https://other.example.com", "s"]);
    const token = await publicCall("/token", form({ grant_type: "authorization_code", code: back.searchParams.get("code") ?? "", redirect_uri: REDIRECT, client_id: app.id, code_verifier: verifier }));
    expect(token.status).toBe(200);
  });

  test("authorize refuses unknown apps, unregistered redirects and a missing PKCE challenge with a plain 400, never a redirect", async () => {
    const app = await registerApp(), { challenge } = pkce();
    const query = (extra: Record<string, string>): string => `/authorize?${new URLSearchParams({ response_type: "code", client_id: app.id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", ...extra }).toString()}`;
    expect((await publicCall(query({ client_id: "mcp-nope" }))).status).toBe(400);
    expect((await publicCall(query({ redirect_uri: "https://evil.example/cb" }))).status).toBe(400);
    for (const extra of [{ code_challenge_method: "plain" }, { response_type: "token" }, { resource: "https://evil.example/mcp" }]) {
      const refused = await publicCall(query(extra));
      expect([refused.status, refused.headers.get("location")]).toEqual([400, null]);
    }
    const bad = await publicCall("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
    expect(bad.status).toBe(400);
  });

  test("a code works once, within 60 s, for its own app, redirect and PKCE verifier; reuse revokes what it gave", async () => {
    const app = await registerApp(), other = await registerApp("Other");
    const exchange = (code: string, verifier: string, extra: Record<string, string> = {}): Promise<Response> =>
      publicCall("/token", form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: app.id, code_verifier: verifier, ...extra }));
    const fresh = async (): Promise<{ code: string; verifier: string }> => {
      const { verifier, challenge } = pkce();
      return { code: (await approve(await approveUrl(app.id, challenge))).searchParams.get("code") ?? "", verifier };
    };
    const wrongPkce = await fresh();
    expect((await exchange(wrongPkce.code, pkce().verifier)).status).toBe(400);
    const wrongApp = await fresh();
    expect((await exchange(wrongApp.code, wrongApp.verifier, { client_id: other.id })).status).toBe(400);
    const wrongRedirect = await fresh();
    expect((await exchange(wrongRedirect.code, wrongRedirect.verifier, { redirect_uri: "https://claude.ai/other" })).status).toBe(400);
    const late = await fresh();
    await sql`update oauth_codes set expires_at = now() - interval '1 second'`;
    expect((await exchange(late.code, late.verifier)).status).toBe(400);
    const good = await fresh();
    const first = await exchange(good.code, good.verifier);
    expect(first.status).toBe(200);
    const tokens = Tokens.parse(await first.json());
    expect(tokens.expires_in).toBe(3600);
    expect((await mcp(tokens.access_token, "tools/list", {})).status).toBe(200);
    const again = await exchange(good.code, good.verifier);
    expect(z.object({ error: z.string() }).parse(await again.json()).error).toBe("invalid_grant");
    expect((await mcp(tokens.access_token, "tools/list", {})).status).toBe(401);
  });

  test("tokens are stored only as sha256; refresh rotates (a retry within 10 s still works), a later reuse revokes the grant, and expired or revoked tokens get 401", async () => {
    const { client, tokens } = await connect();
    const stored = z.array(z.object({ token_sha256: z.string() })).parse(await sql`select token_sha256 from oauth_tokens where client_id = ${client}`).map(r => r.token_sha256);
    expect(stored).not.toContain(tokens.access_token);
    expect(stored).toContain(createHash("sha256").update(tokens.access_token).digest("hex"));
    const refresh = (token: string): Promise<Response> => publicCall("/token", form({ grant_type: "refresh_token", refresh_token: token, client_id: client }));
    const rotated = Tokens.parse(await (await refresh(tokens.refresh_token)).json());
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(rotated.access_token, "tools/list", {})).status).toBe(200);
    const retry = await refresh(tokens.refresh_token);
    expect(retry.status).toBe(200);
    Tokens.parse(await retry.json());
    await sql`update oauth_tokens set rotated_at = now() - interval '1 minute' where client_id = ${client} and rotated_at is not null`;
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await mcp(rotated.access_token, "tools/list", {})).status).toBe(401);
    expect((await refresh(rotated.refresh_token)).status).toBe(400);

    const second = await connect();
    await sql`update oauth_tokens set expires_at = now() - interval '1 second' where client_id = ${second.client} and kind = 'access'`;
    const expired = await mcp(second.tokens.access_token, "tools/list", {});
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toContain('error="invalid_token"');
    const third = await connect();
    expect((await publicCall("/revoke", form({ token: third.tokens.access_token, client_id: third.client }))).status).toBe(200);
    expect((await mcp(third.tokens.access_token, "tools/list", {})).status).toBe(401);
  });

  test("registering is limited per address", async () => {
    peer = 200;
    const statuses: number[] = [];
    for (let n = 0; n < 11; n++) statuses.push((await publicCall("/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status);
    expect(statuses).toEqual([...Array<number>(10).fill(400), 429]);
  });

  test("an app registered for client_secret_post must send its secret", async () => {
    const app = await registerApp("ChatGPT", "client_secret_post"), { verifier, challenge } = pkce();
    expect(app.secret).not.toBeNull();
    const code = (await approve(await approveUrl(app.id, challenge))).searchParams.get("code") ?? "";
    const base = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: app.id, code_verifier: verifier };
    expect((await publicCall("/token", form({ ...base, client_secret: "wrong" }))).status).toBe(401);
    expect((await publicCall("/token", form({ ...base, client_secret: app.secret ?? "" }))).status).toBe(200);
  });
});

const homes: string[] = [];
let syncUrl = "";
const useHome = (label: string): string => { const home = mkdtempSync(join(tmpdir(), `orca-mcp-${label}-`)); homes.push(home); process.env.ORCA_HOME = home; return home; };

async function toolsOnMisc(): Promise<void> {
    const { tokens } = await connect("Claude");
    const token = tokens.access_token;
    const listed = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) }).parse(await (await mcp(token, "tools/list", {})).json());
    expect(listed.result.tools.map(t => t.name)).toEqual(["bubbles", "memory", "notebook", "behavior"]);
    expect((await tool(token, "bubbles", {})).text).toContain(`${MISC_ID}  misc (default)`);
    const wrote = await tool(token, "memory", { action: "write", node: "decisions/coffee", title: "Coffee", summary: "the user drinks oat flat whites", add: [{ text: "oat milk, no sugar" }] });
    expect(wrote.error).toBe(false);
    const read = await tool(token, "memory", { action: "read", ids: ["decisions/coffee"] });
    expect(read.text).toContain("[0] oat milk, no sugar");
    expect(read.text).toContain("Claude");
    const revision = Number(/\(rev (\d+)\)/.exec(read.text)?.[1] ?? "0");
    expect((await tool(token, "memory", { action: "write", node: "decisions/coffee", retire: [0], add: [{ text: "now black coffee" }] })).error).toBe(true);
    expect((await tool(token, "memory", { action: "write", node: "decisions/coffee", retire: [0], add: [{ text: "now black coffee" }], revision })).error).toBe(false);
    expect((await tool(token, "memory", { action: "search", queries: ["black coffee"] })).text).toContain("decisions/coffee");
    expect((await tool(token, "memory", { action: "list", branch: "decisions" })).text).toBe("- decisions/coffee — the user drinks oat flat whites");
    const saved = await tool(token, "notebook", { action: "put", title: "recipes", summary: "two coffee recipes", content: "one\ntwo\nthree" });
    const page = /saved (page-[a-f0-9]{8})/.exec(saved.text)?.[1] ?? "";
    expect((await tool(token, "notebook", { action: "read", id: page, start_line: 2, lines: 1 })).text).toBe(`${page} "recipes" lines 2-2 of 3 (continue with start_line 3)\ntwo`);
    expect((await tool(token, "notebook", { action: "query", id: page, pattern: "thr" })).text).toContain("3: three");
    expect((await tool(token, "notebook", { action: "query", id: page, pattern: "(a+)+$" })).text).toContain("0 matching lines of 3");
    for (const action of ["save", "forget"]) expect((await tool(token, "behavior", { action, key: "short", text: "keep replies short" })).error).toBe(true);
    expect((await tool(token, "behavior", { action: "list", bubble: "misc" })).text).toBe('{"behavior":[]}');
    expect((await tool(token, "memory", { action: "list", branch: "decisions", bubble: "nope" })).error).toBe(true);
    await sql`insert into bubbles (id) values ('user') on conflict (id) do nothing`;
    expect((await tool(token, "bubbles", {})).text).not.toContain("user");
    expect((await tool(token, "memory", { action: "write", node: "goals/x", title: "x", summary: "x", bubble: "user" })).error).toBe(true);
}

async function appToDevice(): Promise<void> {
    const { tokens } = await connect("Claude");
    const token = tokens.access_token;
    useHome("device");
    const set = await setup(syncUrl, "laptop", false);
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    const report = await syncAll(set.data.settings, 30_000, silent, 10_000);
    expect(report.ok).toBe(true);
    expect((await readBubble(MISC_ID))?.name).toBe(MISC);
    const node = (await memoryNodes(MISC_ID)).find(n => n.id === "decisions/coffee");
    expect(node?.entries.map(e => [e.text, e.retired === null])).toEqual([["oat milk, no sugar", false], ["now black coffee", true]]);
    const pages = await pageIndex(MISC_ID);
    const recipes = pages.ok ? pages.data.find(p => p.title === "recipes") ?? null : null;
    expect(recipes === null ? null : await pageContent(MISC_ID, recipes)).toBe("one\ntwo\nthree");

    const again = await syncAll(set.data.settings, 30_000, silent, 10_000);
    expect(again.ok && again.data.scopes.every(s => s.outcome === "unchanged")).toBe(true);

    const { writeNode } = await import("../src/core/bubbles/nodes");
    expect((await writeNode(MISC_ID, { node: "decisions/tea", title: "Tea", summary: "green tea after 3pm", keywords: null, add: [{ text: "sencha", sources: [] }], retire: [], revision: null }, "orchestrator")).ok).toBe(true);
    expect((await setBehavior({ kind: "bubble", bubble: MISC_ID }, { key: "short", text: "keep replies short", confidence: "explicit", source: "m-1", quote: "short pls", at: "2026-12-19" })).ok).toBe(true);
    expect((await syncAll(set.data.settings, 30_000, silent, 10_000)).ok).toBe(true);
    expect((await tool(token, "memory", { action: "read", ids: ["decisions/tea"] })).text).toContain("[0] sencha");
    expect((await tool(token, "behavior", { action: "list" })).text).toContain('"key":"short","text":"keep replies short"');
}

async function miscAdoption(): Promise<void> {
    const legacy = async (label: string, id: string, fact: string): Promise<string> => {
      const home = useHome(label);
      const { adoptBubble } = await import("../src/core/bubbles");
      const { writeNode } = await import("../src/core/bubbles/nodes");
      const { writeFileAtomic } = await import("../src/core/bubbles/store");
      expect((await adoptBubble(id, "misc")).ok).toBe(true);
      await writeFileAtomic(join(home, "bubbles", "misc.json"), JSON.stringify({ id }));
      expect((await writeNode(id, { node: `decisions/${label}`, title: label, summary: fact, keywords: null, add: [{ text: fact, sources: [] }], retire: [], revision: null }, "orchestrator")).ok).toBe(true);
      return home;
    };
    const homeA = await legacy("a", "bubble-aaaa0001", "fact from a");
    const a = await setup(syncUrl, "home-a", false);
    expect(a.ok).toBe(true);
    const homeB = await legacy("b", "bubble-bbbb0002", "fact from b");
    const b = await setup(syncUrl, "home-b", false);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    process.env.ORCA_HOME = homeA;
    expect((await syncAll(a.data.settings, 30_000, silent, 10_000)).ok).toBe(true);
    expect(await readBubble("bubble-aaaa0001")).toBeNull();
    expect((await miscBubble()).id).toBe(MISC_ID);
    process.env.ORCA_HOME = homeB;
    expect((await syncAll(b.data.settings, 30_000, silent, 10_000)).ok).toBe(true);
    process.env.ORCA_HOME = homeA;
    expect((await syncAll(a.data.settings, 30_000, silent, 10_000)).ok).toBe(true);

    for (const home of [homeA, homeB]) {
      process.env.ORCA_HOME = home;
      const ids = (await memoryNodes(MISC_ID)).map(n => n.id);
      expect(ids).toContain("decisions/a");
      expect(ids).toContain("decisions/b");
      expect(ids).toContain("decisions/coffee");
    }
    const rows = z.array(z.object({ id: z.string(), deleted: z.boolean() })).parse(await sql`select id, deleted_at is not null as deleted from bubbles where id in ('bubble-aaaa0001', 'bubble-bbbb0002') order by id`);
    expect(rows).toEqual([{ id: "bubble-aaaa0001", deleted: true }, { id: "bubble-bbbb0002", deleted: true }]);
    const { token } = { token: (await connect("Gemini")).tokens.access_token };
    const fromApp = await tool(token, "memory", { action: "list", branch: "decisions" });
    expect(fromApp.text).toContain("decisions/a");
    expect(fromApp.text).toContain("decisions/b");
    expect((await tailnetCall(`/v1/bubbles/${MISC_ID}`, { method: "DELETE", headers: { authorization: `Bearer ${a.data.settings.token}` } })).status).toBe(400);
}

async function appsCommand(): Promise<void> {
    const { client, tokens } = await connect("Revoke me");
    useHome("apps");
    const set = await setup(syncUrl, "apps", false);
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    const { connectedApps, revokeConnectedApp } = await import("../src/core/sync/client");
    const apps = await connectedApps(set.data.settings);
    expect(apps.ok && apps.data.some(app => app.id === client && app.name === "Revoke me" && app.lastUsed === null)).toBe(true);
    expect((await revokeConnectedApp(set.data.settings, client))).toEqual({ ok: true, data: true });
    expect((await mcp(tokens.access_token, "tools/list", {})).status).toBe(401);
    const after = await connectedApps(set.data.settings);
    expect(after.ok && after.data.some(app => app.id === client)).toBe(false);
    expect((await tailnetCall("/v1/apps")).status).toBe(401);

    const { addConnectedApp } = await import("../src/core/sync/client");
    const added = await addConnectedApp(set.data.settings, "Gemini", REDIRECT);
    expect(added.ok && added.data.url).toBeNull();
    if (!added.ok) return;
    const { verifier, challenge } = pkce();
    const code = (await approve(await approveUrl(added.data.id, challenge))).searchParams.get("code") ?? "";
    const exchange = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier };
    expect((await publicCall("/token", form({ ...exchange, client_id: added.data.id }))).status).toBe(401);
    const basic = `Basic ${Buffer.from(`${added.data.id}:${added.data.secret}`).toString("base64")}`;
    const ok = await publicCall("/token", { ...form(exchange), headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic } });
    expect(ok.status).toBe(200);
    const lines: string[] = [];
    const { runSync } = await import("../src/cli/sync");
    expect(await runSync(["apps"], text => { lines.push(text); }, text => { lines.push(text); }, async () => false, false, null)).toBe(0);
    expect(lines.join("")).toContain(`${added.data.id}  Gemini`);
    expect(lines.join("")).not.toContain(client);
}

describe("the bubbles MCP connector: tools and orca sync", () => {
  const previous = process.env.ORCA_HOME;
  let server: ReturnType<typeof Bun.serve> | null = null;
  beforeAll(() => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => tailnet(req, srv.requestIP(req)?.address ?? "unknown") });
    syncUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    await server?.stop(true);
    if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  test("tools read and write misc by default and a named bubble when asked", toolsOnMisc);

  test("what an app wrote reaches orca sync on a device, and the device's edits reach the app", appToDevice);

  test("an old per-home misc is adopted as the shared misc on two devices, merged on the server, and its old id retired", miscAdoption);

  test("orca sync apps lists the connected apps and revoking one cuts its tokens off", appsCommand);

});

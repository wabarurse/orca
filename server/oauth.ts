import type { SQL } from "bun";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../src/config/result";
import type { App } from "../src/core/sync/items";
import { limiter, readBounded, type Limiter } from "./limits";
import { tailnetOriginOf, type Tailnet } from "./origins";

export type McpConfig = { publicUrl: string | null; tailnet: Tailnet };
export type Grant = { clientId: string; clientName: string };
type Db = SQL;

export const SCOPE = "bubbles";
export const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 30, CODE_SECONDS = 60, REQUEST_SECONDS = 600, FORM_MAX = 16 * 1024, WINDOW_MS = 10 * 60_000;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/, CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const SECRET_METHODS = new Set(["client_secret_post", "client_secret_basic"]);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const random = (): string => randomBytes(32).toString("base64url");
const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const escape = (text: string): string => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export const resourceUrl = (base: string): string => `${base}/mcp`;

async function rows<T>(schema: z.ZodType<T>, query: Promise<unknown>): Promise<T[]> {
  return z.array(schema).parse(await query);
}

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
const oauthError = (error: string, description: string, status = 400): Response => json({ error, error_description: description }, status);
const text = (body: string, status: number): Response => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

export type Limits = { register: Limiter[]; authorize: Limiter[]; token: Limiter[]; approve: Limiter[]; tokenClient: Limiter; mcpClient: Limiter; mcpRefused: Limiter };
export const oauthLimits = (): Limits => ({
  register: [limiter(10, WINDOW_MS), limiter(40, WINDOW_MS)],
  authorize: [limiter(30, WINDOW_MS), limiter(500, WINDOW_MS)],
  token: [limiter(60, WINDOW_MS), limiter(3000, WINDOW_MS)],
  approve: [limiter(60, WINDOW_MS), limiter(200, WINDOW_MS)],
  tokenClient: limiter(60, WINDOW_MS),
  mcpClient: limiter(1200, WINDOW_MS),
  mcpRefused: limiter(60, WINDOW_MS),
});
export const allowed = (pair: Limiter[], address: string): boolean => pair[0]?.allow(address) === true && pair[1]?.allow("all") === true;

export function authServerMetadata(base: string): Response {
  return json({
    issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, revocation_endpoint: `${base}/revoke`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"], revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
  });
}

export const resourceMetadata = (base: string): Response =>
  json({ resource: resourceUrl(base), authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "orca bubbles" });

const Registration = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().nullable().default(null),
  token_endpoint_auth_method: z.string().nullable().default(null),
});

function redirectProblem(uri: string): string | null {
  if (!URL.canParse(uri)) return `${uri} is not a URL`;
  const url = new URL(uri);
  if (url.hash !== "") return `${uri} has a fragment`;
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return `${uri}: redirect URIs must be https (http only for localhost)`;
}

const cleanName = (name: string | null): string => {
  const clean = (name ?? "").replace(/[\p{C}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  return clean === "" ? "unnamed app" : clean;
};

export async function registerClient(sql: Db, req: Request): Promise<Response> {
  const raw = await readBounded(req, FORM_MAX);
  if (!raw.ok) return oauthError("invalid_client_metadata", raw.error.error, raw.error.status);
  const data = parseJson(raw.data);
  const parsed = Registration.safeParse(data.ok ? data.data : null);
  if (!parsed.success) return oauthError("invalid_client_metadata", "expected JSON with redirect_uris");
  const bad = parsed.data.redirect_uris.map(redirectProblem).find((problem): problem is string => problem !== null);
  if (bad !== undefined) return oauthError("invalid_redirect_uri", bad);
  const method = SECRET_METHODS.has(parsed.data.token_endpoint_auth_method ?? "") ? parsed.data.token_endpoint_auth_method ?? "none" : "none";
  const made = await createClient(sql, parsed.data.client_name, parsed.data.redirect_uris, method !== "none", false);
  return json({
    client_id: made.id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: made.name, redirect_uris: parsed.data.redirect_uris,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: method,
    ...(made.secret === null ? {} : { client_secret: made.secret, client_secret_expires_at: 0 }),
  }, 201);
}

export type Made = { id: string; name: string; secret: string | null };

async function createClient(sql: Db, name: string | null, redirects: readonly string[], withSecret: boolean, manual: boolean): Promise<Made> {
  const id = `mcp-${randomBytes(8).toString("hex")}`, clean = cleanName(name), secret = withSecret ? random() : null;
  await sql`insert into oauth_clients (id, name, redirect_uris, secret_sha256, manual) values (${id}, ${clean}, ${JSON.stringify(redirects)}, ${secret === null ? null : sha256(secret)}, ${manual})`;
  return { id, name: clean, secret };
}

export const AddApp = z.object({ name: z.string().min(1).max(100), redirectUri: z.string().max(2000) });

export async function addApp(sql: Db, input: z.infer<typeof AddApp>): Promise<Result<Made & { secret: string }, string>> {
  const problem = redirectProblem(input.redirectUri);
  if (problem !== null) return fail(problem);
  const made = await createClient(sql, input.name, [input.redirectUri], true, true);
  return made.secret === null ? fail("no secret was made") : ok({ ...made, secret: made.secret });
}

type Client = { id: string; name: string; redirectUris: string[]; secretSha256: string | null };

async function findClient(sql: Db, id: string): Promise<Client | null> {
  const [found] = await rows(z.object({ id: z.string(), name: z.string(), redirect_uris: z.string(), secret_sha256: z.string().nullable() }),
    sql`select id, name, redirect_uris, secret_sha256 from oauth_clients where id = ${id} and revoked_at is null`);
  if (found === undefined) return null;
  const uris = parseJson(found.redirect_uris), list = uris.ok ? z.array(z.string()).safeParse(uris.data) : null;
  return { id: found.id, name: found.name, redirectUris: list !== null && list.success ? list.data : [], secretSha256: found.secret_sha256 };
}

export type AuthRequest = { client: Client; redirectUri: string; challenge: string; state: string };
type Refusal = string;

const withParams = (uri: string, params: Record<string, string>): string => {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value !== "") url.searchParams.set(key, value);
  return url.toString();
};

function resourceOk(base: string, resource: string | null): boolean {
  if (resource === null) return true;
  const trimmed = resource.replace(/\/+$/, "");
  return trimmed === resourceUrl(base) || trimmed === base;
}

export async function checkAuthorize(sql: Db, base: string, params: URLSearchParams): Promise<Result<AuthRequest, Refusal>> {
  const client = await findClient(sql, params.get("client_id") ?? "");
  if (client === null) return fail("unknown app (client_id); add the connector again");
  const given = params.get("redirect_uri");
  const redirectUri = given ?? (client.redirectUris.length === 1 ? client.redirectUris[0] ?? "" : "");
  if (!client.redirectUris.includes(redirectUri)) return fail("redirect_uri is not one this app registered");
  if (params.get("response_type") !== "code") return fail("only response_type=code");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !CHALLENGE.test(challenge)) return fail("PKCE with code_challenge_method=S256 is required");
  if (!resourceOk(base, params.get("resource"))) return fail(`resource must be ${resourceUrl(base)}`);
  return ok({ client, redirectUri, challenge, state: params.get("state") ?? "" });
}

export async function authorizeRoute(sql: Db, base: string, tailnet: Tailnet, req: Request): Promise<Response> {
  const checked = await checkAuthorize(sql, base, new URL(req.url).searchParams);
  if (!checked.ok) return text(checked.error, 400);
  const known = await tailnet.known();
  if (known === null) return page("<p>the approve page isn't reachable yet: the server learns its tailnet address from the first device that syncs. run <code>orca sync</code> on a device on your tailnet, then connect the app again.</p>", 503);
  const { client, redirectUri, challenge, state } = checked.data, id = random();
  await sql`insert into oauth_requests (id_sha256, client_id, redirect_uri, code_challenge, state, issuer, expires_at)
    values (${sha256(id)}, ${client.id}, ${redirectUri}, ${challenge}, ${state}, ${base}, now() + ${`${REQUEST_SECONDS} seconds`}::interval)`;
  return redirect(`${known}/mcp-auth/approve?request=${id}`, 302);
}

const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "referrer-policy": "same-origin", ...NO_STORE };
const page = (body: string, status = 200): Response => new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>orca bubbles</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#222}button{font:inherit;padding:.5rem 1.2rem;margin-right:.5rem;border-radius:.4rem;border:1px solid #888;background:#fff}button.allow{background:#222;color:#fff}code{background:#eee;padding:0 .2rem}.warn{background:#fee;border:1px solid #c33;padding:.5rem;border-radius:.4rem}</style></head><body>${body}</body></html>`, { status, headers: PAGE_HEADERS });

const KNOWN_HOSTS = new Set(["claude.ai", "chatgpt.com", "chat.openai.com", "gemini.google.com", "vertexaisearch.cloud.google.com"]);

async function onTailnet(req: Request, tailnet: Tailnet): Promise<string | null> {
  const known = await tailnet.known(), own = tailnetOriginOf(req);
  return known !== null && own === known ? known : null;
}

function fromOwnPage(origin: string | null, own: string): boolean {
  if (origin === null || origin === "null") return true;
  if (!URL.canParse(origin)) return false;
  const sent = new URL(origin), mine = new URL(own);
  return sent.protocol === "https:" && mine.protocol === "https:" && sent.hostname === mine.hostname && sent.hostname.endsWith(".ts.net");
}

const OFF_TAILNET = "<p>open this page through the server's tailnet address (the one <code>orca sync setup</code> uses).</p>";

const Pending = z.object({ client_id: z.string(), name: z.string(), redirect_uri: z.string() });
const GONE = "<p>this request expired, was already answered or never existed; start again from the app.</p>";

export async function approvePage(sql: Db, tailnet: Tailnet, req: Request): Promise<Response> {
  if (await onTailnet(req, tailnet) === null) return page(OFF_TAILNET, 403);
  const request = new URL(req.url).searchParams.get("request") ?? "", nonce = random();
  const [found] = await rows(Pending, sql`update oauth_requests r set form_sha256 = ${sha256(nonce)} from oauth_clients c
    where r.id_sha256 = ${sha256(request)} and r.expires_at > now() and c.id = r.client_id and c.revoked_at is null
    returning r.client_id, c.name, r.redirect_uri`);
  if (found === undefined) return page(GONE, 400);
  const host = new URL(found.redirect_uri).host, known = KNOWN_HOSTS.has(host);
  return page(`<h2>connect an app that signs in through <code>${escape(host)}</code>?</h2>
${known ? "" : `<p class="warn">heads up: ${escape(host)} is not claude.ai, chatgpt.com or gemini.google.com. only allow it if you just added it yourself.</p>`}
<p>it calls itself <b>${escape(found.name)}</b> (any app can pick that name). it gets to read and write your bubbles' memory and notebook, and read their behavior lines, until you revoke it with <code>orca sync apps revoke ${escape(found.client_id)}</code>.</p>
<form method="post"><input type="hidden" name="request" value="${escape(request)}"><input type="hidden" name="form" value="${nonce}"><button class="allow" name="decision" value="allow">allow</button><button name="decision" value="deny">deny</button></form>`);
}

const ApproveForm = z.object({ request: z.string().min(1).max(200), form: z.string().min(1).max(200), decision: z.enum(["allow", "deny"]) });

export async function approveSubmit(sql: Db, tailnet: Tailnet, req: Request): Promise<Response> {
  const own = await onTailnet(req, tailnet);
  if (own === null) return page(OFF_TAILNET, 403);
  if (!fromOwnPage(req.headers.get("origin"), own)) return page("<p>this form must be sent from its own page.</p>", 403);
  const raw = await readBounded(req, FORM_MAX);
  const form = raw.ok ? ApproveForm.safeParse(Object.fromEntries(new URLSearchParams(raw.data))) : null;
  if (form === null || !form.success) return page("<p>unexpected form.</p>", 400);
  const [found] = await rows(z.object({ client_id: z.string(), redirect_uri: z.string(), code_challenge: z.string(), state: z.string(), issuer: z.string() }),
    sql`delete from oauth_requests where id_sha256 = ${sha256(form.data.request)} and form_sha256 = ${sha256(form.data.form)} and expires_at > now() returning client_id, redirect_uri, code_challenge, state, issuer`);
  if (found === undefined) return page(GONE, 400);
  if (form.data.decision === "deny") return redirect(withParams(found.redirect_uri, { error: "access_denied", error_description: "the owner said no", state: found.state, iss: found.issuer }));
  const code = random(), grant = `g-${randomBytes(8).toString("hex")}`;
  await sql.begin(async tx => {
    await tx`insert into oauth_codes (code_sha256, client_id, grant_id, redirect_uri, code_challenge, expires_at)
      values (${sha256(code)}, ${found.client_id}, ${grant}, ${found.redirect_uri}, ${found.code_challenge}, now() + ${`${CODE_SECONDS} seconds`}::interval)`;
    await tx`update oauth_clients set approved_at = coalesce(approved_at, now()) where id = ${found.client_id}`;
  });
  return redirect(withParams(found.redirect_uri, { code, state: found.state, iss: found.issuer }));
}

const redirect = (location: string, status = 303): Response => new Response(null, { status, headers: { location, ...NO_STORE } });

type ClientAuth = { id: string; secret: string | null };

function uriPart(text: string): string | null {
  try { return decodeURIComponent(text); } catch { return null; }
}

function clientAuth(req: Request, form: URLSearchParams): ClientAuth | null {
  const basic = /^Basic (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
  if (basic !== null) {
    const pair = Buffer.from(basic, "base64").toString("utf8"), at = pair.indexOf(":");
    if (at < 0) return null;
    const id = uriPart(pair.slice(0, at)), secret = uriPart(pair.slice(at + 1));
    return id === null || secret === null ? null : { id, secret };
  }
  const id = form.get("client_id");
  return id === null ? null : { id, secret: form.get("client_secret") };
}

async function verifiedClient(sql: Db, auth: ClientAuth | null): Promise<Client | null> {
  if (auth === null) return null;
  const client = await findClient(sql, auth.id);
  if (client === null) return null;
  if (client.secretSha256 === null) return client;
  return auth.secret !== null && sameHash(sha256(auth.secret), client.secretSha256) ? client : null;
}

async function revokeGrant(sql: Db, grant: string): Promise<void> {
  await sql`update oauth_tokens set revoked_at = now() where grant_id = ${grant} and revoked_at is null`;
}

async function issue(sql: Db, client: string, grant: string): Promise<Response> {
  const access = random(), refresh = random();
  await sql`insert into oauth_tokens (token_sha256, kind, client_id, grant_id, expires_at) values
    (${sha256(access)}, 'access', ${client}, ${grant}, now() + ${`${ACCESS_SECONDS} seconds`}::interval),
    (${sha256(refresh)}, 'refresh', ${client}, ${grant}, now() + ${`${REFRESH_DAYS} days`}::interval)`;
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: SCOPE });
}

const CodeRow = z.object({ client_id: z.string(), grant_id: z.string(), redirect_uri: z.string(), code_challenge: z.string(), fresh: z.boolean() });

async function codeGrant(sql: Db, client: Client, form: URLSearchParams): Promise<Response> {
  const code = sha256(form.get("code") ?? "");
  const [found] = await rows(CodeRow, sql`update oauth_codes set used_at = now() where code_sha256 = ${code} and used_at is null
    returning client_id, grant_id, redirect_uri, code_challenge, expires_at > now() as fresh`);
  if (found === undefined) {
    const [used] = await rows(z.object({ grant_id: z.string() }), sql`select grant_id from oauth_codes where code_sha256 = ${code}`);
    if (used !== undefined) await revokeGrant(sql, used.grant_id);
    return oauthError("invalid_grant", "unknown or already used code");
  }
  const verifier = form.get("code_verifier") ?? "";
  if (!found.fresh) return oauthError("invalid_grant", "the code expired");
  if (found.client_id !== client.id) return oauthError("invalid_grant", "the code belongs to another app");
  if ((form.get("redirect_uri") ?? found.redirect_uri) !== found.redirect_uri) return oauthError("invalid_grant", "redirect_uri does not match");
  if (!VERIFIER.test(verifier) || !sameHash(challengeOf(verifier), found.code_challenge)) return oauthError("invalid_grant", "PKCE code_verifier does not match");
  return issue(sql, client.id, found.grant_id);
}

const ROTATION_GRACE_SECONDS = 10;

async function refreshGrant(sql: Db, client: Client, form: URLSearchParams): Promise<Response> {
  const token = sha256(form.get("refresh_token") ?? "");
  const [rotated] = await rows(z.object({ grant_id: z.string() }), sql`update oauth_tokens set revoked_at = now(), rotated_at = now()
    where token_sha256 = ${token} and kind = 'refresh' and client_id = ${client.id} and revoked_at is null and expires_at > now() returning grant_id`);
  if (rotated !== undefined) return issue(sql, client.id, rotated.grant_id);
  const [reused] = await rows(z.object({ grant_id: z.string(), recent: z.boolean(), live: z.boolean() }), sql`select grant_id,
      coalesce(rotated_at > now() - ${`${ROTATION_GRACE_SECONDS} seconds`}::interval, false) as recent,
      exists (select 1 from oauth_tokens g where g.grant_id = t.grant_id and g.revoked_at is null and g.expires_at > now()) as live
    from oauth_tokens t where token_sha256 = ${token} and kind = 'refresh' and client_id = ${client.id} and revoked_at is not null`);
  if (reused !== undefined && reused.recent && reused.live) return issue(sql, client.id, reused.grant_id);
  if (reused !== undefined) await revokeGrant(sql, reused.grant_id);
  return oauthError("invalid_grant", "unknown, expired or already used refresh token");
}

async function readForm(req: Request): Promise<URLSearchParams | null> {
  const raw = await readBounded(req, FORM_MAX);
  return raw.ok ? new URLSearchParams(raw.data) : null;
}

export async function tokenRoute(sql: Db, req: Request, perClient: Limiter): Promise<Response> {
  const form = await readForm(req);
  if (form === null) return oauthError("invalid_request", "unreadable form");
  const auth = clientAuth(req, form);
  if (auth !== null && !perClient.allow(auth.id)) return oauthError("slow_down", "too many token requests for this app; wait a few minutes", 429);
  const client = await verifiedClient(sql, auth);
  if (client === null) return oauthError("invalid_client", "unknown app or wrong client secret", 401);
  const grant = form.get("grant_type");
  if (grant === "authorization_code") return codeGrant(sql, client, form);
  if (grant === "refresh_token") return refreshGrant(sql, client, form);
  return oauthError("unsupported_grant_type", "authorization_code or refresh_token");
}

export async function revokeRoute(sql: Db, req: Request): Promise<Response> {
  const form = await readForm(req);
  if (form === null) return oauthError("invalid_request", "unreadable form");
  const client = await verifiedClient(sql, clientAuth(req, form));
  if (client === null) return oauthError("invalid_client", "unknown app or wrong client secret", 401);
  const [found] = await rows(z.object({ kind: z.string(), grant_id: z.string() }),
    sql`update oauth_tokens set revoked_at = coalesce(revoked_at, now()) where token_sha256 = ${sha256(form.get("token") ?? "")} and client_id = ${client.id} returning kind, grant_id`);
  if (found?.kind === "refresh") await revokeGrant(sql, found.grant_id);
  return new Response(null, { status: 200, headers: NO_STORE });
}

export async function bearerGrant(sql: Db, req: Request): Promise<Grant | null> {
  const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
  if (token === null) return null;
  const [found] = await rows(z.object({ client_id: z.string(), name: z.string() }), sql`update oauth_clients c set last_used = now() from oauth_tokens t
    where t.token_sha256 = ${sha256(token)} and t.kind = 'access' and t.revoked_at is null and t.expires_at > now() and t.client_id = c.id and c.revoked_at is null
    returning c.id as client_id, c.name`);
  return found === undefined ? null : { clientId: found.client_id, clientName: found.name };
}

export async function listApps(sql: Db): Promise<App[]> {
  const found = await rows(z.object({ id: z.string(), name: z.string(), created_at: z.coerce.date(), last_used: z.coerce.date().nullable() }),
    sql`select id, name, created_at, last_used from oauth_clients where (approved_at is not null or manual) and revoked_at is null order by created_at`);
  return found.map(row => ({ id: row.id, name: row.name, created: row.created_at.toISOString(), lastUsed: row.last_used === null ? null : row.last_used.toISOString() }));
}

export async function revokeApp(sql: Db, id: string): Promise<boolean> {
  return sql.begin(async tx => {
    const done = await rows(z.object({ id: z.string() }), tx`update oauth_clients set revoked_at = now() where id = ${id} and revoked_at is null returning id`);
    await tx`update oauth_tokens set revoked_at = now() where client_id = ${id} and revoked_at is null`;
    return done.length > 0;
  });
}

export async function cleanupOauth(sql: Db): Promise<void> {
  await sql`delete from oauth_requests where expires_at < now() - interval '1 day'`;
  await sql`delete from oauth_codes where expires_at < now() - interval '1 day'`;
  await sql`delete from oauth_tokens where expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day'`;
  await sql`delete from oauth_clients where (approved_at is null and not manual and created_at < now() - interval '1 day') or revoked_at < now() - interval '30 days'`;
}

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthClientInformationFullSchema, OAuthClientInformationSchema, OAuthTokensSchema, type OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { errorCode, errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { withStorageLock } from "../lock";
import { loginKey, type Server } from "./config";

const CredentialsFile = z.object({
  client: z.union([OAuthClientInformationFullSchema, OAuthClientInformationSchema]).optional(),
  tokens: OAuthTokensSchema.optional(),
  redirect: z.string().optional(),
  clientId: z.string().nullable().default(null),
});
type Credentials = z.infer<typeof CredentialsFile>;
type Target = Pick<Server, "name" | "url" | "oauth">;
const owner = (s: Target): string | null => s.oauth === null ? null : s.oauth.clientId;
const file = (s: Target) => join(paths.runtime, "mcp-auth", `${loginKey(s)}.json`);
async function load(s: Target): Promise<Credentials> {
  const text = await readFile(file(s), "utf8").catch((error: unknown) => { if (errorCode(error) === "ENOENT") return "{}"; throw error; });
  const raw = parseJson(text);
  if (!raw.ok) return { clientId: owner(s) };
  const parsed = CredentialsFile.safeParse(raw.data);
  return parsed.success && parsed.data.clientId === owner(s) ? parsed.data : { clientId: owner(s) };
}
async function save(s: Target, patch: Partial<Credentials>): Promise<void> {
  const target = file(s), dir = join(target, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await withStorageLock(`${target}.lock`, async () => {
    const tmp = `${target}.${crypto.randomUUID()}`;
    try { await writeFile(tmp, JSON.stringify({ ...await load(s), ...patch, clientId: owner(s) }), { mode: 0o600 }); await rename(tmp, target); }
    finally { await unlink(tmp).catch(() => {}); }
  });
}
export async function signedIn(s: Target): Promise<boolean> { return (await load(s)).tokens !== undefined; }
export async function logoutServer(s: Target): Promise<void> { await unlink(file(s)).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; }); }

function registeredClient(s: Target): OAuthClientInformationMixed | undefined {
  if (s.oauth === null) return undefined;
  return s.oauth.clientSecret === null ? { client_id: s.oauth.clientId } : { client_id: s.oauth.clientId, client_secret: s.oauth.clientSecret };
}

export function withoutSecret(s: Target, text: string): string {
  if (s.oauth === null || s.oauth.clientSecret === null) return text;
  const secret = s.oauth.clientSecret;
  const spellings = new Set([secret, encodeURIComponent(secret), new URLSearchParams({ x: secret }).toString().slice(2)]);
  return [...spellings].reduce((masked, spelling) => masked.replaceAll(spelling, "***"), text);
}

const TokenRefusal = z.looseObject({ error: z.string(), error_description: z.string().optional() });
export function authFetch(s: Target, base: FetchLike): FetchLike {
  if (s.oauth === null) return base;
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.ok || !(init?.body instanceof URLSearchParams) || !init.body.has("grant_type")) return response;
    const refusal = TokenRefusal.safeParse(await response.clone().json().catch(() => null));
    if (!refusal.success || "access_token" in refusal.data) return response;
    const why = refusal.data.error_description;
    throw new OAuthError(`the server answered ${refusal.data.error}${why === undefined || why === "" ? "" : `: ${why}`}`);
  };
}

type Interactive = { redirect: string; state: string; show(url: string): void };
type Forgetting = Parameters<NonNullable<OAuthClientProvider["invalidateCredentials"]>>[0];
const CALLBACK = "http://127.0.0.1/callback";
const scopesOf = (s: Target): string[] => s.oauth === null ? [] : s.oauth.scopes;

function clientMetadata(s: Target, redirect: string): OAuthClientProvider["clientMetadata"] {
  const scopes = scopesOf(s);
  const method = s.oauth !== null && s.oauth.clientSecret !== null ? "client_secret_post" : "none";
  return { client_name: "Orca", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: method, ...scopes.length > 0 ? { scope: scopes.join(" ") } : {} };
}
async function knownClient(s: Target, registered: OAuthClientInformationMixed | undefined, interactive: Interactive | undefined): Promise<OAuthClientInformationMixed | undefined> {
  if (registered !== undefined) return registered;
  const saved = await load(s);
  return interactive === undefined || saved.redirect === interactive.redirect ? saved.client : undefined;
}
async function forget(s: Target, registered: OAuthClientInformationMixed | undefined, scope: Forgetting): Promise<void> {
  if (registered === undefined) return save(s, scope === "client" ? { client: undefined } : scope === "tokens" ? { tokens: undefined } : { client: undefined, tokens: undefined });
  if (scope === "tokens" || scope === "all") await save(s, { tokens: undefined });
}

export function oauthProvider(s: Target, interactive?: Interactive): OAuthClientProvider {
  let verifier: string | null = null;
  const registered = registeredClient(s), scopes = scopesOf(s);
  const fixed = interactive === undefined ? CALLBACK : interactive.redirect;
  const redirect = async () => interactive === undefined ? (await load(s)).redirect ?? CALLBACK : interactive.redirect;
  return {
    redirectUrl: fixed,
    clientMetadata: clientMetadata(s, fixed),
    state: () => interactive === undefined ? crypto.randomUUID() : interactive.state,
    clientInformation: () => knownClient(s, registered, interactive),
    saveClientInformation: async client => { if (registered === undefined) await save(s, { client, redirect: await redirect() }); },
    tokens: async () => (await load(s)).tokens,
    saveTokens: async tokens => save(s, { tokens, redirect: await redirect() }),
    redirectToAuthorization: url => {
      if (interactive === undefined) throw new Error(`MCP server ${s.name} needs a sign-in; run: orca mcp login ${s.name}`);
      if (scopes.length > 0) url.searchParams.set("scope", scopes.join(" "));
      interactive.show(url.href);
    },
    saveCodeVerifier: value => { verifier = value; },
    codeVerifier: () => { if (verifier === null) throw new Error("the sign-in expired; start it again"); return verifier; },
    invalidateCredentials: scope => forget(s, registered, scope),
  };
}

function listen(port: number | null, state: string, resolve: (code: string) => void, reject: (error: Error) => void): Result<ReturnType<typeof Bun.serve>> {
  try {
    return ok(Bun.serve({ hostname: "127.0.0.1", port: port ?? 0, fetch(req) {
      const u = new URL(req.url);
      if (u.pathname !== "/callback" || u.searchParams.get("state") !== state) return new Response("Invalid callback", { status: 400 });
      if (u.searchParams.has("error")) { reject(new Error("the sign-in was declined")); return new Response("Sign-in cancelled"); }
      const value = u.searchParams.get("code");
      if (value === null || value === "") return new Response("Missing code", { status: 400 });
      resolve(value); return new Response("Connected. You can return to Orca.", { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
    }}));
  } catch (error) { return fail(`could not listen for the browser's return on port ${port ?? "(any)"}: ${errorMessage(error)}`); }
}

export async function loginServer(s: Server, show: (url: string) => void, signal?: AbortSignal): Promise<Result<null>> {
  const serverUrl = s.url;
  if (serverUrl === undefined || serverUrl === "") return fail(`${s.name} is a local command; only a url server has a sign-in`);
  const abort = signal !== undefined ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000);
  const state = crypto.randomUUID();
  const { promise: code, resolve, reject } = Promise.withResolvers<string>();
  void code.catch(() => {});
  const port = s.oauth === null ? null : s.oauth.callbackPort;
  const listening = listen(port, state, resolve, reject);
  if (!listening.ok) return fail(`${s.name} sign-in failed: ${listening.error}`);
  const server = listening.data;
  const cancelled = () => { reject(abort.reason); };
  abort.addEventListener("abort", cancelled, { once: true });
  try {
    abort.throwIfAborted();
    const provider = oauthProvider(s, { redirect: `http://127.0.0.1:${server.port}/callback`, state, show });
    const fetchFn = authFetch(s, (input, init) => fetch(input, { ...init, signal: init?.signal !== undefined && init.signal !== null ? AbortSignal.any([abort, init.signal]) : abort }));
    if (await auth(provider, { serverUrl, fetchFn }) === "REDIRECT") await auth(provider, { serverUrl, authorizationCode: await code, fetchFn });
    return ok(null);
  } catch (error) {
    return fail(`${s.name} sign-in failed: ${withoutSecret(s, errorMessage(error))}`);
  } finally { abort.removeEventListener("abort", cancelled); void server.stop(true).catch(() => {}); }
}

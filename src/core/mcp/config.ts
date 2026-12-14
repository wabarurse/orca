import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { asRecord, fail, ok, parseJson, paths, type Result } from "../../config";

export type OAuthClient = { clientId: string; clientSecret: string | null; callbackPort: number | null; scopes: string[] };
export type Server = {
  name: string;
  command?: string; args: string[]; env: Record<string, string>;
  url?: string; headers: Record<string, string>;
  oauth: OAuthClient | null;
  timeoutMs: number;
};
export type Entry = { name: string; disabled: boolean; server?: Server; problem?: string };

export const DEFAULT_TIMEOUT_S = 60;
export const EXAMPLE = `{
  "mcpServers": {
  }
}
`;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const KEYS = ["command", "args", "env", "url", "headers", "oauth", "disabled", "timeout", "type"];
const OAUTH_KEYS = ["clientId", "clientSecret", "callbackPort", "scopes"];
const OAUTH_SHAPE = '"oauth": { "clientId": "...", "clientSecret": "${CLIENT_SECRET}" }';
const StringMap = z.record(z.string(), z.string());
const StringList = z.array(z.string());

function expand(text: string, where: string): Result<string> {
  const unset: { first: string | null } = { first: null };
  const out = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => {
    const value = process.env[name];
    if (value === undefined) { unset.first ??= name; return whole; }
    return value;
  });
  return unset.first === null ? ok(out) : fail(`${where} uses \${${unset.first}}, which is not set in the environment orca was started from`);
}
function expandAll(values: Record<string, string>, where: string): Result<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    const expanded = expand(value, `${where}.${key}`);
    if (!expanded.ok) return expanded;
    out[key] = expanded.data;
  }
  return ok(out);
}
function expandList(values: string[], where: string): Result<string[]> {
  const out: string[] = [];
  for (const value of values) {
    const expanded = expand(value, where);
    if (!expanded.ok) return expanded;
    out.push(expanded.data);
  }
  return ok(out);
}

const Port = z.number().int().min(1).max(65535);

function oauthShape(raw: unknown): Result<OAuthClient> {
  const entry = asRecord(raw);
  if (entry === null) return fail(`oauth must look like ${OAUTH_SHAPE}`);
  const unknown = Object.keys(entry).filter(key => !OAUTH_KEYS.includes(key));
  if (unknown.length > 0) return fail(`unknown oauth setting ${unknown.map(key => `"${key}"`).join(", ")}; use ${OAUTH_KEYS.join(", ")}`);
  const { clientId, clientSecret, callbackPort, scopes = [] } = entry;
  const id = z.string().safeParse(clientId), secret = z.string().min(1).safeParse(clientSecret);
  if (!id.success || id.data.trim() === "") return fail("oauth.clientId must be the client ID of the app you registered with the server");
  if (clientSecret !== undefined && !secret.success) return fail('oauth.clientSecret must be a non-empty string such as "${CLIENT_SECRET}"; leave it out for a public client');
  const port = Port.safeParse(callbackPort), list = StringList.safeParse(scopes);
  if (callbackPort !== undefined && !port.success) return fail("oauth.callbackPort must be a port number, 1 to 65535");
  if (!list.success || list.data.some(scope => scope === "" || /\s/.test(scope))) return fail('oauth.scopes must be a list of scope names without spaces: ["channels:read"]');
  return ok({ clientId: id.data, clientSecret: secret.success ? secret.data : null, callbackPort: port.success ? port.data : null, scopes: list.data });
}

function oauthClient(raw: unknown): Result<OAuthClient> {
  const shape = oauthShape(raw);
  if (!shape.ok) return shape;
  const id = expand(shape.data.clientId, "oauth.clientId");
  if (!id.ok) return id;
  if (id.data.trim() === "") return fail("oauth.clientId is empty after ${...} expansion");
  if (shape.data.clientSecret === null) return ok({ ...shape.data, clientId: id.data });
  const secret = expand(shape.data.clientSecret, "oauth.clientSecret");
  if (!secret.ok) return secret;
  if (secret.data === "") return fail("oauth.clientSecret is empty after ${...} expansion");
  return ok({ ...shape.data, clientId: id.data, clientSecret: secret.data });
}

type Shared = { timeoutMs: number; env: Record<string, string>; headers: Record<string, string> };

function checkType(type: unknown, local: boolean): Result<null> {
  if (type === "sse") return fail("the old SSE transport is not supported; use the server's Streamable HTTP url");
  if (type !== undefined && type !== (local ? "stdio" : "http") && type !== "streamable-http") return fail(`type "${String(type)}" does not match this entry; remove it`);
  return ok(null);
}

function shared(entry: Record<string, unknown>): Result<Shared> {
  const unknown = Object.keys(entry).filter(key => !KEYS.includes(key));
  if (unknown.length > 0) return fail(`unknown setting ${unknown.map(key => `"${key}"`).join(", ")}; use ${KEYS.filter(key => key !== "type").join(", ")}`);
  const { command, url, env = {}, headers = {}, timeout = DEFAULT_TIMEOUT_S, type } = entry;
  if ((command === undefined) === (url === undefined)) return fail("needs either a command (a local program) or a url, not both");
  const typed = checkType(type, command !== undefined);
  if (!typed.ok) return typed;
  if (typeof timeout !== "number" || !(timeout >= 1 && timeout <= 600)) return fail("timeout is in seconds, 1 to 600");
  const envMap = StringMap.safeParse(env), headerMap = StringMap.safeParse(headers);
  if (!envMap.success) return fail('env must look like { "NAME": "value" }');
  if (!headerMap.success) return fail('headers must look like { "Name": "value" }');
  return ok({ timeoutMs: Math.round(timeout * 1000), env: envMap.data, headers: headerMap.data });
}

function commandServer(name: string, entry: Record<string, unknown>, common: Shared): Result<Server> {
  const { command, args = [], oauth } = entry;
  if (typeof command !== "string" || command.trim() === "" || /[\x00\r\n]/.test(command)) return fail("command must be the program to run");
  const list = StringList.safeParse(args);
  if (!list.success || list.data.some(arg => arg.includes("\0"))) return fail('args must be a list of strings, one per argument: ["-y", "package"]');
  if (Object.keys(common.headers).length > 0) return fail("headers apply to a url, not a command");
  if (oauth !== undefined) return fail("oauth applies to a url, not a command");
  const expandedArgs = expandList(list.data, "args");
  if (!expandedArgs.ok) return expandedArgs;
  const expandedEnv = expandAll(common.env, "env");
  if (!expandedEnv.ok) return expandedEnv;
  return ok({ name, command, args: expandedArgs.data, env: expandedEnv.data, headers: {}, oauth: null, timeoutMs: common.timeoutMs });
}

function webAddress(url: string): Result<URL> {
  const expanded = expand(url, "url");
  if (!expanded.ok) return expanded;
  if (!URL.canParse(expanded.data)) return fail(`url is not a web address: ${url}`);
  const parsed = new URL(expanded.data);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return fail("url must be https (http is allowed for localhost)");
  if (parsed.username !== "" || parsed.password !== "") return fail('put a token in headers ("Authorization": "Bearer ${TOKEN}"), not in the url');
  return ok(parsed);
}

function signIn(oauth: unknown, headers: Record<string, string>): Result<OAuthClient | null> {
  if (oauth === undefined) return ok(null);
  if (Object.keys(headers).some(header => header.toLowerCase() === "authorization")) return fail("oauth signs in for you; remove the Authorization header, or remove oauth to send your own token");
  return oauthClient(oauth);
}

function urlServer(name: string, entry: Record<string, unknown>, common: Shared): Result<Server> {
  const { url, args = [], oauth } = entry;
  if (typeof url !== "string") return fail("url must be a string");
  if ((Array.isArray(args) && args.length > 0) || Object.keys(common.env).length > 0) return fail("args and env apply to a command, not a url");
  const parsed = webAddress(url);
  if (!parsed.ok) return parsed;
  const expandedHeaders = expandAll(common.headers, "headers");
  if (!expandedHeaders.ok) return expandedHeaders;
  const client = signIn(oauth, expandedHeaders.data);
  if (!client.ok) return client;
  return ok({ name, url: parsed.data.href, args: [], env: {}, headers: expandedHeaders.data, oauth: client.data, timeoutMs: common.timeoutMs });
}

function server(name: string, raw: unknown): Result<Server> {
  const entry = asRecord(raw);
  if (entry === null) return fail("must be an object with a command or a url");
  const common = shared(entry);
  if (!common.ok) return common;
  return entry.command !== undefined ? commandServer(name, entry, common.data) : urlServer(name, entry, common.data);
}

function entry(name: string, value: unknown): Entry {
  const disabling = asRecord(value)?.disabled;
  const disabled = disabling === true;
  if (!NAME.test(name)) return { name, disabled, problem: "a name is letters, digits, - and _ (64 at most)" };
  if (disabling !== undefined && typeof disabling !== "boolean") return { name, disabled, problem: "disabled must be true or false" };
  if (disabled) return { name, disabled };
  const parsed = server(name, value);
  return parsed.ok ? { name, disabled, server: parsed.data } : { name, disabled, problem: parsed.error };
}

export function readServers(): { path: string; entries: Entry[]; problem?: string } {
  const path = paths.mcp;
  if (!existsSync(path)) return { path, entries: [] };
  const raw = parseJson(readFileSync(path, "utf8"));
  if (!raw.ok) return { path, entries: [], problem: `${path} is not valid JSON: ${raw.error}` };
  const servers = asRecord(asRecord(raw.data)?.mcpServers);
  if (servers === null) return { path, entries: [], problem: `${path} needs a top-level "mcpServers" object` };
  return { path, entries: Object.entries(servers).map(([name, value]) => entry(name, value)) };
}

export function usableServer(name: string): Result<Server> {
  const { path, entries, problem } = readServers();
  if (problem !== undefined) return fail(problem);
  const found = entries.find(candidate => candidate.name === name);
  if (found === undefined) return fail(`no MCP server named ${name} in ${path}${entries.length > 0 ? ` (it has: ${entries.map(e => e.name).join(", ")})` : ""}`);
  if (found.disabled) return fail(`MCP server ${name} is disabled in ${path}`);
  if (found.server === undefined) return fail(`MCP server ${name} in ${path}: ${found.problem ?? "unusable"}`);
  return ok(found.server);
}

export const serverKey = (s: Server) => createHash("sha256").update(JSON.stringify([s.name, s.command, s.args, s.env, s.url, s.headers, s.oauth])).digest("hex");
export const loginKey = (s: Pick<Server, "name" | "url">) => createHash("sha256").update(JSON.stringify([s.name, s.url])).digest("hex");

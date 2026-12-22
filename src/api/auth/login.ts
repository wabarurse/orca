import { fail, ok, type Result } from "../../config";
import { importClaudeCode, loginClaude } from "./claude";
import { importCodex, loginCodex } from "./codex";
import { loginOpenRouter } from "./api-keys";
import { parseContext } from "./external";
import { parseProfile, type LoginOptions } from "./oauth";

export const LOGIN_USAGE = "usage: login gemini <name> | login openai|anthropic [name] [--import|--key] | login openrouter [name] [--key] | login ollama [name] [--url <address>] | login external [name] [--url <address>] [--key] [--context <tokens>]";
export const DEFAULT_PROFILE = "default";

type ProfileLogin = { provider: "anthropic" | "openai" | "openrouter"; profile: string; imported: boolean };
export type KeyLogin = { provider: "anthropic" | "openai" | "openrouter"; profile: string; apiKey: true };
export type OllamaLogin = { provider: "ollama"; profile: string; url: string | null };
export type ExternalLogin = { provider: "external"; profile: string; url: string | null; apiKey: boolean; context: number | null };
export type LoginRequest = ProfileLogin | KeyLogin | OllamaLogin | ExternalLogin | { provider: "gemini"; profile: string };

function parseOllamaLogin(args: string[]): Result<OllamaLogin> {
  const [first, ...after] = args;
  const named = first !== undefined && !first.startsWith("--");
  const flags = named ? after : args;
  const profile = parseProfile(named ? first : DEFAULT_PROFILE);
  if (!profile.ok) return profile;
  if (flags.length === 0) return ok({ provider: "ollama", profile: profile.data, url: null });
  const [flag, url, ...rest] = flags;
  if (flag !== "--url" || url === undefined || url.trim() === "" || rest.length > 0) return fail(LOGIN_USAGE);
  return ok({ provider: "ollama", profile: profile.data, url });
}

function parseExternalLogin(args: string[]): Result<ExternalLogin> {
  const [first, ...after] = args;
  const named = first !== undefined && !first.startsWith("--");
  const profile = parseProfile(named ? first : DEFAULT_PROFILE);
  if (!profile.ok) return profile;
  const flags = named ? after : args;
  const given = new Map<string, string>();
  let apiKey = false;
  for (let at = 0; at < flags.length; at++) {
    const flag = flags[at] ?? "";
    if (flag === "--key" && !apiKey) { apiKey = true; continue; }
    const value = flags[at + 1];
    if (!["--url", "--context"].includes(flag) || given.has(flag) || value === undefined || value.trim() === "") return fail(LOGIN_USAGE);
    given.set(flag, value);
    at++;
  }
  const typed = given.get("--context");
  const context = typed === undefined ? ok(null) : parseContext(typed);
  if (!context.ok) return context;
  return ok({ provider: "external", profile: profile.data, url: given.get("--url") ?? null, apiKey, context: context.data });
}

function parseFlag(provider: LoginRequest["provider"], flag: string | undefined): "browser" | "import" | "key" | null {
  if (provider === "gemini") return flag === undefined ? "browser" : null;
  if (provider === "openrouter") return flag === undefined ? "browser" : flag === "--key" ? "key" : null;
  if (flag === undefined) return "browser";
  return flag === "--import" ? "import" : flag === "--key" ? "key" : null;
}

export function parseLogin(args: string[]): Result<LoginRequest> {
  const [provider, first, ...after] = args;
  if (provider === "ollama") return parseOllamaLogin(args.slice(1));
  if (provider === "external") return parseExternalLogin(args.slice(1));
  if (provider !== "gemini" && provider !== "openai" && provider !== "anthropic" && provider !== "openrouter") return fail(LOGIN_USAGE);
  const named = first !== undefined && !first.startsWith("--");
  if (provider === "gemini" && !named) return fail(LOGIN_USAGE);
  const name = named ? first : DEFAULT_PROFILE;
  const flags = named ? after : args.slice(1);
  const method = parseFlag(provider, flags[0]);
  if (flags.length > 1 || method === null) return fail(LOGIN_USAGE);
  const profile = parseProfile(name);
  if (!profile.ok) return profile;
  if (provider === "gemini") return ok({ provider, profile: name });
  if (method === "key") return ok({ provider, profile: name, apiKey: true });
  return ok({ provider, profile: name, imported: method === "import" });
}

export async function signIn(request: ProfileLogin, options: LoginOptions): Promise<Result<null>> {
  switch (request.provider) {
    case "anthropic": return request.imported ? importClaudeCode(request.profile) : loginClaude(request.profile, options);
    case "openai": return request.imported ? importCodex(request.profile) : loginCodex(request.profile, options);
    case "openrouter": return loginOpenRouter(request.profile, options);
  }
}

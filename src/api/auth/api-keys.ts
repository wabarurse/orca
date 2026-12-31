import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, paths, type Result } from "../../config";
import type { NativeProvider } from "../model/provider-for";
import { parseProfile, validateProfile, withCredentialLock, writeTokens, type Fetch } from "./oauth";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

const keyDir = (provider: string) => join(paths.runtime, "auth", "api-keys", provider);

export const apiKeyPath = (provider: string, profile: string) => join(keyDir(provider), `${validateProfile(profile)}.json`);

export const apiKey = z.string().trim().min(1).max(1024).regex(/^[\x21-\x7e]+$/);
const storedKey = z.object({ apiKey });

const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,39}$/;
export const providerName = (name: string): Result<string> => PROVIDER_NAME.test(name) ? ok(name) : fail(`${JSON.stringify(name)} is not a provider name (lowercase letters, digits and dashes)`);

export function apiKeyProfiles(provider: string): string[] {
  if (!providerName(provider).ok || !existsSync(keyDir(provider))) return [];
  return readdirSync(keyDir(provider)).filter((f) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.json$/.test(f))
    .map((f) => f.slice(0, -5)).filter((p) => p !== "env").sort();
}

export function storedProviders(): string[] {
  const root = join(paths.runtime, "auth", "api-keys");
  return existsSync(root) ? readdirSync(root).filter(name => apiKeyProfiles(name).length > 0) : [];
}

export async function readApiKey(provider: string, profile: string): Promise<string | null> {
  const named = parseProfile(profile);
  if (!named.ok || !providerName(provider).ok) return null;
  const file = Bun.file(apiKeyPath(provider, named.data));
  if (!(await file.exists())) return null;
  const parsed = storedKey.safeParse(await file.json().catch((): unknown => null));
  return parsed.success ? parsed.data.apiKey : null;
}

export type KeyProvider = NativeProvider;

const LABEL: Record<KeyProvider, string> = { anthropic: "Anthropic", openai: "OpenAI" };

function keyCheck(provider: KeyProvider, key: string): { url: string; headers: Record<string, string> } {
  switch (provider) {
    case "anthropic": return { url: `${ANTHROPIC_API_BASE_URL}/v1/models?limit=1`, headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } };
    case "openai": return { url: `${OPENAI_API_BASE_URL}/models`, headers: { authorization: `Bearer ${key}` } };
  }
}

async function checkKey(provider: KeyProvider, key: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<null>> {
  const label = LABEL[provider];
  const check = keyCheck(provider, key);
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetcher(check.url, { method: "GET", redirect: "error", headers: { ...check.headers, accept: "application/json" },
      signal: signal === null ? timeout : AbortSignal.any([signal, timeout]) });
  } catch (error) {
    if (signal?.aborted === true) return fail(`${label} API key entry cancelled.`);
    return fail(`could not reach ${label} to check the API key: ${errorMessage(error)}`);
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 401 || response.status === 403) return fail(`${label} rejected this API key; nothing was saved.`);
  if (!response.ok) return fail(`${label} could not check the API key (HTTP ${String(response.status)}); nothing was saved.`);
  return ok(null);
}

export async function saveApiKey(provider: KeyProvider, profile: string, key: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<null>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const parsed = apiKey.safeParse(key);
  if (!parsed.success) return fail(`the ${LABEL[provider]} API key must be one line of printable characters; nothing was saved.`);
  const checked = await checkKey(provider, parsed.data, fetcher, signal);
  if (!checked.ok) return checked;
  if (signal?.aborted === true) return fail(`${LABEL[provider]} API key entry cancelled.`);
  const path = apiKeyPath(provider, named.data);
  await withCredentialLock(path, () => writeTokens(path, { apiKey: parsed.data }));
  return ok(null);
}

export async function readStored(provider: string, profile: string): Promise<unknown> {
  const named = parseProfile(profile);
  if (!named.ok || !providerName(provider).ok) return null;
  const file = Bun.file(apiKeyPath(provider, named.data));
  if (!(await file.exists())) return null;
  return file.json().catch((): unknown => null);
}

export async function writeStored(provider: string, profile: string, value: Record<string, unknown>, signal: AbortSignal | null): Promise<Result<null>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const checked = providerName(provider);
  if (!checked.ok) return checked;
  const path = apiKeyPath(provider, named.data);
  await withCredentialLock(path, () => writeTokens(path, value, signal ?? undefined));
  return ok(null);
}

export async function forgetApiKey(provider: string, profile: string, kind = "API-key account"): Promise<Result<string>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const checked = providerName(provider);
  if (!checked.ok) return checked;
  const path = apiKeyPath(provider, named.data);
  if (!existsSync(path)) return fail(`no ${kind} ${provider}:${named.data}`);
  await withCredentialLock(path, () => rm(path, { force: true }));
  return ok(`removed ${kind} ${provider}:${named.data}`);
}

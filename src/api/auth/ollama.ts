import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../../config";
import { apiKeyPath } from "./api-keys";
import { parseProfile, withCredentialLock, writeTokens, type Fetch } from "./oauth";

export const OLLAMA_DEFAULT_URL = "http://localhost:11434";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const storedServer = z.object({ baseUrl: z.string() });
const tagList = z.object({ models: z.array(z.object({ name: z.string() }).loose()) });

export const startOllama = (): string => process.platform === "darwin" ? "start Ollama: open -a Ollama" : "start Ollama: ollama serve";

export function serverAddress(typed: string, label: string, example: string): Result<string> {
  if (!URL.canParse(typed)) return fail(`not a web address: ${typed} (for example ${example})`);
  const parsed = new URL(typed);
  const loopback = LOOPBACK.includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return fail(`the ${label} address must be https (http is allowed for localhost, 127.0.0.1 and [::1])`);
  if (parsed.username !== "" || parsed.password !== "") return fail(`the ${label} address must not contain a user name or password`);
  if (parsed.search !== "" || parsed.hash !== "") return fail(`the ${label} address must not contain a query or fragment`);
  return ok(`${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`);
}

export const parseOllamaUrl = (raw: string): Result<string> =>
  serverAddress(raw.trim() === "" ? OLLAMA_DEFAULT_URL : raw.trim(), "Ollama", OLLAMA_DEFAULT_URL);

export async function readOllamaUrl(profile: string): Promise<string | null> {
  const named = parseProfile(profile);
  if (!named.ok) return null;
  const file = Bun.file(apiKeyPath("ollama", named.data));
  if (!(await file.exists())) return null;
  const parsed = storedServer.safeParse(await file.json().catch((): unknown => null));
  if (!parsed.success) return null;
  const url = parseOllamaUrl(parsed.data.baseUrl);
  return url.ok ? url.data : null;
}

export async function checkOllama(url: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<number>> {
  const timeout = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetcher(`${url}/api/tags`, { method: "GET", redirect: "error", headers: { accept: "application/json" },
      signal: signal === null ? timeout : AbortSignal.any([signal, timeout]) });
  } catch (error) {
    if (signal?.aborted === true) return fail("Ollama login cancelled.");
    return fail(`Ollama is not running at ${url} (${errorMessage(error)}); ${startOllama()}, then try again.`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return fail(`${url} did not answer like an Ollama server (HTTP ${String(response.status)}); ${startOllama()}, or check the address.`);
  }
  const parsed = tagList.safeParse(await response.json().catch((): unknown => null));
  if (!parsed.success) return fail(`${url} did not answer like an Ollama server; check the address.`);
  return ok(parsed.data.models.length);
}

export async function saveOllama(profile: string, raw: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<{ url: string; models: number }>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const url = parseOllamaUrl(raw);
  if (!url.ok) return fail(`${url.error}; nothing was saved.`);
  const checked = await checkOllama(url.data, fetcher, signal);
  if (!checked.ok) return fail(`${checked.error} Nothing was saved.`);
  if (signal?.aborted === true) return fail("Ollama login cancelled.");
  const path = apiKeyPath("ollama", named.data);
  await withCredentialLock(path, () => writeTokens(path, { baseUrl: url.data }));
  return ok({ url: url.data, models: checked.data });
}

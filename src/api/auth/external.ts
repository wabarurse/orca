import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../../config";
import { apiKey, apiKeyPath } from "./api-keys";
import { serverAddress } from "./ollama";
import { parseProfile, withCredentialLock, writeTokens, type Fetch } from "./oauth";

export const EXTERNAL_EXAMPLE_URL = "http://localhost:8080/v1";

export type ExternalServer = { url: string; apiKey: string | null; context: number | null };

const contextSize = z.number().int().positive().max(100_000_000);
const storedServer = z.object({ baseUrl: z.string(), apiKey: apiKey.nullable(), context: contextSize.nullish() });
export const externalModelList = z.object({ data: z.array(z.object({ id: z.string() }).loose()) });

export function parseExternalUrl(raw: string): Result<string> {
  const typed = raw.trim();
  if (typed === "") return fail(`the server address is empty (for example ${EXTERNAL_EXAMPLE_URL})`);
  const address = serverAddress(typed, "server", EXTERNAL_EXAMPLE_URL);
  if (!address.ok) return address;
  return ok(address.data.endsWith("/v1") ? address.data : `${address.data}/v1`);
}

export async function readExternal(profile: string): Promise<ExternalServer | null> {
  const named = parseProfile(profile);
  if (!named.ok) return null;
  const file = Bun.file(apiKeyPath("external", named.data));
  if (!(await file.exists())) return null;
  const parsed = storedServer.safeParse(await file.json().catch((): unknown => null));
  if (!parsed.success) return null;
  const url = parseExternalUrl(parsed.data.baseUrl);
  return url.ok ? { url: url.data, apiKey: parsed.data.apiKey, context: parsed.data.context ?? null } : null;
}

export const externalHeaders = (server: ExternalServer): Record<string, string> =>
  server.apiKey === null ? { accept: "application/json" } : { accept: "application/json", authorization: `Bearer ${server.apiKey}` };

export async function checkExternal(server: ExternalServer, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<number>> {
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetcher(`${server.url}/models`, { method: "GET", redirect: "error", headers: externalHeaders(server),
      signal: signal === null ? timeout : AbortSignal.any([signal, timeout]) });
  } catch (error) {
    if (signal?.aborted === true) return fail("login cancelled.");
    return fail(`no server answered at ${server.url} (${errorMessage(error)}); start it or check the address.`);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    return fail(server.apiKey === null ? `${server.url} needs an API key (HTTP ${String(response.status)}); add --key.` : `${server.url} rejected the API key (HTTP ${String(response.status)}).`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return fail(`${server.url}/models did not answer like an OpenAI-compatible server (HTTP ${String(response.status)}); check the address.`);
  }
  const parsed = externalModelList.safeParse(await response.json().catch((): unknown => null));
  if (!parsed.success) return fail(`${server.url}/models did not answer like an OpenAI-compatible server; check the address.`);
  return ok(parsed.data.data.length);
}

export function parseContext(raw: string): Result<number> {
  const parsed = contextSize.safeParse(/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
  return parsed.success ? ok(parsed.data) : fail(`--context takes a token count, for example 65536 (got ${JSON.stringify(raw)})`);
}

export type ExternalSettings = { key: string | null; context: number | null };

export async function saveExternal(profile: string, raw: string, settings: ExternalSettings, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<{ url: string; models: number }>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const url = parseExternalUrl(raw);
  if (!url.ok) return fail(`${url.error}; nothing was saved.`);
  const typedKey = settings.key === null ? null : apiKey.safeParse(settings.key);
  if (typedKey !== null && !typedKey.success) return fail("the API key must be one line of printable characters; nothing was saved.");
  const server = { url: url.data, apiKey: typedKey === null ? null : typedKey.data, context: settings.context };
  const checked = await checkExternal(server, fetcher, signal);
  if (!checked.ok) return fail(`${checked.error} Nothing was saved.`);
  if (signal?.aborted === true) return fail("login cancelled.");
  const path = apiKeyPath("external", named.data);
  await withCredentialLock(path, () => writeTokens(path, { baseUrl: server.url, apiKey: server.apiKey, context: server.context }));
  return ok({ url: server.url, models: checked.data });
}

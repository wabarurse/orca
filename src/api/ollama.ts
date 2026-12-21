import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../config";
import { startOllama } from "./auth/ollama";
import type { RecoveryPolicy, RetryOptions } from "./errors";
import { OLLAMA_PREFIX, rememberCatalogLimits } from "./model";
import { chatCompletions } from "./openrouter";
import type { Provider } from "./provider";

export const AGENT_CONTEXT = 64_000;

const modelName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@~+-]*$/);
const tagList = z.object({ models: z.array(z.object({ name: z.string() }).loose()) });
const shown = z.object({
  capabilities: z.array(z.string()).nullish(),
  parameters: z.string().nullish(),
  model_info: z.record(z.string(), z.unknown()).nullish(),
}).loose();
const running = z.object({ models: z.array(z.object({ name: z.string(), model: z.string().nullish(), context_length: z.number().nullish() }).loose()) });

export type OllamaModel = { name: string; tools: boolean | null; context: number | null; maximum: number | null };

const positive = (n: unknown): number | null => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;

async function getJson(url: string, init: RequestInit, signal: AbortSignal): Promise<Result<unknown>> {
  try {
    const response = await fetch(url, { ...init, redirect: "error", signal, headers: { accept: "application/json", "content-type": "application/json" } });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return fail(`HTTP ${String(response.status)}`);
    }
    return ok(await response.json().catch((): unknown => null));
  } catch (error) { return fail(errorMessage(error)); }
}

function configuredContext(parameters: string | null | undefined): number | null {
  const line = (parameters ?? "").split("\n").map(entry => entry.trim().split(/\s+/)).find(([key]) => key === "num_ctx");
  return line === undefined ? null : positive(Number(line[1]));
}

function modelMaximum(info: Record<string, unknown> | null | undefined): number | null {
  if (info === null || info === undefined) return null;
  const entry = Object.entries(info).find(([key]) => key.endsWith(".context_length"));
  return entry === undefined ? null : positive(entry[1]);
}

async function loadedContexts(base: string, signal: AbortSignal): Promise<Map<string, number>> {
  const loaded = new Map<string, number>();
  const answer = await getJson(`${base}/api/ps`, { method: "GET" }, signal);
  if (!answer.ok) return loaded;
  const parsed = running.safeParse(answer.data);
  if (!parsed.success) return loaded;
  for (const entry of parsed.data.models) {
    const size = positive(entry.context_length);
    if (size === null) continue;
    loaded.set(entry.name, size);
    if (entry.model !== null && entry.model !== undefined) loaded.set(entry.model, size);
  }
  return loaded;
}

async function describe(base: string, name: string, loaded: Map<string, number>, signal: AbortSignal): Promise<OllamaModel> {
  const answer = await getJson(`${base}/api/show`, { method: "POST", body: JSON.stringify({ model: name }) }, signal);
  const parsed = answer.ok ? shown.safeParse(answer.data) : null;
  const details = parsed !== null && parsed.success ? parsed.data : null;
  const capabilities = details?.capabilities ?? null;
  return {
    name,
    tools: capabilities === null ? null : capabilities.includes("tools"),
    context: loaded.get(name) ?? configuredContext(details?.parameters),
    maximum: modelMaximum(details?.model_info),
  };
}

export async function ollamaModels(base: string, signal: AbortSignal): Promise<Result<OllamaModel[]>> {
  const answer = await getJson(`${base}/api/tags`, { method: "GET" }, signal);
  if (!answer.ok) return fail(`Ollama is not running at ${base} (${answer.error}); ${startOllama()}.`);
  const parsed = tagList.safeParse(answer.data);
  if (!parsed.success) return fail(`${base} did not answer like an Ollama server.`);
  const names = parsed.data.models.flatMap(entry => modelName.safeParse(entry.name).success ? [entry.name] : []);
  const loaded = await loadedContexts(base, signal);
  const described = await Promise.all(names.map(name => describe(base, name, loaded, signal)));
  return ok(described.filter(model => model.tools !== false));
}

export async function ollamaModel(base: string, name: string, signal: AbortSignal): Promise<OllamaModel> {
  return describe(base, name, await loadedContexts(base, signal), signal);
}

export function contextWarning(model: OllamaModel): string | null {
  const advice = `set OLLAMA_CONTEXT_LENGTH=${String(AGENT_CONTEXT)} (or the context length slider in Ollama's settings) and restart Ollama`;
  if (model.context === null) return `Ollama may run ${model.name} with a small default context (4096 tokens below 24 GB of VRAM), which silently cuts orca's prompt; ${advice}.`;
  if (model.context < AGENT_CONTEXT) return `Ollama runs ${model.name} with a ${String(model.context)}-token context, which silently cuts orca's prompt; ${advice}.`;
  return null;
}

const toolSupport = new Map<string, boolean | null>();

export const ollamaToolSupport = (id: string): boolean | null => toolSupport.get(id) ?? null;

export function ollama(base: string, options: { recovery: RecoveryPolicy; retry: Pick<RetryOptions, "backoffMs"> | null }): Provider {
  return chatCompletions({
    name: "ollama", baseURL: `${base}/v1`, apiKey: "ollama", thinkTags: false, extraBody: () => ({}),
    wireModel: model => model.startsWith(OLLAMA_PREFIX) ? model.slice(OLLAMA_PREFIX.length) : model,
    async models() {
      const listed = await ollamaModels(base, AbortSignal.timeout(15_000));
      if (!listed.ok) throw new Error(listed.error);
      for (const model of listed.data) toolSupport.set(`${OLLAMA_PREFIX}${model.name}`, model.tools);
      rememberCatalogLimits(listed.data.map(model => [`${OLLAMA_PREFIX}${model.name}`, model.context ?? model.maximum]));
      return listed.data.map(model => `${OLLAMA_PREFIX}${model.name}`);
    },
  }, options);
}

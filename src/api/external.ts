import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../config";
import { externalHeaders, type ExternalServer } from "./auth/external";
import type { RecoveryPolicy, RetryOptions } from "./errors";
import { EXTERNAL_PREFIX, rememberCatalogLimits } from "./model";
import { AGENT_CONTEXT } from "./ollama";
import { chatCompletions } from "./openrouter";
import type { Provider } from "./provider";

const modelName = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/);
const listed = z.object({
  data: z.array(z.object({
    id: z.string(),
    max_model_len: z.unknown().optional(),
    context_length: z.unknown().optional(),
    meta: z.object({ n_ctx: z.unknown().optional() }).loose().nullish(),
  }).loose()),
});
const props = z.object({
  n_ctx: z.unknown().optional(),
  default_generation_settings: z.object({ n_ctx: z.unknown().optional() }).loose().nullish(),
}).loose();

export type ExternalModel = { name: string; context: number | null };

const positive = (n: unknown): number | null => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;

async function getJson(url: string, server: ExternalServer, signal: AbortSignal): Promise<Result<unknown>> {
  try {
    const response = await fetch(url, { method: "GET", redirect: "error", signal, headers: externalHeaders(server) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return fail(`HTTP ${String(response.status)}`);
    }
    return ok(await response.json().catch((): unknown => null));
  } catch (error) { return fail(errorMessage(error)); }
}

async function servedContext(server: ExternalServer, signal: AbortSignal): Promise<number | null> {
  const answer = await getJson(`${server.url.replace(/\/v1$/, "")}/props`, server, signal);
  if (!answer.ok) return null;
  const parsed = props.safeParse(answer.data);
  if (!parsed.success) return null;
  return positive(parsed.data.default_generation_settings?.n_ctx) ?? positive(parsed.data.n_ctx);
}

export async function externalModels(server: ExternalServer, signal: AbortSignal): Promise<Result<ExternalModel[]>> {
  const answer = await getJson(`${server.url}/models`, server, signal);
  if (!answer.ok) return fail(`the server at ${server.url} did not list its models (${answer.error}).`);
  const parsed = listed.safeParse(answer.data);
  if (!parsed.success) return fail(`${server.url}/models did not answer like an OpenAI-compatible server.`);
  const models = parsed.data.data.flatMap(entry => modelName.safeParse(entry.id).success
    ? [{ name: entry.id, context: positive(entry.max_model_len) ?? positive(entry.meta?.n_ctx) ?? positive(entry.context_length) }] : []);
  if (models.every(model => model.context !== null)) return ok(models);
  const fallback = await servedContext(server, signal);
  return ok(models.map(model => ({ ...model, context: model.context ?? fallback })));
}

export async function externalModel(server: ExternalServer, name: string, signal: AbortSignal): Promise<ExternalModel> {
  const models = await externalModels(server, signal);
  return (models.ok ? models.data.find(model => model.name === name) : undefined) ?? { name, context: null };
}

export function externalContextWarning(model: ExternalModel): string | null {
  const advice = `start it with at least ${String(AGENT_CONTEXT)} tokens (llama-server -c ${String(AGENT_CONTEXT)}, vLLM --max-model-len ${String(AGENT_CONTEXT)}, or the context length in LM Studio)`;
  if (model.context === null) return `the server does not say how much context ${model.name} has; if it is under ${String(AGENT_CONTEXT)} tokens orca's prompt does not fit, so ${advice}.`;
  if (model.context < AGENT_CONTEXT) return `the server runs ${model.name} with a ${String(model.context)}-token context, too small for orca's prompt; ${advice}.`;
  return null;
}

export function external(server: ExternalServer, options: { recovery: RecoveryPolicy; retry: Pick<RetryOptions, "backoffMs"> | null }): Provider {
  return chatCompletions({
    name: "external", baseURL: server.url, apiKey: server.apiKey ?? "external",
    wireModel: model => model.startsWith(EXTERNAL_PREFIX) ? model.slice(EXTERNAL_PREFIX.length) : model,
    async models() {
      const found = await externalModels(server, AbortSignal.timeout(15_000));
      if (!found.ok) throw new Error(found.error);
      rememberCatalogLimits(found.data.map(model => [`${EXTERNAL_PREFIX}${model.name}`, model.context]));
      return found.data.map(model => `${EXTERNAL_PREFIX}${model.name}`);
    },
  }, options);
}

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../config";
import { externalHeaders, type ExternalServer } from "./auth/external";
import { ModelRequestError, type RecoveryPolicy, type RetryOptions } from "./errors";
import { mapImages } from "./images";
import { EXTERNAL_PREFIX, rememberCatalogLimits } from "./model";
import { AGENT_CONTEXT } from "./ollama";
import { chatCompletions } from "./openrouter";
import type { CompleteRequest, Provider, ReplyFormat, Turn } from "./provider";

export const EXTERNAL_LIMITS = { idleMs: 300_000, totalMs: 1_800_000, backoffMs: [2_000, 5_000, 10_000, 20_000, 30_000] };
export const IMAGE_LEFT_OUT = "[image left out: this model on the external server does not take images]";

const modelName = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/);
const listed = z.object({
  data: z.array(z.object({
    id: z.string(),
    max_model_len: z.unknown().optional(),
    context_length: z.unknown().optional(),
    capabilities: z.unknown().optional(),
    meta: z.object({ n_ctx: z.unknown().optional() }).loose().nullish(),
  }).loose()),
});
const props = z.object({
  n_ctx: z.unknown().optional(),
  default_generation_settings: z.object({ n_ctx: z.unknown().optional() }).loose().nullish(),
  modalities: z.object({ vision: z.boolean().nullish() }).loose().nullish(),
}).loose();
const capabilityList = z.array(z.string());

export type ExternalModel = { name: string; context: number | null; vision: boolean | null };
type Served = { context: number | null; vision: boolean | null };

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

async function servedProps(server: ExternalServer, signal: AbortSignal): Promise<Served> {
  const answer = await getJson(`${server.url.replace(/\/v1$/, "")}/props`, server, signal);
  const parsed = answer.ok ? props.safeParse(answer.data) : null;
  if (parsed === null || !parsed.success) return { context: null, vision: null };
  return { context: positive(parsed.data.default_generation_settings?.n_ctx) ?? positive(parsed.data.n_ctx), vision: parsed.data.modalities?.vision ?? null };
}

function listedVision(capabilities: unknown): boolean | null {
  const parsed = capabilityList.safeParse(capabilities);
  return parsed.success ? parsed.data.includes("vision") || parsed.data.includes("multimodal") : null;
}

export async function externalModels(server: ExternalServer, signal: AbortSignal): Promise<Result<ExternalModel[]>> {
  const answer = await getJson(`${server.url}/models`, server, signal);
  if (!answer.ok) return fail(`the server at ${server.url} did not list its models (${answer.error}).`);
  const parsed = listed.safeParse(answer.data);
  if (!parsed.success) return fail(`${server.url}/models did not answer like an OpenAI-compatible server.`);
  const served = await servedProps(server, signal);
  return ok(parsed.data.data.flatMap(entry => modelName.safeParse(entry.id).success ? [{
    name: entry.id,
    context: server.context ?? positive(entry.max_model_len) ?? positive(entry.meta?.n_ctx) ?? positive(entry.context_length) ?? served.context,
    vision: listedVision(entry.capabilities) ?? served.vision,
  }] : []));
}

export async function externalModel(server: ExternalServer, name: string, signal: AbortSignal): Promise<ExternalModel> {
  const models = await externalModels(server, signal);
  return (models.ok ? models.data.find(model => model.name === name) : undefined) ?? { name, context: server.context, vision: null };
}

export function externalContextWarning(model: ExternalModel): string | null {
  const advice = `start it with at least ${String(AGENT_CONTEXT)} tokens (llama-server -c ${String(AGENT_CONTEXT)}, vLLM --max-model-len ${String(AGENT_CONTEXT)}, or the context length in LM Studio)`;
  if (model.context === null) return `the server does not say how much context ${model.name} has; if it is under ${String(AGENT_CONTEXT)} tokens orca's prompt does not fit, so ${advice}, or log in again with --context <tokens>.`;
  if (model.context < AGENT_CONTEXT) return `the server runs ${model.name} with a ${String(model.context)}-token context, too small for orca's prompt; ${advice}.`;
  return null;
}

const hasImages = (messages: MessageParam[]): boolean => messages.some(message => typeof message.content !== "string" && message.content.some(block =>
  block.type === "image" || (block.type === "tool_result" && Array.isArray(block.content) && block.content.some(item => item.type === "image"))));

export const withoutImages = (messages: MessageParam[]): MessageParam[] =>
  mapImages(messages, () => ({ type: "text", text: IMAGE_LEFT_OUT }), () => true);

const IMAGE_WORDS = /image|vision|multimodal|mmproj/i;
const imageRefusal = (error: unknown): boolean => error instanceof ModelRequestError && error.status === 400 && IMAGE_WORDS.test(errorMessage(error.cause));

const located = (url: string) => (error: unknown): never => {
  if (error instanceof ModelRequestError && error.reason === "connection")
    throw new ModelRequestError(error.kind, error.status, error.reason, `The external server at ${url} could not be reached. Check that it is running and reachable (tunnel, port), then retry.`, undefined, error);
  throw error;
};

function withImageFallback(chat: Provider, vision: Map<string, boolean | null>): Provider["complete"] {
  return async req => {
    if (!hasImages(req.messages)) return chat.complete(req);
    if (vision.get(req.model) === false) return chat.complete({ ...req, messages: withoutImages(req.messages) });
    try { return await chat.complete(req); }
    catch (error) {
      if (!imageRefusal(error) || req.signal?.aborted === true) throw error;
      vision.set(req.model, false);
      req.onNotice?.("the external server refused the request with images; asking again with the images left out");
      return chat.complete({ ...req, messages: withoutImages(req.messages) });
    }
  };
}

type Options = { recovery: RecoveryPolicy; retry: Pick<RetryOptions, "backoffMs"> | null };

function replyFormat(format: ReplyFormat | null | undefined): Record<string, unknown> {
  if (format === undefined || format === null) return {};
  if (format.schema === null) return { response_format: { type: "json_object" } };
  return { response_format: { type: "json_schema", json_schema: { name: format.name, strict: true, schema: format.schema } } };
}

function externalBody(req: CompleteRequest): Record<string, unknown> {
  const effort = req.settings?.effort;
  return { cache_prompt: true, ...replyFormat(req.format), ...(effort !== undefined ? { chat_template_kwargs: { reasoning_effort: effort } } : {}) };
}

export function external(server: ExternalServer, options: Options): Provider {
  const vision = new Map<string, boolean | null>();
  const chat = chatCompletions({
    name: "external", baseURL: server.url, apiKey: server.apiKey ?? "external",
    wireModel: model => model.startsWith(EXTERNAL_PREFIX) ? model.slice(EXTERNAL_PREFIX.length) : model,
    thinkTags: true, extraBody: externalBody,
    async models() {
      const found = await externalModels(server, AbortSignal.timeout(15_000));
      if (!found.ok) throw new Error(found.error);
      for (const model of found.data) vision.set(`${EXTERNAL_PREFIX}${model.name}`, model.vision);
      rememberCatalogLimits(found.data.map(model => [`${EXTERNAL_PREFIX}${model.name}`, model.context]));
      return found.data.map(model => `${EXTERNAL_PREFIX}${model.name}`);
    },
  }, {
    recovery: { idleMs: EXTERNAL_LIMITS.idleMs, totalMs: EXTERNAL_LIMITS.totalMs, ...options.recovery },
    retry: options.retry ?? { backoffMs: EXTERNAL_LIMITS.backoffMs },
  });
  const complete = withImageFallback(chat, vision);
  return { ...chat, complete: (req: CompleteRequest): Promise<Turn> => complete(req).catch(located(server.url)) };
}

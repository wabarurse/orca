import { z } from "zod";
import type { MessageParam, Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import { ModelRequestError } from "../../api/errors";
import type { ProviderRequest, ProviderStream, Turn } from "../../api/provider";
import type { ProviderHandlers, ProviderLogin } from "./api";
import type { UiAsk } from "./protocol";

export const PROVIDER_OPS = ["models", "complete", "login", "warning", "search"] as const;
export type ProviderOp = (typeof PROVIDER_OPS)[number];
export type ProviderIo = { stream: (data: unknown) => void; frontend: (ask: UiAsk) => Promise<unknown>; signal: AbortSignal };

export type ProviderDelta =
  | { kind: "text"; text: string }
  | { kind: "token" }
  | { kind: "notice"; text: string }
  | { kind: "retry"; event: { reason: "http" | "transport"; attempt: number; nextRetryAt: number } };

export const ProviderDeltaRecord: z.ZodType<ProviderDelta> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("token") }),
  z.object({ kind: z.literal("notice"), text: z.string() }),
  z.object({ kind: z.literal("retry"), event: z.object({ reason: z.enum(["http", "transport"]), attempt: z.number(), nextRetryAt: z.number() }) }),
]);

const Passed = <T>() => z.custom<T>(() => true);

const RequestRecord = z.object({
  model: z.string(), profile: z.string(), system: z.string().nullable(), messages: z.array(Passed<MessageParam>()), tools: z.array(Passed<ApiTool>()),
  maxTokens: z.number(), format: z.object({ name: z.string(), schema: z.record(z.string(), z.unknown()).nullable() }).nullable(),
  settings: z.object({ effort: z.string().optional(), fast: z.boolean().optional() }).nullable(), cacheScope: z.string().nullable(),
});
export type WireRequest = Omit<ProviderRequest, "signal">;

const LoginRecord = z.object({ profile: z.string(), kind: z.enum(["key", "oauth", "url"]), url: z.string().nullable(), key: z.string().nullable(), settings: z.record(z.string(), z.string()) });
const Profiled = z.object({ profile: z.string() });
const Warned = Profiled.extend({ model: z.string() });
const Searched = Profiled.extend({ model: z.string(), query: z.string(), maxResults: z.number(), settings: z.object({ effort: z.string().optional(), fast: z.boolean().optional() }).nullable() });

export const ErrorRecord = z.object({ message: z.string(), kind: z.string().nullable(), status: z.number().nullable(), reason: z.string().nullable(), oauthStatus: z.number().nullable() });
export type WireError = z.infer<typeof ErrorRecord>;

export function wireError(error: unknown): WireError {
  if (error instanceof ModelRequestError) return { message: error.message, kind: error.kind, status: error.status ?? null, reason: error.reason, oauthStatus: error.oauthStatus ?? null };
  return { message: error instanceof Error ? error.message : String(error), kind: null, status: null, reason: null, oauthStatus: null };
}

function streamOf(io: ProviderIo): ProviderStream {
  const send = (delta: ProviderDelta): void => { io.stream(delta); };
  return {
    text: text => { send({ kind: "text", text }); },
    token: () => { send({ kind: "token" }); },
    notice: text => { send({ kind: "notice", text }); },
    retry: event => { send({ kind: "retry", event }); },
  };
}

const parse = <T>(schema: z.ZodType<T>, params: unknown, what: string): T => {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new Error(`bad provider ${what} request: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data;
};

const settingsOf = (raw: { effort?: string | undefined; fast?: boolean | undefined } | null): ProviderRequest["settings"] => raw === null ? null
  : { ...(raw.effort !== undefined ? { effort: raw.effort } : {}), ...(raw.fast !== undefined ? { fast: raw.fast } : {}) };

export async function runProvider(handlers: ProviderHandlers, op: ProviderOp, params: unknown, io: ProviderIo): Promise<unknown> {
  switch (op) {
    case "models": return handlers.models(parse(Profiled, params, op).profile, io.signal);
    case "complete": {
      const wire = parse(RequestRecord, params, op);
      const request: ProviderRequest = { ...wire, settings: settingsOf(wire.settings), signal: io.signal };
      try {
        const turn: Turn = await handlers.complete(request, streamOf(io));
        const plain: unknown = JSON.parse(JSON.stringify(turn));
        return { ok: true, turn: plain };
      } catch (error) { return { ok: false, error: wireError(error) }; }
    }
    case "login": {
      const login: ProviderLogin = parse(LoginRecord, params, op);
      const result = await handlers.login(login, {
        say: text => { void io.frontend({ kind: "note", text }).catch(() => undefined); },
        browse: async url => await io.frontend({ kind: "browse", url }) !== false,
        signal: io.signal,
      });
      return result;
    }
    case "warning": {
      const asked = parse(Warned, params, op);
      return handlers.warning === null ? null : handlers.warning(asked.profile, asked.model, io.signal);
    }
    case "search": {
      const asked = parse(Searched, params, op);
      if (handlers.search === null) throw new Error("this provider has no web search");
      const settings = settingsOf(asked.settings);
      return handlers.search({ profile: asked.profile, model: asked.model, query: asked.query, maxResults: asked.maxResults, signal: io.signal, ...(settings !== null ? { settings } : {}) });
    }
  }
}

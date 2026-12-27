import { AsyncLocalStorage } from "node:async_hooks";
import { traceEvent, type TraceUsage } from "../config";
import type { CompleteRequest, Provider, Turn } from "./provider";
import { apiKeyProfiles } from "./auth/api-keys";
import { diagnoseModelError, ModelRequestError } from "./errors";

export type TraceContext = { conversation: string | null; agent: string | null; bubble: string | null; traceId: string | null; parentSpanId: string | null };
export type TraceParent = { traceId: string; parentSpanId: string };
export const NO_TRACE: TraceContext = { conversation: null, agent: null, bubble: null, traceId: null, parentSpanId: null };

type ModelCall = { spanId: string; firstToken: number | null; cacheTtl: string | null; retries: number; pending: Promise<void>[]; onFirst: (() => void) | null };
type Scope = { trace: TraceContext; call: ModelCall | null };

const scope = new AsyncLocalStorage<Scope>();

export const currentTrace = (): TraceContext => scope.getStore()?.trace ?? NO_TRACE;
export const traceScope = <T>(trace: TraceContext, action: () => Promise<T>): Promise<T> => scope.run({ trace, call: null }, action);

export const streamScope = <T>(onFirst: () => void, action: () => Promise<T>): Promise<T> =>
  scope.run({ trace: NO_TRACE, call: { spanId: "", firstToken: null, cacheTtl: null, retries: 0, pending: [], onFirst } }, action);

export type CallTrace = { firstToken: () => void; cacheTtl: (ttl: string | null) => void; retry: (provider: string, event: unknown) => void };

export function callTrace(): CallTrace {
  const current = scope.getStore();
  const call = current?.call ?? null;
  return {
    retry(provider, event) { retryIn(current, provider, event); },
    firstToken() {
      if (call === null || call.firstToken !== null) return;
      call.firstToken = performance.now();
      call.onFirst?.();
    },
    cacheTtl(ttl) { if (call !== null) call.cacheTtl = ttl; },
  };
}

export function recordRetry(provider: string, event: unknown): void {
  retryIn(scope.getStore(), provider, event);
}

function retryIn(current: Scope | undefined, provider: string, event: unknown): void {
  const trace = current?.trace ?? NO_TRACE, call = current?.call ?? null;
  if (call !== null) call.retries++;
  const saved = traceEvent({ kind: "retry", ...trace, spanId: null, parentSpanId: call?.spanId ?? trace.parentSpanId, provider, event });
  call?.pending.push(saved);
}

const failure = (error: unknown) => error instanceof ModelRequestError
  ? { errorKind: error.kind, errorReason: error.reason, httpStatus: error.status ?? null, oauthStatus: error.oauthStatus ?? null }
  : { errorKind: null, errorReason: null, httpStatus: null, oauthStatus: null };

const usageOf = (usage: Turn["usage"]): TraceUsage | null => usage === undefined ? null
  : { input: usage.input, cachedInput: usage.cachedInput ?? null, cacheWriteInput: usage.cacheWriteInput ?? null, output: usage.output, reasoning: usage.reasoning ?? null };

function speed(durationMs: number, ttftMs: number | null, output: number | null): number | null {
  if (ttftMs === null || output === null || durationMs <= ttftMs) return null;
  return Math.round(output / ((durationMs - ttftMs) / 1000) * 10) / 10;
}

function attribute(account: string | undefined, error: unknown): unknown {
  if (account !== undefined && account !== "" && error instanceof ModelRequestError) {
    const signIn = error.reason === "authentication" || error.reason === "credentials-invalid"
      || (error.reason === "oauth-http" && [400, 401, 403].includes(error.oauthStatus ?? 0));
    const [name, profile] = account.split(":");
    const keyed = (name === "openai" || name === "anthropic") && profile !== undefined && apiKeyProfiles(name).includes(profile);
    const hint = signIn && profile !== undefined && profile !== "" ? ` Sign in again with: orca login ${name} ${profile}${keyed ? " --key" : ""}` : "";
    error.message = `${account}: ${error.message}${hint}`;
  }
  return error;
}

const EMPTY = { ttftMs: null, decodeTps: null, usage: null, cacheTtl: null, contextTokens: null, stop: null, toolCalls: 0, toolNames: [], retries: 0 };

export function metered(provider: Provider): Provider {
  const account = provider.account;
  const base = (request: Pick<CompleteRequest, "model" | "settings">, purpose: string | null, spanId: string) => ({
    kind: "model" as const, ...currentTrace(), spanId, purpose, provider: provider.name, account: account ?? null, model: request.model,
    effort: request.settings?.effort ?? null, fast: request.settings?.fast === true,
  });
  const search = provider.search;
  return { ...provider,
    ...(search !== undefined ? { search: async (request: Parameters<NonNullable<Provider["search"]>>[0]) => {
      const started = performance.now(), line = { ...base(request, "web-search", crypto.randomUUID()), ...EMPTY };
      try {
        const result = await search(request);
        await traceEvent({ ...line, ok: true, cancelled: false, ...failure(null), durationMs: Math.round(performance.now() - started) });
        return result;
      } catch (error) {
        await traceEvent({ ...line, ok: false, cancelled: request.signal.aborted, ...failure(error), durationMs: Math.round(performance.now() - started) });
        throw attribute(account, error);
      }
    } } : {}),
    complete(request) {
      const started = performance.now(), trace = currentTrace();
      const call: ModelCall = { spanId: request.trace?.spanId ?? crypto.randomUUID(), firstToken: null, cacheTtl: null, retries: 0, pending: [], onFirst: null };
      const line = { ...base(request, request.trace?.purpose ?? null, call.spanId), ...EMPTY };
      const timing = () => {
        const durationMs = Math.round(performance.now() - started);
        return { durationMs, ttftMs: call.firstToken === null ? null : Math.round(call.firstToken - started), cacheTtl: call.cacheTtl, retries: call.retries };
      };
      return scope.run({ trace, call }, async () => {
        try {
          const result = await provider.complete(request);
          const usage = usageOf(result.usage), timed = timing();
          const tools = result.content.flatMap(block => block.type === "tool_use" ? [block.name] : []);
          await traceEvent({ ...line, ...timed, decodeTps: speed(timed.durationMs, timed.ttftMs, usage?.output ?? null),
            usage, contextTokens: result.inputTokens ?? null, stop: result.stop, toolCalls: tools.length, toolNames: tools,
            ok: true, cancelled: false, ...failure(null) });
          return result;
        } catch (cause) {
          const error = account !== undefined && account !== "" && request.signal?.aborted !== true ? diagnoseModelError(cause) : cause;
          await traceEvent({ ...line, ...timing(), ok: false, cancelled: request.signal?.aborted === true, ...failure(error) });
          throw attribute(account, error);
        } finally { await Promise.all(call.pending); }
      });
    },
  };
}

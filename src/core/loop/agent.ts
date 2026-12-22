import type { ContentBlock, ContentBlockParam, MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { currentTrace, traceScope, type CompleteRequest, type Provider, type TraceParent, type Turn } from "../../api";
import { ModelRequestError, restartable } from "../../api/errors";
import { listedWithout, someOf, type RequestSettings } from "../../api/model";
import { errorMessage, fail, ok, traceEvent, type Result } from "../../config";
import { emitCore } from "../events";
import { materialize, withImages } from "../images";
import { consume, format } from "../inbox";
import { cut, flushSpans } from "../spans";
import { closeInterrupted, type Transcript } from "../transcript";
import type { Message } from "../types";
import type { Window } from "./budget";
import { compact, type Compactor } from "./compaction";
import { appendContext } from "./context";
import { beforeRequest, onInput } from "./hooks";
import { createToolDispatch, type Outcome, type ToolDispatchSetup } from "./dispatch";
import type { RollingCompactor } from "./rolling";
import { budget, replyCap, requireFits } from "./budget";
import { scheduleTools } from "./schedule";
import { eagerTools, type EagerTools } from "./eager";

export type Resolved = { model: string; provider: Provider; settings: RequestSettings | null; contextLimit: number | null };

export type AgentSetup = ToolDispatchSetup & {
  transcript: Transcript;
  system: string | (() => Promise<string>);
  resolve: () => Promise<Result<Resolved>>;
  context: (query: string) => Promise<Record<string, string>>;
  concurrency: number;
  rolling: RollingCompactor | null;
  requireInput: boolean;
  compactRequested: () => boolean;
  bubble: string | null;
  trace: TraceParent | null;
};

export type RunResult = { status: "done" | "cancelled" | "failed"; text: string; error: string | null };

type ToolUse = Extract<ContentBlock, { type: "tool_use" }>;
type Prepared = { model: Resolved; estimated: number; shaped: { system: string; messages: MessageParam[]; tools: Window["tools"] }; delivered: MessageParam[] };

const RESTART_WAIT_MS = [2_000, 8_000];
const DISCARDED = "discarded: the response that asked for it did not complete";

export async function completeRestarting(provider: Provider, request: CompleteRequest, waits = RESTART_WAIT_MS, onAttempt: (spanId: string | null, restarts: number) => void = () => {}): Promise<{ turn: Turn; spanId: string | null }> {
  for (let restarts = 0; ; restarts++) {
    const trace = request.trace === undefined || restarts === 0 ? request.trace : { ...request.trace, spanId: crypto.randomUUID() };
    onAttempt(trace?.spanId ?? null, restarts);
    try { return { turn: await provider.complete({ ...request, ...(trace === undefined ? {} : { trace }) }), spanId: trace?.spanId ?? null }; }
    catch (error) {
      const wait = waits[restarts];
      if (wait === undefined || !restartable(error) || request.signal?.aborted === true) throw error;
      request.onNotice?.(`response interrupted (${error.reason}); asking again (${restarts + 1}/${waits.length})`);
      await Bun.sleep(wait);
    }
  }
}

export function withModelHint(error: unknown, model: Resolved): unknown {
  if (!(error instanceof ModelRequestError) || (error.reason !== "model-unavailable" && error.reason !== "invalid-request")) return error;
  const offered = listedWithout(model.model, model.provider.name);
  if (offered === null) return error;
  const account = model.provider.account ?? model.provider.name;
  return new Error(`${error.message} ${account} does not list ${JSON.stringify(model.model)}; it offers ${someOf(offered)}. If the model is the cause, choose one with /model (orca model <model>); orca model list shows the available ones.`, { cause: error });
}

const asError = (reason: unknown): Error => reason instanceof Error ? reason : new Error(String(reason));

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => { reject(asError(signal.reason)); };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(value => { signal.removeEventListener("abort", stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", stop); reject(asError(error)); });
  });
}

export function createAgent(setup: AgentSetup): { run: () => Promise<RunResult> } {
  const seen = new Set<string>();
  for (const entry of setup.transcript.all()) if (entry.type === "message") for (const message of entry.inbox) seen.add(message.id);
  const window: Window = { model: "", system: typeof setup.system === "string" ? setup.system : "", tools: setup.tools.map(tool => tool.spec), contextLimit: null, measured: null };
  const dispatch = createToolDispatch(setup);
  let resolved: Resolved | null = null;
  let lastText = "";
  let failedCompaction = false;
  const counts = { modelCalls: 0, toolCalls: 0 };

  const notice = (text: string): void => { setup.emit({ kind: "notice", text }); };

  async function readInbox(results: ToolResultBlockParam[], all: boolean): Promise<boolean> {
    if (results.length === 0) await closeInterrupted(setup.transcript);
    const taken = await consume(setup.conversation, setup.agent, seen, message => all || message.delivery === "steer", async messages => {
      const kept: Message[] = [];
      for (const message of messages) {
        const { message: next, dropped } = await onInput(setup.hooks, message);
        if (dropped === null) kept.push(next);
        else notice(`input dropped by ${dropped}`);
      }
      const images = kept.flatMap(message => message.images);
      const text = kept.length > 0 ? format(kept) : "";
      const turn = withImages(text, images);
      const content: MessageParam["content"] = results.length === 0 ? turn
        : [...results, ...(typeof turn === "string" ? (turn.length > 0 ? [textOnly(turn)] : []) : turn)];
      if (results.length > 0 || kept.length > 0) await setup.transcript.append({ type: "message", inbox: messages, message: { role: "user", content } });
      else await setup.transcript.append({ type: "message", inbox: messages, message: { role: "user", content: "[input withdrawn by a plugin]" } });
      if (kept.length > 0) setup.emit({ kind: "input", messages: kept });
    });
    if (taken.length === 0 && results.length > 0) await setup.transcript.append({ type: "message", inbox: [], message: { role: "user", content: results } });
    return taken.length > 0;
  }

  async function boundary(manual: boolean): Promise<Result<Resolved>> {
    setup.signal.throwIfAborted();
    await closeInterrupted(setup.transcript);
    const loaded = await abortable(setup.resolve(), setup.signal);
    if (!loaded.ok) return loaded;
    const next = loaded.data;
    if (resolved !== null && next.model !== resolved.model) { failedCompaction = false; window.measured = null; }
    resolved = next;
    window.model = next.model;
    window.contextLimit = next.contextLimit;
    if (typeof setup.system !== "string") window.system = await abortable(setup.system(), setup.signal);
    const query = [...setup.transcript.chain()].reverse().find(message => message.role === "user" && typeof message.content === "string");
    await appendContext(setup.transcript, await abortable(setup.context(typeof query?.content === "string" ? query.content.slice(-4000) : ""), setup.signal));
    const compacting = Date.now();
    const before = Math.round(budget(window, setup.transcript.chain()));
    let worked = false;
    try {
      if (setup.rolling !== null) worked = await setup.rolling.boundary({ window, provider: next.provider, signal: setup.signal, notice }, manual);
      else if (manual || !failedCompaction) {
        const compactor: Compactor = { window, provider: next.provider, settings: next.settings, transcript: setup.transcript, signal: setup.signal, notice };
        const result = await compact(compactor, manual);
        if (result !== null) { failedCompaction = !result; worked = true; }
      }
    } finally {
      if (worked) setup.spans.begin("compaction", setup.rolling !== null ? "rolling memory" : "context", compacting, null).end({ manual: manual ? 1 : 0 });
    }
    const after = Math.round(budget(window, setup.transcript.chain()));
    if (worked && after < before) {
      setup.emit({ kind: "compaction", before, after });
      await emitCore(setup.conversation, "core/compaction", { agent: setup.agent, before, after });
    }
    requireFits(window, setup.transcript.chain(), "model request");
    return ok(next);
  }

  async function prepare(manual: boolean): Promise<Result<Prepared>> {
    const prep = setup.spans.begin("prep", "request", null, null);
    try {
      const loaded = await boundary(manual);
      if (!loaded.ok) return loaded;
      const messages = setup.transcript.chain();
      const estimated = budget(window, messages);
      const shaped = await abortable(beforeRequest(setup.hooks, { system: window.system, messages, tools: window.tools }), setup.signal);
      const delivered = await abortable(materialize(setup.conversation, shaped.messages), setup.signal);
      return ok({ model: loaded.data, estimated, shaped, delivered });
    } finally { prep.end({}); }
  }

  function eagerBatch(model: Resolved): { tools: EagerTools<Outcome>; attempt: (spanId: string | null, restarts: number) => void } {
    const trace = currentTrace();
    let parent: string | null = null;
    const tools = eagerTools<Outcome>({ parallel: dispatch.parallel, limit: setup.concurrency, signal: setup.signal,
      start: (call, signal) => traceScope({ ...trace, parentSpanId: parent }, () => dispatch.run(call, model, signal)),
      dropped: call => { setup.emit({ kind: "tool_end", call, outcome: { id: call.id, ok: false, text: DISCARDED } }); } });
    return { tools, attempt: (spanId, restarts) => { parent = spanId; if (restarts > 0) tools.restart(); } };
  }

  async function ask(prepared: Prepared, eager: ReturnType<typeof eagerBatch>): Promise<{ turn: Turn; spanId: string | null }> {
    const { model, estimated, shaped, delivered } = prepared;
    let streamed = "";
    const asking = setup.spans.begin("model", model.model, null, crypto.randomUUID());
    let turn: Turn, spanId: string | null;
    counts.modelCalls++;
    try {
      ({ turn, spanId } = await completeRestarting(model.provider, {
        signal: setup.signal,
        trace: { purpose: "agent", spanId: asking.span.id },
        cacheScope: setup.transcript.path,
        model: model.model,
        settings: model.settings ?? undefined,
        system: shaped.system,
        maxTokens: replyCap(window, shaped.messages),
        messages: delivered,
        tools: shaped.tools,
        onText: text => { streamed += text; setup.emit({ kind: "text", text }); },
        onNotice: notice,
        onToolUse: call => { eager.tools.offer(call); },
      }, RESTART_WAIT_MS, eager.attempt));
    } catch (error) {
      asking.end({ error: cut(errorMessage(error), 200) });
      throw withModelHint(error, model);
    }
    asking.end(turn.usage === undefined ? { stop: turn.stop } : { stop: turn.stop, input: turn.usage.input, output: turn.usage.output, cached: turn.usage.cachedInput ?? 0 });
    setup.signal.throwIfAborted();
    if (turn.inputTokens !== undefined) window.measured = { input: turn.inputTokens, estimated, model: model.model };
    if (turn.usage !== undefined) setup.emit({ kind: "usage", model: model.model, input: turn.usage.input, cached: turn.usage.cachedInput ?? 0, output: turn.usage.output });
    await setup.transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: turn.content } });
    const text = turn.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
    if (text.length > 0) lastText = text;
    else if (streamed.trim().length > 0) lastText = streamed.trim();
    return { turn, spanId };
  }

  async function loop(): Promise<Result<null>> {
    const started = await readInbox([], true);
    if (setup.requireInput && !started) return ok(null);
    let pauses = 0, limits = 0;
    for (;;) {
      const prepared = await prepare(setup.compactRequested());
      if (!prepared.ok) return prepared;
      const model = prepared.data.model;
      const eager = eagerBatch(model);
      try {
        const { turn, spanId } = await ask(prepared.data, eager);
        const calls = turn.content.filter((block): block is ToolUse => block.type === "tool_use");
        if (turn.stop === "limit" && limits++ < 2) {
          notice("output limit reached; asking the model to continue in smaller pieces");
          await setup.transcript.append({ type: "message", inbox: [], message: { role: "user", content: calls.length > 0
            ? calls.map(call => ({ type: "tool_result", tool_use_id: call.id, is_error: true, content: "not run: the response was cut off at the output limit. Re-issue this call with complete arguments, in smaller pieces if needed." }))
            : "The response reached the output limit. Continue from where it stopped, in smaller pieces." } });
          continue;
        }
        if ((turn.stop === "pause" || (turn.stop === "tool_use" && calls.length === 0)) && pauses++ < 2) {
          await setup.transcript.append({ type: "message", inbox: [], message: { role: "user", content: "Continue the existing request within its current scope." } });
          continue;
        }
        if (turn.stop === "tool_use") {
          limits = 0;
          counts.toolCalls += calls.length;
          const results = await traceScope({ ...currentTrace(), parentSpanId: spanId }, () => scheduleTools(calls, dispatch.parallel, async (call): Promise<ToolResultBlockParam> => {
            const result = await (eager.tools.take(call) ?? dispatch.run(call, model, setup.signal));
            return { type: "tool_result", tool_use_id: call.id, content: result.content, ...(result.ok ? {} : { is_error: true }) };
          }, setup.concurrency));
          setup.signal.throwIfAborted();
          await readInbox(results, false);
          continue;
        }
        if (turn.stop !== "end") return fail(`model stopped (${turn.completion ?? turn.stop}); partial response kept`);
        if (await readInbox([], true)) continue;
        return ok(null);
      } finally { await eager.tools.discard(); }
    }
  }

  async function settle(): Promise<RunResult> {
    try {
      const outcome = await loop();
      return outcome.ok ? { status: "done", text: lastText, error: null } : { status: "failed", text: lastText, error: outcome.error };
    } catch (error) {
      if (setup.signal.aborted) return { status: "cancelled", text: lastText, error: null };
      return { status: "failed", text: lastText, error: errorMessage(error) };
    }
  }

  return {
    async run() {
      const started = performance.now(), spanId = crypto.randomUUID();
      const ids = { conversation: setup.conversation, agent: setup.agent, bubble: setup.bubble, traceId: setup.trace?.traceId ?? crypto.randomUUID() };
      counts.modelCalls = 0;
      counts.toolCalls = 0;
      try {
        const result = await traceScope({ ...ids, parentSpanId: spanId }, settle);
        await traceEvent({ kind: "agent", ...ids, spanId, parentSpanId: setup.trace?.parentSpanId ?? null, role: setup.role, status: result.status,
          durationMs: Math.round(performance.now() - started), ...counts });
        return result;
      } finally {
        await flushSpans();
      }
    },
  };
}

function textOnly(text: string): ContentBlockParam {
  return { type: "text", text };
}

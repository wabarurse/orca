import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { traceScope, NO_TRACE, type Turn } from "../api";
import { looksNative, modelCapabilities } from "../api/model";
import { errorMessage, fail, loadConfig, ok, type Result } from "../config";
import { inlineImage, type ImageSource } from "./images";
import { abortable, completeRestarting, withModelHint, type Resolved } from "./loop/agent";
import { replyCap, requireFits, type Window } from "./loop/budget";
import { resolveModel } from "./session";

export type AskInput = {
  text: string;
  images: ImageSource[];
  model: string | null;
  effort: string | null;
  system: string | null;
  signal: AbortSignal;
  notice: (text: string) => void;
  resolve: (() => Promise<Result<Resolved>>) | null;
};
export type Answer = { text: string; model: string; usage: { input: number; cached: number; output: number } | null };
export type AskFailure = { text: string; misuse: boolean };

const NO_CHAT = "";
const broken = (text: string): Result<never, AskFailure> => fail({ text, misuse: false });

async function choose(input: AskInput): Promise<Result<Resolved, AskFailure>> {
  const model = input.model ?? (await loadConfig()).model;
  const scripted = (process.env.ORCA_SCRIPTED ?? "").length > 0;
  if (!scripted && !looksNative(model)) return broken(`${model} runs in a provider plugin, and orca ask starts no plugins; pass --model with a Claude or OpenAI model`);
  const resolved = await (input.resolve ?? (() => resolveModel(NO_CHAT, model, input.effort)))();
  if (!resolved.ok) return broken(resolved.error);
  const efforts = modelCapabilities(model).effort;
  if (input.effort === null || efforts.some(e => e === input.effort)) return resolved;
  return fail({ text: efforts.length === 0 ? `${model} has no effort setting` : `effort ${input.effort} is unsupported for ${model}; choose ${efforts.join(", ")}`, misuse: true });
}

const usageOf = (usage: Turn["usage"]): Answer["usage"] => usage === undefined ? null : { input: usage.input, cached: usage.cachedInput ?? 0, output: usage.output };

async function request(input: AskInput, chosen: Resolved): Promise<Result<Answer, AskFailure>> {
  const messages: MessageParam[] = [{ role: "user", content: [...input.images.map(inlineImage), { type: "text", text: input.text }] }];
  const window: Window = { model: chosen.model, system: input.system ?? "", tools: [], contextLimit: chosen.contextLimit, measured: null };
  try {
    requireFits(window, messages, "the question");
    const { turn } = await traceScope({ ...NO_TRACE, agent: "ask" }, () => completeRestarting(chosen.provider, {
      signal: input.signal, trace: { purpose: "ask", spanId: crypto.randomUUID() }, model: chosen.model, settings: chosen.settings ?? undefined,
      ...(input.system === null ? {} : { system: input.system }), maxTokens: replyCap(window, messages), messages, tools: [], onText: () => undefined, onNotice: input.notice,
    }));
    if (turn.stop !== "end") return broken(`model stopped (${turn.completion ?? turn.stop})`);
    const text = turn.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
    return ok({ text, model: chosen.model, usage: usageOf(turn.usage) });
  } catch (error) { return broken(errorMessage(withModelHint(error, chosen))); }
}

export async function askModel(input: AskInput): Promise<Result<Answer, AskFailure>> {
  try {
    const chosen = await abortable(choose(input), input.signal);
    return chosen.ok ? await abortable(request(input, chosen.data), input.signal) : chosen;
  } catch (error) { return broken(errorMessage(error)); }
}

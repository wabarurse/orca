import type { MessageParam, Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import { contextWindow, routeOf } from "../../api/model";
import { chatReasoning } from "../../api/think-tags";

export type Measured = { input: number; estimated: number; model: string };

export type Window = {
  model: string;
  system: string;
  tools: ApiTool[];
  contextLimit: number | null;
  measured: Measured | null;
};

export const estimate = (value: unknown): number => {
  let images = 0;
  const serialized: unknown = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "object" && item !== null && "type" in item && item.type === "image") { images++; return { type: "image" }; }
    if (chatReasoning(item)) return { type: "thinking" };
    return item;
  });
  const text = typeof serialized === "string" ? serialized : "";
  return Math.ceil(Buffer.byteLength(text) / 3) + 32 + images * 6000;
};

export const limitOf = (window: Window): number =>
  contextWindow(window.contextLimit === null ? {} : { contextLimit: window.contextLimit }, window.model).limit;

export function budget(window: Window, messages: MessageParam[]): number {
  const estimated = estimate(messages) + estimate(window.system) + estimate(window.tools) + 1024;
  const measured = window.measured;
  return measured !== null && measured.model === window.model ? Math.max(estimated, measured.input + estimated - measured.estimated) : estimated;
}

export function outputCap(window: Window): number {
  const limit = limitOf(window);
  return Math.max(1, Math.min(64000, Math.floor(limit * 0.2), Math.floor(limit - 1)));
}

const MIN_REPLY = 8192;
const margin = (limit: number): number => Math.min(13_000, limit * 0.03);

export function inputRoom(limit: number, reserve: number): number {
  return limit - Math.min(reserve, MIN_REPLY) - margin(limit);
}

export function replyRoom(window: Window, messages: MessageParam[]): number {
  const limit = limitOf(window);
  return Math.max(1, Math.floor(limit - budget(window, messages) - margin(limit)));
}

export function replyCap(window: Window, messages: MessageParam[]): number {
  return Math.min(outputCap(window), replyRoom(window, messages));
}

export function summaryReplyCap(window: Window, messages: MessageParam[]): number {
  return routeOf(window.model)?.summaryRoom === "window" ? replyRoom(window, messages) : replyCap(window, messages);
}

export class ContextBlocked extends Error {}

export function fits(window: Window, messages: MessageParam[]): boolean {
  return budget(window, messages) <= inputRoom(limitOf(window), outputCap(window));
}

export function requireFits(window: Window, messages: MessageParam[], label: string): void {
  if (fits(window, messages)) return;
  const assumed = contextWindow(window.contextLimit === null ? {} : { contextLimit: window.contextLimit }, window.model);
  const cause = assumed.estimated ? ` No context window is known for the model ${JSON.stringify(window.model)}, so ${assumed.limit} tokens were assumed.` : "";
  throw new ContextBlocked(`context blocked: ${label} does not fit the model's window with room for a reply; choose a larger model or compact. The transcript is unchanged.${cause}`);
}

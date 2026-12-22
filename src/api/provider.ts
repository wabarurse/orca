
import type { ContentBlock, MessageParam, Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import { asRecord } from "../config";
import type { ProviderName } from "./auth";
import type { RequestSettings } from "./model";
import type { SearchRequest, SearchResult } from "./search";

export type Turn = {
  usage?: { input: number; cachedInput?: number | undefined; cacheWriteInput?: number; output: number; reasoning?: number | undefined };
  content: ContentBlock[];
  stop: "end" | "tool_use" | "limit" | "pause" | "refusal" | "error";
  inputTokens?: number | undefined;
  completion?: string;
};

export type StreamedToolUse = { id: string; name: string; input: Record<string, unknown> };

export function streamedToolUse(id: string, name: string, args: string): StreamedToolUse | null {
  if (id === "" || name === "") return null;
  let parsed: unknown;
  try { parsed = args.trim() === "" ? {} : JSON.parse(args); }
  catch { return null; }
  const input = Array.isArray(parsed) ? null : asRecord(parsed);
  return input === null ? null : { id, name, input };
}

export type ReplyFormat = { name: string; schema: Record<string, unknown> | null };

export type CompleteRequest = {
  trace?: { purpose: string; spanId: string | null };
  cacheScope?: string;
  signal?: AbortSignal;
  settings?: RequestSettings | undefined;
  model: string;
  system?: string;
  messages: MessageParam[];
  tools: ApiTool[];
  maxTokens: number;
  format?: ReplyFormat | null;
  onText: (delta: string) => void;
  onNotice?: (text: string) => void;
  onToolUse?: (call: StreamedToolUse) => void;
};

export type Provider = {
  name: ProviderName;
  account?: string;
  complete(req: CompleteRequest): Promise<Turn>;
  search?(req: SearchRequest): Promise<SearchResult>;
  models(): Promise<string[]>;
};

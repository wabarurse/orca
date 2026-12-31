
import type { ContentBlock, MessageParam, Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import type { RequestSettings } from "./model";
import type { SearchRequest, SearchResult } from "./search";

export type Turn = {
  usage?: { input: number; cachedInput?: number | undefined; cacheWriteInput?: number; output: number; reasoning?: number | undefined };
  content: ContentBlock[];
  stop: "end" | "tool_use" | "limit" | "pause" | "refusal" | "error";
  inputTokens?: number | undefined;
  completion?: string;
};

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
};

export type Provider = {
  name: string;
  account?: string;
  complete(req: CompleteRequest): Promise<Turn>;
  search?(req: SearchRequest): Promise<SearchResult>;
  models(): Promise<string[]>;
};

export type RetryEvent = { reason: "http" | "transport"; attempt: number; nextRetryAt: number };

export type ProviderRequest = {
  model: string;
  profile: string;
  system: string | null;
  messages: MessageParam[];
  tools: ApiTool[];
  maxTokens: number;
  format: ReplyFormat | null;
  settings: RequestSettings | null;
  cacheScope: string | null;
  signal: AbortSignal;
};

export type ProviderStream = {
  text: (delta: string) => void;
  token: () => void;
  notice: (text: string) => void;
  retry: (event: RetryEvent) => void;
};

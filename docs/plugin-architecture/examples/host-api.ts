import type { Result } from "orca/plugin";

export type { Result };

export type Role = "orchestrator" | "worker";
export type Scope = "conversation" | "bubble" | "global";
export type Tone = "normal" | "good" | "warn" | "bad" | "dim";

export type Disposable = { dispose: () => void };

export type Caller = { agent: string; role: Role; branch: string | null; cwd: string; signal: AbortSignal };

export type ToolView = { summary: string; failed: boolean; fold: string | null };
export type ToolReply = { ok: boolean; text: string; view: ToolView | null };

export type Span = { text: string; tone: Tone; bold: boolean; link: string | null };
export type Part =
  | { kind: "text"; spans: Span[] }
  | { kind: "fields"; rows: { key: string; value: string; tone: Tone }[] }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "status"; label: string; tone: Tone }
  | { kind: "progress"; label: string; done: number; total: number }
  | { kind: "buttons"; buttons: { label: string; command: string; args: string[] }[] };
export type Box = { title: string; parts: Part[]; model: string | null };

export type Row = { id: string; name: string; status: string; info: string; tone: Tone };
export type Section = { title: string; lines: string[] };

export type ToolCall = { tool: string; input: Record<string, unknown>; caller: Caller };

export type CoreEvents = {
  "core/tool.before": {
    payload: ToolCall;
    answer: { action: "allow" } | { action: "block"; reason: string } | { action: "rewrite"; input: Record<string, unknown> } | { action: "ask"; question: string };
  };
  "core/tool.after": {
    payload: ToolCall & { ok: boolean; text: string };
    answer: { action: "keep" } | { action: "append"; text: string } | { action: "replace"; ok: boolean; text: string };
  };
  "core/memory.collect": { payload: { agent: string }; answer: { title: string; text: string } };
  "core/retention.settled": { payload: { tab: string }; answer: { items: { id: string; at: string; path: string | null }[] } };
  "core/retention.purge": { payload: { tab: string; ids: string[] }; answer: null };
  "core/agent.stopped": { payload: { agent: string; role: Role; branch: string; state: string }; answer: null };
  "core/conversation.removing": { payload: { conversation: string }; answer: null };
};

export type Event = { payload: unknown; answer: unknown };

export type Contract = {
  tools: Record<string, unknown>;
  commands: Record<string, null>;
  tabs: Record<string, null>;
  status: Record<string, null>;
  sends: Record<string, Event>;
  hears: Record<string, Event>;
};

export type Ui = {
  confirm: (question: string) => Promise<boolean>;
  pick: (title: string, options: string[]) => Promise<number | null>;
  input: (prompt: string, initial: string) => Promise<string | null>;
};

export type Host<C extends Contract> = {
  plugin: string;
  conversation: string;
  data: (scope: Scope) => Promise<Result<string>>;
  tool: <N extends keyof C["tools"] & string>(name: N, run: (input: C["tools"][N], caller: Caller) => Promise<ToolReply>) => Disposable;
  on: <N extends keyof C["hears"] & string>(event: N, run: (payload: C["hears"][N]["payload"], from: string) => Promise<C["hears"][N]["answer"]>) => Disposable;
  send: <N extends keyof C["sends"] & string>(event: N, payload: C["sends"][N]["payload"]) => Promise<Result<C["sends"][N]["answer"]>>;
  box: <N extends keyof C["sends"] & string>(event: N, show: (payload: C["sends"][N]["payload"]) => Box) => Disposable;
  command: <N extends keyof C["commands"] & string>(name: N, run: (args: string[], ui: Ui) => Promise<Result<string>>) => Disposable;
  tab: <N extends keyof C["tabs"] & string>(id: N, provider: { rows: () => Promise<Row[]>; details: (row: string) => Promise<Section[]> }) => Disposable;
  status: <N extends keyof C["status"] & string>(id: N, count: () => Promise<number | null>) => Disposable;
  every: (ms: number, run: () => Promise<void>) => Disposable;
  tell: (agent: string, text: string) => Promise<void>;
};

export type Activate<C extends Contract> = (host: Host<C>) => Promise<void>;

import { currentTrace, traceScope } from "../../api";
import { asRecord, errorMessage, traceEvent, type ToolError } from "../../config";
import { linksFor } from "../plugins/context";
import { cut, type Spans } from "../spans";
import { ToolRefusal, type Tool, type ToolContext, type ToolResult } from "../tools/registry";
import { toolArgs } from "../toolview";
import type { AgentEvent, ToolCall } from "../types";
import { afterTool, beforeTool, type LoopHooks } from "./hooks";

type ToolModel = Pick<ToolContext, "model" | "provider" | "settings">;
export type Outcome = { ok: boolean; content: ToolResult };

const SAVED = /\[full output: /;
const TRUNCATED = /\[full output: |\[output limit reached|saved output is incomplete\]|\[cut here: lines /;

const SAVED = /\[full output: /;
const TRUNCATED = /\[full output: |\[output limit reached|saved output is incomplete\]|\[cut here: lines /;

export type ToolDispatchSetup = Omit<ToolContext, keyof ToolModel | "callId" | "links"> & {
  tools: Tool[];
  hooks: LoopHooks;
  emit: (event: AgentEvent) => void;
  spans: Spans;
};

function toolError(ok: boolean, known: ToolError | null, refused: string | null, text: string): ToolError | null {
  if (ok) return null;
  if (known !== null) return known;
  return refused !== null || text.startsWith("refused:") ? "refused" : "failed";
}

export function createToolDispatch(setup: ToolDispatchSetup): {
  parallel: (call: ToolCall) => boolean;
  run: (call: ToolCall, model: ToolModel, signal: AbortSignal) => Promise<Outcome>;
} {
  const byName = new Map(setup.tools.map(tool => [tool.spec.name, tool]));
  return {
    parallel: call => byName.get(call.name)?.parallel(asRecord(call.input) ?? {}) ?? false,
    async run({ id, name, input }, { model, provider, settings }, signal) {
      signal.throwIfAborted();
      const call = { id, name, input };
      setup.emit({ kind: "tool_start", call });
      const args = toolArgs(name, input);
      const timing = setup.spans.begin("tool", args.length > 0 ? `${name}: ${cut(args, 80)}` : name, null, id);
      const started = performance.now(), trace = currentTrace();
      const tool = byName.get(name);
      const readOnly = tool?.parallel(asRecord(input) ?? {}) ?? false;
      const done = { traced: false };
      const record = (ok: boolean, error: ToolError | null, text: string): Promise<void> => {
        done.traced = true;
        return traceEvent({ kind: "tool", ...trace, spanId: id, tool: name, readOnly, ok, error, durationMs: Math.round(performance.now() - started),
          resultBytes: Buffer.byteLength(text), truncated: TRUNCATED.test(text), savedToFile: SAVED.test(text) });
      };
      try {
        let result: Outcome;
        let refused: string | null = null, error: ToolError | null = null;
        if (tool === undefined) { result = { ok: false, content: `unknown tool: ${name}` }; error = "unknown-tool"; }
        else {
          const decision = await beforeTool(setup.hooks, name, asRecord(input) ?? {}, question =>
            setup.spans.time("wait-inbox", "user confirmation", () => setup.runtime.confirm(question), yes => ({ answer: yes ? "yes" : "no" })));
          if (decision.action === "block") { result = { ok: false, content: decision.reason }; error = "blocked"; }
          else {
            signal.throwIfAborted();
            const ctx: ToolContext = { conversation: setup.conversation, agent: setup.agent, role: setup.role, branch: setup.branch,
              cwd: setup.cwd, data: setup.data, trusted: setup.trusted, pluginSkills: setup.pluginSkills, guard: setup.guard,
              signal, runtime: setup.runtime, callId: id, model, provider, settings, links: linksFor(setup.conversation, "core") };
            try {
              const content = await traceScope({ ...trace, parentSpanId: id }, () => tool.run(decision.input, ctx));
              result = { ok: !(typeof content === "string" && content.startsWith("refused:")), content };
            } catch (cause) {
              if (signal.aborted) throw cause;
              result = { ok: false, content: errorMessage(cause) };
              if (cause instanceof ToolRefusal) refused = cause.rule;
            }
            if (refused === null) result = await afterTool(setup.hooks, name, decision.input, result);
          }
        }
        timing.end({ tool: name, ok: result.ok ? "yes" : "no", ...(refused === null ? {} : { refused }) });
        const text = typeof result.content === "string" ? result.content : result.content.map(block => block.type === "text" ? block.text : "[image]").join("\n");
        await record(result.ok, toolError(result.ok, error, refused, text), text);
        setup.emit({ kind: "tool_end", call, outcome: { id, ok: result.ok, text } });
        return result;
      } finally {
        timing.end({ tool: name, ok: "interrupted" });
        if (!done.traced) await record(false, "interrupted", "");
      }
    },
  };
}

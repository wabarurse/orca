import { errorMessage, fail, ok, paths, type Result } from "../../config";
import type { Provider } from "../../api/provider";
import { createToolDispatch } from "../loop/dispatch";
import { spanRecorder } from "../spans";
import type { Runtime, ToolResult } from "../tools/registry";
import type { Role } from "../types";
import type { RegistryPlugin } from "./plugin";
import { enabledOf, hostRegistry, remoteContext, remoteHooks, remoteTool } from "./remote";

export const USER_AGENT = "user";
const USER_ROLE: Role = "orchestrator";

const NO_MODEL: Provider = { name: "none", complete: async () => { throw new Error("a tool the user runs has no model"); }, models: async () => [] };

const userRuntime = (confirm: (question: string) => Promise<boolean>): Runtime => ({
  spawn: async () => { throw new Error("a tool the user runs cannot spawn agents"); },
  agents: async () => [],
  stop: async () => "",
  show: async () => "",
  confirm,
});

const cancelled = (signal: AbortSignal): boolean => signal.aborted;

export type UserCall = { conversation: string; plugin: RegistryPlugin; tool: string; input: Record<string, unknown>; cwd: string; confirm: (question: string) => Promise<boolean>; signal: AbortSignal };

const contentText = (content: ToolResult): string => typeof content === "string" ? content : content.map(block => block.type === "text" ? block.text : "[image]").join("\n");

export async function userTool({ conversation, plugin: asked, tool, input, cwd, confirm, signal }: UserCall): Promise<Result<string>> {
  const registry = await hostRegistry(conversation);
  if (!registry.ok) return fail(`${tool} was not run: ${registry.error}`);
  const enabled = enabledOf(registry.data);
  const plugin = enabled.find(candidate => candidate.name === asked.name);
  if (plugin === undefined) return fail(`${tool} was not run: plugin ${asked.name} is not enabled in this chat`);
  const entry = plugin.manifest.contributes.tools.find(candidate => candidate.name === tool);
  if (entry === undefined) return fail(`${plugin.name} has no tool ${tool}`);
  if (!entry.roles.includes(USER_ROLE)) return fail(`${tool} was not run: plugin ${plugin.name} offers it to ${entry.roles.join(", ")} only, and the user acts as ${USER_ROLE}`);
  if (signal.aborted) return fail(`${tool} was cancelled`);
  const hooks = remoteHooks(conversation, enabled, USER_ROLE, name => remoteContext(conversation, name, USER_AGENT, USER_ROLE, null, cwd));
  const dispatch = createToolDispatch({
    conversation, agent: USER_AGENT, role: USER_ROLE, branch: null, cwd, data: paths.data(conversation), trusted: false, pluginSkills: [], guard: [], signal,
    runtime: userRuntime(confirm), tools: [remoteTool(conversation, plugin.name, entry)], hooks, emit: () => undefined, spans: spanRecorder(conversation, USER_AGENT, () => undefined),
  });
  try {
    const result = await dispatch.run({ id: `ui-${crypto.randomUUID()}`, name: tool, input }, { model: "", provider: NO_MODEL, settings: null }, signal);
    return result.ok ? ok(contentText(result.content)) : fail(contentText(result.content));
  } catch (error) {
    return fail(cancelled(signal) ? `${tool} was cancelled` : `${tool} failed: ${errorMessage(error)}`);
  }
}

import { fail, ok, paths, type Result } from "../../config";
import type { Provider } from "../../api/provider";
import { createToolDispatch } from "../loop/dispatch";
import { spanRecorder } from "../spans";
import type { Runtime } from "../tools/registry";
import type { RegistryPlugin } from "./plugin";
import { enabledOf, hostRegistry, remoteContext, remoteHooks, remoteTool } from "./remote";

export const USER_AGENT = "user";

const NO_MODEL: Provider = { name: "none", complete: async () => { throw new Error("a tool the user runs has no model"); }, models: async () => [] };

const userRuntime = (confirm: (question: string) => Promise<boolean>): Runtime => ({
  spawn: async () => { throw new Error("a tool the user runs cannot spawn agents"); },
  agents: async () => [],
  stop: async () => "",
  show: async () => "",
  confirm,
});

export async function userTool(conversation: string, plugin: RegistryPlugin, tool: string, input: Record<string, unknown>, cwd: string, confirm: (question: string) => Promise<boolean>): Promise<Result<string>> {
  const entry = plugin.manifest.contributes.tools.find(candidate => candidate.name === tool);
  if (entry === undefined) return fail(`${plugin.name} has no tool ${tool}`);
  const registry = await hostRegistry(conversation);
  if (!registry.ok) return fail(`${tool} was not run: ${registry.error}`);
  const hooks = remoteHooks(conversation, enabledOf(registry.data), "orchestrator", name => remoteContext(conversation, name, USER_AGENT, "orchestrator", null, cwd));
  const signal = new AbortController().signal;
  const dispatch = createToolDispatch({
    conversation, agent: USER_AGENT, role: "orchestrator", branch: null, cwd, data: paths.data(conversation), trusted: false, pluginSkills: [], guard: [], signal,
    runtime: userRuntime(confirm), tools: [remoteTool(conversation, plugin.name, entry)], hooks, emit: () => undefined, spans: spanRecorder(conversation, USER_AGENT, () => undefined),
  });
  const result = await dispatch.run({ id: `ui-${crypto.randomUUID()}`, name: tool, input }, { model: "", provider: NO_MODEL, settings: null }, signal);
  const text = typeof result.content === "string" ? result.content : result.content.map(block => block.type === "text" ? block.text : "[image]").join("\n");
  return result.ok ? ok(text) : fail(text);
}

import { fail, ok, type Result } from "../../config";
import { usableServer } from "../mcp/config";
import { mcpFor, type McpGrant } from "./mcp";
import { coreTools } from "./mount";
import { CORE_TOOL_NAMES, CORE_TOOLS, type Tool } from "./registry";

export type ToolLock = { tools: string[]; servers: McpGrant[] };

const SERVER = /^mcp:([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\/(.+))?$/;
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;
const repeated = (names: string[]): string | null => names.find((name, at) => names.indexOf(name) !== at) ?? null;

function serverGrant(item: string): Result<McpGrant> {
  const match = SERVER.exec(item), server = match?.[1];
  if (server === undefined) return fail(`${JSON.stringify(item)} is not mcp:<server> or mcp:<server>/<tool>+<tool>`);
  const list = match?.[2];
  if (list === undefined) return ok({ server, tools: null });
  const tools = list.split("+");
  const bad = tools.find(tool => !TOOL.test(tool));
  if (bad !== undefined) return fail(`${JSON.stringify(bad)} in ${item} is not a tool name`);
  const twice = repeated(tools);
  return twice === null ? ok({ server, tools }) : fail(`${twice} is named twice in ${item}`);
}

function builtinProblem(name: string): string | null {
  if (name === "mcp") return "mcp needs a server: mcp:<server> or mcp:<server>/<tool>+<tool>";
  if (name === "subagent") return "subagent cannot be allowed: the agents it starts would not be held to this list";
  if (!CORE_TOOL_NAMES.includes(name)) return `unknown tool ${JSON.stringify(name)}; built-in tools: ${CORE_TOOLS.orchestrator.filter(tool => tool !== "mcp" && tool !== "subagent").join(", ")}, mcp:<server>`;
  return CORE_TOOLS.orchestrator.includes(name) ? null : `the orchestrator has no ${name} tool`;
}

export function parseToolLock(list: string): Result<ToolLock> {
  const lock: ToolLock = { tools: [], servers: [] };
  for (const item of list.split(",")) {
    if (item.startsWith("mcp:")) {
      const grant = serverGrant(item);
      if (!grant.ok) return grant;
      lock.servers.push(grant.data);
      continue;
    }
    const problem = builtinProblem(item);
    if (problem !== null) return fail(problem);
    lock.tools.push(item);
  }
  const twice = repeated([...lock.tools, ...lock.servers.map(grant => `mcp:${grant.server}`)]);
  return twice === null ? ok(lock) : fail(`${twice} is named twice`);
}

export function missingServer(lock: ToolLock): string | null {
  return lock.servers.find(grant => !usableServer(grant.server).ok)?.server ?? null;
}

function guarded(tool: Tool, refusal: (input: Record<string, unknown>) => string | null): Tool {
  return { ...tool, async run(input, ctx) {
    const reason = refusal(input);
    if (reason !== null) throw new Error(`refused: ${reason}`);
    return tool.run(input, ctx);
  } };
}

function narrowed(name: string, tool: Tool, lock: ToolLock): Tool {
  if (name === "notebook" && !lock.tools.includes("read"))
    return guarded(tool, input => input.path === undefined ? null : "this run cannot read files; put the text in content");
  if (name === "inbox")
    return guarded(tool, input => typeof input.to === "string" && input.to.trim() === "user" ? null : "this run can only message user");
  return tool;
}

export function lockedTools(lock: ToolLock): Tool[] {
  const tools = CORE_TOOLS.orchestrator.flatMap(name => {
    const tool = coreTools[name];
    return tool !== undefined && lock.tools.includes(name) ? [narrowed(name, tool, lock)] : [];
  });
  return lock.servers.length === 0 ? tools : [...tools, mcpFor(lock.servers)];
}

import { put } from "../inbox";
import { imageFile } from "../images";
import { listConversations } from "../conversations";
import { agentNames, cleanedBranch, listRuns, readRun, running, spawning } from "../runner/runs";
import type { Tool, ToolContext } from "./registry";

const ADDRESS = /^(orchestrator|user|[a-z][a-z0-9]*-[\w.-]+)$/;

const NAMES_SHOWN = 5;
const CHATS_SHOWN = 3;

async function runningNames(ctx: ToolContext): Promise<string> {
  const others = (await listRuns(ctx.conversation)).filter(run => run.agent !== "orchestrator" && run.agent !== ctx.agent);
  const names = (await Promise.all(others.map(async run => await running(run) ? [run.agent] : []))).flat().reverse();
  if (names.length === 0) return "no other agent is running here";
  const left = names.length - NAMES_SHOWN;
  return `running here: ${names.slice(0, NAMES_SHOWN).join(", ")}${left > 0 ? ` and ${left} more` : ""}`;
}

async function elsewhere(ctx: ToolContext, to: string): Promise<string> {
  const chats = (await listConversations()).map(chat => chat.id).filter(id => id !== ctx.conversation);
  if (chats.includes(to)) return `; it is another chat, reach it with orca msg "text" --conversation ${to}`;
  const owners = chats.filter(id => agentNames(id).has(to)).slice(0, CHATS_SHOWN);
  const [first] = owners;
  if (first === undefined) return "";
  return `; an agent of that name belongs to ${owners.join(", ")}, reach that chat's orchestrator with orca msg "text" --conversation ${owners.length === 1 ? first : "<id>"}`;
}

async function refuseUnknown(ctx: ToolContext, to: string): Promise<void> {
  if (await spawning(ctx.conversation, to) || agentNames(ctx.conversation).has(to)) return;
  throw new Error(`not sent: no agent ${to} in this chat (${await runningNames(ctx)})${await elsewhere(ctx, to)}`);
}

async function notRunning(conversation: string, agent: string): Promise<{ state: string; branch: string } | null> {
  const run = await readRun(conversation, agent);
  const cleaned = run === null ? cleanedBranch(conversation, agent) : null;
  if (cleaned !== null) return { state: "ended; orca clean removed its old transcript and record", branch: cleaned };
  if (run === null || await running(run)) return null;
  return { state: run.endedAt === null ? `no live process, last state ${run.state}` : `${run.state} at ${run.endedAt}`, branch: run.branch };
}

export const inbox: Tool = {
  parallel: () => false,
  spec: { name: "inbox", description: "Send a message to another agent of this chat. to: \"orchestrator\" (a worker's report: outcome, changed files, checks, failures, decisions needed), \"user\" (shown in the user's chat; use it to show images by id), or an agent id such as worker-fix-login (queued for it; it reads the message after its current tool batch). A message never starts or resumes an agent: use subagent spawn for that. Keep reports within 2000 characters; put long evidence in the notebook and cite the page id.",
    input_schema: { type: "object", properties: {
      to: { type: "string" },
      text: { type: "string" },
      images: { type: "array", maxItems: 4, items: { type: "string" }, description: "Image ids of this conversation to send with the message." },
    }, required: ["to", "text"] } },
  async run(input, ctx) {
    const to = typeof input.to === "string" ? input.to.trim() : "";
    const text = typeof input.text === "string" ? input.text : "";
    if (!ADDRESS.test(to)) throw new Error("to must be orchestrator, user or an agent id");
    if (to === ctx.agent) throw new Error("an agent cannot message itself");
    if (text.trim().length === 0) throw new Error("text must be non-empty");
    const images = Array.isArray(input.images) ? input.images.filter((id): id is string => typeof id === "string") : [];
    for (const id of images) if (imageFile(ctx.conversation, id) === null) throw new Error(`no image ${id} in this conversation`);
    const toAgent = to !== "orchestrator" && to !== "user";
    if (toAgent) await refuseUnknown(ctx, to);
    await put(ctx.conversation, to, ctx.agent, text, { images, delivery: "steer" });
    const ended = toAgent ? await notRunning(ctx.conversation, to) : null;
    if (ended === null) return `sent to ${to}`;
    return `queued for ${to}, which is not running (${ended.state}): it reads the message only when subagent spawn on its branch ${ended.branch} continues it`;
  },
};

import { listConversations, readConversation } from "../conversations";
import type { AgentListing, Tool } from "./registry";

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

const given = (value: unknown): string | null => typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const ENDED_SHOWN = 20;

function ago(at: string | null, now: number): string | null {
  const then = at === null ? Number.NaN : Date.parse(at);
  if (!Number.isFinite(then)) return null;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
}

const count = (n: number): string => `ended subagent${n === 1 ? "" : "s"}`;

function listAgents(all: AgentListing[], withEnded: boolean, now: number): string {
  if (all.length === 0) return "no subagents";
  const active = all.filter(a => a.active);
  const ended = all.filter(a => !a.active).sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));
  const shown = withEnded ? ended.slice(0, ENDED_SHOWN) : [];
  const row = (a: AgentListing) => ({ agent: a.agent, bundle: a.bundle, branch: a.branch, state: a.state, model: a.model ?? "default", ...(a.effort !== null ? { effort: a.effort } : {}), lastTool: a.lastTool,
    startedAt: a.startedAt, endedAt: a.endedAt, ...(a.active ? { logChanged: ago(a.logAt, now) } : {}), log: a.log });
  const left = ended.length - shown.length;
  const note = withEnded ? (left > 0 ? `${left} more ${count(left)} not shown` : null) : (ended.length > 0 ? `${ended.length} ${count(ended.length)} left out; list with ended=true shows the newest ${ENDED_SHOWN}` : null);
  return [active.length + shown.length > 0 ? JSON.stringify([...active, ...shown].map(row)) : "no active subagents", ...(note !== null ? [note] : [])].join("\n");
}

export const subagent: Tool = {
  parallel: input => input.action === "list" || input.action === "siblings",
  spec: { name: "subagent", description: "Delegate and inspect work. spawn: start a bundle (worker by default, or a plugin's bundle) on a branch with a brief: the outcome, acceptance criteria, scope, the user's preferences, prior attempts and evidence, not the full history. In a Git checkout the branch gets its own worktree from the default branch. Spawning the same branch again continues that agent with the new brief (corrections, review feedback), keeping its workspace and context; fresh=true starts its context over. A running agent gets the brief as a message instead. list: active subagents with state, last tool, log path and when the log last changed; ended=true adds the ended ones, newest first. stop: stop one. siblings: the other conversations sharing this bubble or folder. runner: where a spawned agent runs (plain, tmux, rex: the ones on in this bubble), when the user asks; it otherwise follows /mux. model, effort: only when the user asks or the task clearly needs a different model; otherwise the agent uses the default model (/model), and a respawn keeps what it was given. show: open a running agent's window for the user (in Rex, beside their orca pane; again to put it back). For a review, spawn a worker with a review brief. A worker reports through inbox; a spawn is not a result.",
    input_schema: { type: "object", properties: {
      action: { type: "string", enum: ["spawn", "list", "stop", "show", "siblings"] },
      bundle: { type: "string", description: "spawn: worker (default) or a plugin bundle." },
      branch: { type: "string", description: "spawn: the branch (and agent name), e.g. fix-login." },
      brief: { type: "string" },
      fresh: { type: "boolean" },
      ended: { type: "boolean", description: "list: also the newest ended subagents." },
      images: { type: "array", maxItems: 4, items: { type: "string" } },
      agent: { type: "string", description: "stop, show: the agent id from list." },
      runner: { type: "string", description: "spawn: plain, tmux or rex; only when the user asks where it should run." },
      model: { type: "string", description: "spawn: a model id; omit to use the default model." },
      effort: { type: "string", description: "spawn: an effort level the model supports; omit for its default." },
    }, required: ["action"] } },
  async run(input, ctx) {
    if (input.action === "list") return listAgents(await ctx.runtime.agents(), input.ended === true, Date.now());
    if (input.action === "stop") {
      if (typeof input.agent !== "string") throw new Error("stop needs an agent id");
      return ctx.runtime.stop(input.agent);
    }
    if (input.action === "show") {
      if (typeof input.agent !== "string") throw new Error("show needs an agent id");
      return ctx.runtime.show(input.agent);
    }
    if (input.action === "siblings") {
      const self = await readConversation(ctx.conversation);
      const others = (await listConversations()).filter(c => c.id !== ctx.conversation && self !== null && ((self.bubble !== null && c.bubble === self.bubble) || c.directory === self.directory));
      return others.length === 0 ? "no sibling conversations" : others.map(c => `- ${c.id} ${c.name} (${c.directory}${c.bubble === self?.bubble && c.bubble !== null ? ", same bubble" : ""})`).join("\n");
    }
    if (input.action !== "spawn") throw new Error("unknown subagent action");
    if (ctx.role !== "orchestrator") throw new Error("only the orchestrator starts subagents; ask it through inbox");
    const branch = typeof input.branch === "string" ? input.branch.trim() : "";
    if (!BRANCH.test(branch) || branch.includes("..")) throw new Error("branch must be a simple branch name");
    const brief = typeof input.brief === "string" ? input.brief : "";
    if (brief.trim().length === 0) throw new Error("spawn needs a brief");
    const info = await ctx.runtime.spawn({ bundle: typeof input.bundle === "string" && input.bundle.length > 0 ? input.bundle : "worker", branch, brief,
      fresh: input.fresh === true, images: Array.isArray(input.images) ? input.images.filter((id): id is string => typeof id === "string") : [],
      runner: typeof input.runner === "string" && input.runner.length > 0 ? input.runner : null, model: given(input.model), effort: given(input.effort) });
    return `${info.agent} ${info.delivered ? "got the brief as a message" : "started"} (bundle ${info.bundle}, model ${info.model ?? "default"}${info.effort !== null ? `, effort ${info.effort}` : ""}, log ${info.log})`;
  },
};

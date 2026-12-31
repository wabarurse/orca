import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, paths } from "../../../config";
import { DATA_SENTENCE } from "../../bubbles";
import { commandEnv, currentCommand, heldText, HOLD_MS, waitWhileHeld } from "../../guard/gate";
import { commandStarted, heldBack, stopReason } from "../../guard/registry";
import { ToolRefusal, type Tool } from "../registry";
import { refusal } from "./guard";
import { artifactsPath } from "../path";
import { hint } from "./hints";
import { alwaysRuns } from "./cleanup";
import { readOnly } from "./readonly";
import { pathWithRipgrep } from "./ripgrep";

export const MAX_TIMEOUT_MS = 10 * 60 * 1000;

export function truncateMiddle(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${bytes.subarray(0, half).toString()}\n...[truncated ${bytes.length - half * 2} bytes]...\n${bytes.subarray(-half).toString()}`;
}

const TAIL_SHARE = 3;

function truncateKeepingTail(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const head = Math.floor(max / (TAIL_SHARE + 1)), tail = max - head;
  return `${bytes.subarray(0, head).toString()}\n...[truncated ${bytes.length - max} bytes]...\n${bytes.subarray(-tail).toString()}`;
}

function killGroup(pid: number): void {
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

export function agentEnv(conversation: string, agent: string, data: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { ...env, PATH: pathWithRipgrep(env.PATH ?? ""), ORCA_DATA: data, ORCA_CONVERSATION: conversation, ORCA_AGENT: agent, ORCA_ARTIFACTS: artifactsPath(conversation, agent) };
}

async function untilReleased(command: string, signal: AbortSignal): Promise<void> {
  const held = alwaysRuns(command) ? null : await waitWhileHeld(signal, HOLD_MS);
  if (held !== null) throw new ToolRefusal("memory-guard", heldText(`this command (it waited ${String(HOLD_MS / 1000)} s)`, held));
}

function stopNotes(id: string): string[] {
  const why = stopReason(id);
  return why === null ? [] : [`[stopped by orca's guard: ${why}. Do not run it again as it was; find out why and do less at once]`];
}

export function pluginAgentEnv(conversation: string, agent: string, data: string): Record<string, string> {
  const command = currentCommand();
  const held = command !== null && alwaysRuns(command) ? null : heldBack();
  if (held !== null) throw new Error(heldText("this command", held));
  return { ...agentEnv(conversation, agent, data), ...commandEnv({ conversation, agent, label: command ?? "started by a plugin tool", tool: "plugin" }).env };
}

export const bash: Tool = {
  parallel: input => typeof input.command === "string" && readOnly(input.command),
  spec: {
    name: "bash",
    description: `Run a non-interactive shell command in the working directory; every call is a fresh shell already there (no cd into it; cd and exports do not carry over). Some commands are refused with a replacement (recursive grep → rg, editors, unbounded git log/diff, secrets, broad deletes and hard resets, sudo, curl|sh). Change files with edit or write rather than sed -i. Set timeout_ms (default and maximum 600000) for checks that may stall. Use web_search to look things up, curl only for a known URL. Save evidence (screenshots, logs) in $ORCA_ARTIFACTS. ${DATA_SENTENCE} Large output is saved whole and the result shows its head, tail and path. Send independent read-only commands together in one response; they run concurrently.`,
    input_schema: { type: "object", properties: {
      command: { type: "string" },
      timeout_ms: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS },
    }, required: ["command"] },
  },
  async run(input, ctx) {
    const command = typeof input.command === "string" ? input.command : "";
    if (command.trim().length === 0) throw new Error("command must be a non-empty string");
    const refused = refusal(ctx.guard, input, ctx.cwd);
    if (refused !== null) throw new ToolRefusal(refused.id, refused.text);
    const timeoutMs = typeof input.timeout_ms === "number" && input.timeout_ms > 0 ? Math.min(MAX_TIMEOUT_MS, Math.floor(input.timeout_ms)) : MAX_TIMEOUT_MS;
    const config = await loadConfig();
    await untilReleased(command, ctx.signal);
    const tracked = commandEnv({ conversation: ctx.conversation, agent: ctx.agent, label: command, tool: "bash" });
    const env = { ...agentEnv(ctx.conversation, ctx.agent, ctx.data), ...tracked.env };
    await mkdir(env.ORCA_ARTIFACTS ?? ctx.cwd, { recursive: true });
    const proc = Bun.spawn(["bash", "-c", `exec 2>&1\n${command}`], { cwd: ctx.cwd, env, stdout: "pipe", stdin: "ignore", detached: true });
    commandStarted(tracked.id, proc.pid);
    let limited = false;
    const deadline = { passed: false };
    const timer = setTimeout(() => { deadline.passed = true; killGroup(proc.pid); }, timeoutMs);
    const abort = (): void => { killGroup(proc.pid); };
    ctx.signal.addEventListener("abort", abort, { once: true });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for await (const chunk of proc.stdout) {
        const room = config.maxToolOutputBytes - bytes;
        if (room <= 0) { limited = true; killGroup(proc.pid); break; }
        const part = chunk.subarray(0, room);
        chunks.push(part);
        bytes += part.length;
      }
      await proc.exited;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", abort);
    }
    ctx.signal.throwIfAborted();
    const output = Buffer.concat(chunks).toString("utf8");
    const notes = stopNotes(tracked.id);
    const nudge = hint(command);
    if (nudge !== undefined) notes.push(nudge);
    if (limited) notes.push("[output limit reached; command terminated; saved output is incomplete]");
    if (deadline.passed) notes.push(`[timed out after ${timeoutMs / 1000}s; saved output is incomplete]`);
    const code = proc.exitCode ?? -1;
    if (code !== 0 && !deadline.passed) notes.push(`[exit ${code}]`);
    let shown = output;
    if (Buffer.byteLength(output) > config.maxToolResultBytes) {
      const dir = join(paths.conversation(ctx.conversation), "tool-outputs");
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${crypto.randomUUID()}.txt`);
      await Bun.write(file, output);
      shown = truncateKeepingTail(output, Math.min(4096, config.maxToolResultBytes));
      notes.push(`[full output: ${file}; read or rg it for any part]`);
    }
    return [shown.replace(/\n$/, ""), ...notes].filter(part => part.length > 0).join("\n");
  },
};

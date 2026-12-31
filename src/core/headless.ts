import { startGuard } from "./guard/guard";
import { mkdir } from "node:fs/promises";
import { warmProvider } from "../api";
import { modelNameProblem } from "../api/model";
import { errorMessage, fail, loadConfig, ok, paths, type Result } from "../config";
import { settleBubble } from "./bubbles";
import { createConversation, deleting, readConversation, saveConversation, type Conversation } from "./conversations";
import { lockPath } from "./daemon/channel";
import { hostRegistry } from "./host/remote";
import { pending, put } from "./inbox";
import { tryStorageLock } from "./lock";
import { missingAccount, missingAccountText } from "./missing-account";
import type { RollingCompactor } from "./loop/rolling";
import { runtimeFor } from "./runner/runtime";
import { listRuns, live, updateRun } from "./runner/runs";
import { openSession } from "./session";
import { openTranscript } from "./transcript";
import { flushSpans, phaseTracker, spanRecorder } from "./spans";
import type { AgentEvent } from "./types";
import type { Resolved } from "./loop/agent";

export type HeadlessOptions = {
  prompt: string;
  json: boolean;
  model: string | null;
  cwd: string;
  conversation: string | null;
  bundle: string;
  yes: boolean;
  out: (text: string) => void;
  resolve: (() => Promise<Result<Resolved>>) | null;
};

const IDLE_POLL_MS = 500;

async function headlessChat(options: HeadlessOptions): Promise<Result<Conversation, { text: string; code: number }>> {
  const problem = options.model === null ? null : modelNameProblem(options.model);
  if (problem !== null) return fail({ text: `--model ${JSON.stringify(options.model)} is not a model: ${problem}\n`, code: 2 });
  const existing = options.conversation === null ? null : await readConversation(options.conversation);
  if (options.conversation !== null && existing === null) return fail({ text: `no conversation ${options.conversation}\n`, code: 1 });
  if (existing !== null && await deleting(existing.id)) return fail({ text: `conversation ${existing.id} is being deleted\n`, code: 1 });
  const created = existing ?? await createConversation(options.cwd, "headless");
  const settled = await settleBubble(created.id);
  if (!settled.ok) return fail({ text: `${settled.error}\n`, code: 1 });
  const conversation = await readConversation(created.id) ?? created;
  if (conversation.antigravity !== null && options.bundle !== "orchestrator")
    return fail({ text: "Google subscription chats run through Gemini. Choose an Orca-managed account to run an Orca worker bundle.\n", code: 1 });
  return ok(conversation);
}

async function warmStart(conversation: Conversation, options: HeadlessOptions): Promise<void> {
  const scripted = (process.env.ORCA_SCRIPTED ?? "").length > 0;
  const connect = options.resolve === null && !scripted && conversation.antigravity === null
    ? loadConfig().then(config => warmProvider(options.model ?? conversation.model ?? config.model)).catch((): void => undefined)
    : Promise.resolve();
  await Promise.all([hostRegistry(conversation.id), connect]);
}

async function withoutAccount(conversation: Conversation, options: HeadlessOptions): Promise<boolean> {
  const missing = options.resolve === null ? await missingAccount(conversation.id, options.model) : null;
  if (missing === null) return false;
  const error = missingAccountText(missing, "shell");
  if (options.json) options.out(JSON.stringify({ kind: "end", status: "failed", error, text: "", conversation: conversation.id, ms: 0 }) + "\n");
  else process.stderr.write(`orca: ${error}\n`);
  return true;
}

export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const chat = await headlessChat(options);
  if (!chat.ok) { options.out(chat.error.text); return chat.error.code; }
  const warm = warmStart(chat.data, options).catch((): void => undefined);
  if (!await withoutAccount(chat.data, options)) return runChat(chat.data, options);
  await warm;
  return 1;
}

async function runChat(conversation: Conversation, options: HeadlessOptions): Promise<number> {
  await mkdir(paths.daemon(conversation.id), { recursive: true });
  const release = await tryStorageLock(lockPath(conversation.id), conversation.id);
  if (release === null) { options.out(`conversation ${conversation.id} is held by a running daemon\n`); return 70; }
  const unguard = startGuard(conversation.id, text => { process.stderr.write(text); });
  const abort = new AbortController();
  const stop = (): void => { abort.abort(new Error("interrupted")); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const started = Date.now();
  const emit = (event: AgentEvent): void => { if (options.json) options.out(JSON.stringify({ ...event, conversation: conversation.id, ms: Date.now() - started }) + "\n"); };
  const transcript = openTranscript(paths.transcript(conversation.id, "orchestrator"));
  const idle = phaseTracker(spanRecorder(conversation.id, options.bundle === "orchestrator" ? "orchestrator" : `${options.bundle}-headless`, emit));
  let rolling: RollingCompactor | null = null;
  let answer = "", status: "done" | "cancelled" | "failed" = "done", error: string | null = null;
  try {
    if (options.model !== null && conversation.antigravity === null && conversation.model !== options.model)
      await saveConversation({ ...conversation, model: options.model });
    const agent = options.bundle === "orchestrator" ? "orchestrator" : `${options.bundle}-headless`;
    await put(conversation.id, agent, "user", options.prompt, { images: [], delivery: "steer" });
    for (;;) {
      if ((await pending(conversation.id, agent, true)).length > 0) {
        idle.close();
        const opened = await openSession({ conversation: conversation.id, agent, bundle: options.bundle, branch: null, cwd: options.cwd, fresh: false, requireInput: true,
          emit, signal: abort.signal, runtime: runtimeFor(conversation.id, agent, async () => options.yes), compactRequested: () => false,
          model: options.model, effort: null, keep: agent === "orchestrator" ? { transcript, rolling } : null, resolve: options.resolve, trace: null });
        if (!opened.ok) { status = "failed"; error = opened.error; break; }
        const session = opened.data;
        rolling = session.rolling;
        const result = await session.run();
        if (result.text.length > 0) answer = result.text;
        status = result.status;
        error = result.error;
        if (status !== "done") break;
        continue;
      }
      const runs = (await listRuns(conversation.id)).filter(run => run.agent !== "orchestrator");
      for (const run of runs) if ((run.state === "running" || run.state === "starting") && !live(run) && Date.now() - Date.parse(run.startedAt) > 30_000) {
        await updateRun(conversation.id, run.agent, { state: "exited", endedAt: new Date().toISOString() });
        await put(conversation.id, "orchestrator", run.agent, `[agent-exit] ${run.agent} stopped unexpectedly (log: ${run.log})`, { images: [], delivery: "steer" });
      }
      const waiting = runs.filter(live).map(run => run.agent);
      if (waiting.length === 0 && (await pending(conversation.id, agent, true)).length === 0) break;
      if (waiting.length > 0) idle.observe("wait-worker", waiting.join(", "));
      if (abort.signal.aborted) { status = "cancelled"; break; }
      await Bun.sleep(IDLE_POLL_MS);
    }
    if (status === "done" && options.model !== null && conversation.antigravity !== null && agent === "orchestrator") {
      const current = await readConversation(conversation.id);
      if (current !== null && current.antigravity?.profile === conversation.antigravity.profile)
        await saveConversation({ ...current, antigravity: { ...current.antigravity, model: options.model === "default" ? null : options.model } });
    }
  } catch (cause) {
    status = abort.signal.aborted ? "cancelled" : "failed";
    error = errorMessage(cause);
  } finally {
    unguard();
    idle.close();
    await flushSpans();
    rolling?.dispose();
    await release();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  if (options.json) emit({ kind: "end", status, error, text: answer });
  else options.out(answer.length > 0 ? `${answer}\n` : "");
  if (!options.json && error !== null) process.stderr.write(`orca: ${error}\n`);
  return status === "done" ? 0 : status === "cancelled" ? 130 : 1;
}

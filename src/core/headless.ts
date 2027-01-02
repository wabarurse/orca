import { startGuard } from "./guard/guard";
import { mkdir } from "node:fs/promises";
import { warmProvider } from "../api";
import { modelNameProblem } from "../api/model";
import { errorMessage, fail, loadConfig, ok, paths, type Result } from "../config";
import { joinBubble, settleBubble, usableBubble } from "./bubbles";
import { createConversation, deleteConversation, deleting, readConversation, saveConversation, type Conversation } from "./conversations";
import { lockPath } from "./daemon/channel";
import { stopHost } from "./host/client";
import { hostRegistry } from "./host/remote";
import { readImages, saveImage, type ImageSource } from "./images";
import { pending, put, withdraw } from "./inbox";
import { tryStorageLock } from "./lock";
import { missingAccount, missingAccountText } from "./missing-account";
import type { RollingCompactor } from "./loop/rolling";
import { runtimeFor } from "./runner/runtime";
import { listRuns, live, updateRun } from "./runner/runs";
import { GEMINI_LOCK, openSession } from "./session";
import { effortProblem } from "./settings";
import { missingServer, type ToolLock } from "./tools/lock";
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
  bubble: string | null;
  images: string[];
  effort: string | null;
  lock: ToolLock | null;
  out: (text: string) => void;
  resolve: (() => Promise<Result<Resolved>>) | null;
};

const IDLE_POLL_MS = 500;

type Refusal = { text: string; code: number };
type Ready = { images: ImageSource[]; bubble: string | null };

const refused = (text: string, code = 1): Result<never, Refusal> => fail({ text, code });
const chatLine = (options: HeadlessOptions, conversation: string, event: AgentEvent, ms: number): void => {
  if (options.json) options.out(JSON.stringify({ ...event, conversation, ms }) + "\n");
};

function refuse(options: HeadlessOptions, { text, code }: Refusal): number {
  if (options.json) options.out(JSON.stringify({ kind: "end", status: "failed", error: text, text: "", conversation: options.conversation, ms: 0 }) + "\n");
  process.stderr.write(`orca: ${text}\n`);
  return code;
}

async function checkInputs(options: HeadlessOptions): Promise<Result<Ready, Refusal>> {
  const server = options.lock === null ? null : missingServer(options.lock);
  if (server !== null) return refused(`MCP server ${server} is not set up or not usable (orca mcp lists them)`);
  const images = await readImages(options.images);
  if (!images.ok) return refused(images.error);
  if (options.bubble === null) return ok({ images: images.data, bubble: null });
  const bubble = await usableBubble(options.bubble);
  return bubble.ok ? ok({ images: images.data, bubble: bubble.data.id }) : refused(bubble.error);
}

async function newChat(options: HeadlessOptions, bubble: string | null): Promise<Result<Conversation, Refusal>> {
  const created = await createConversation(options.cwd, "headless");
  const placed = bubble === null ? await settleBubble(created.id) : await joinBubble(created.id, bubble);
  const problem = placed.ok ? await effortRefusal(created, options) : { text: placed.error, code: 1 };
  if (problem === null) return ok(await readConversation(created.id) ?? created);
  await stopHost(created.id);
  await deleteConversation(created.id);
  return fail(problem);
}

async function effortRefusal(conversation: Conversation, options: HeadlessOptions): Promise<Refusal | null> {
  if (options.effort === null || options.effort === "default") return null;
  if (conversation.antigravity !== null) return { text: "a Google subscription chat has no effort setting", code: 2 };
  const text = await effortProblem(conversation.id, options.model ?? conversation.model ?? (await loadConfig()).model, options.effort);
  return text === null ? null : { text, code: 2 };
}

async function headlessChat(options: HeadlessOptions, bubble: string | null): Promise<Result<Conversation, Refusal>> {
  const existing = options.conversation === null ? null : await readConversation(options.conversation);
  if (options.conversation !== null && existing === null) return refused(`no conversation ${options.conversation}`);
  if (existing !== null && await deleting(existing.id)) return refused(`conversation ${existing.id} is being deleted`);
  const chosen = existing === null ? await newChat(options, bubble) : await knownChat(existing, options);
  if (!chosen.ok) return chosen;
  const conversation = chosen.data;
  if (conversation.antigravity !== null && options.bundle !== "orchestrator")
    return fail({ text: "Google subscription chats run through Gemini. Choose an Orca-managed account to run an Orca worker bundle.", code: 1 });
  return ok(conversation);
}

async function knownChat(existing: Conversation, options: HeadlessOptions): Promise<Result<Conversation, Refusal>> {
  if (options.lock !== null && existing.antigravity !== null) return refused(GEMINI_LOCK);
  const problem = await effortRefusal(existing, options);
  if (problem !== null) return fail(problem);
  const settled = await settleBubble(existing.id);
  return settled.ok ? ok(await readConversation(existing.id) ?? existing) : refused(settled.error);
}

async function warmStart(conversation: Conversation, options: HeadlessOptions): Promise<void> {
  const scripted = (process.env.ORCA_SCRIPTED ?? "").length > 0;
  const connect = options.resolve === null && !scripted && conversation.antigravity === null
    ? loadConfig().then(config => warmProvider(options.model ?? conversation.model ?? config.model)).catch((): void => undefined)
    : Promise.resolve();
  await Promise.all([options.lock === null ? hostRegistry(conversation.id) : null, connect]);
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
  const problem = options.model === null ? null : modelNameProblem(options.model);
  if (problem !== null) {
    const text = `--model ${JSON.stringify(options.model)} is not a model: ${problem}`;
    if (options.json) return refuse(options, { text, code: 2 });
    options.out(`${text}\n`);
    return 2;
  }
  const ready = await checkInputs(options);
  if (!ready.ok) return refuse(options, ready.error);
  const chat = await headlessChat(options, ready.data.bubble);
  if (!chat.ok) return refuse(options, chat.error);
  const warm = warmStart(chat.data, options).catch((): void => undefined);
  if (!await withoutAccount(chat.data, options)) {
    if (options.conversation === null) chatLine(options, chat.data.id, { kind: "notice", text: `new chat ${chat.data.id}` }, 0);
    return runChat(chat.data, options, ready.data.images);
  }
  await warm;
  return 1;
}

async function saveChoices(conversation: Conversation, options: HeadlessOptions): Promise<void> {
  if (conversation.antigravity !== null) return;
  const model = options.model ?? conversation.model;
  const effort = options.effort === null ? conversation.effort : options.effort === "default" ? null : options.effort;
  if (model !== conversation.model || effort !== conversation.effort) await saveConversation({ ...conversation, model, effort });
}

async function savedImages(conversation: string, images: ImageSource[]): Promise<string[]> {
  const saved = await Promise.all(images.map(image => saveImage(conversation, image.bytes)));
  return saved.map(image => { if (!image.ok) throw new Error(image.error); return image.data; });
}

async function runChat(conversation: Conversation, options: HeadlessOptions, images: ImageSource[]): Promise<number> {
  await mkdir(paths.daemon(conversation.id), { recursive: true });
  const release = await tryStorageLock(lockPath(conversation.id), conversation.id);
  if (release === null) return refuse(options, { text: `conversation ${conversation.id} is held by a running daemon`, code: 70 });
  const unguard = startGuard(conversation.id, text => { process.stderr.write(text); });
  const abort = new AbortController();
  const stop = (): void => { abort.abort(new Error("interrupted")); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const started = Date.now();
  const emit = (event: AgentEvent): void => { chatLine(options, conversation.id, event, Date.now() - started); };
  const transcript = openTranscript(paths.transcript(conversation.id, "orchestrator"));
  const idle = phaseTracker(spanRecorder(conversation.id, options.bundle === "orchestrator" ? "orchestrator" : `${options.bundle}-headless`, emit));
  const agent = options.bundle === "orchestrator" ? "orchestrator" : `${options.bundle}-headless`;
  let sent: string | null = null;
  let rolling: RollingCompactor | null = null;
  let answer = "", status: "done" | "cancelled" | "failed" = "done", error: string | null = null;
  try {
    await saveChoices(conversation, options);
    sent = (await put(conversation.id, agent, "user", options.prompt, { images: await savedImages(conversation.id, images), delivery: "steer" })).id;
    for (;;) {
      if ((await pending(conversation.id, agent, true)).length > 0) {
        idle.close();
        const opened = await openSession({ conversation: conversation.id, agent, bundle: options.bundle, branch: null, cwd: options.cwd, fresh: false, requireInput: true,
          emit, signal: abort.signal, runtime: runtimeFor(conversation.id, agent, async () => options.yes), compactRequested: () => false,
          model: options.model, effort: null, keep: agent === "orchestrator" ? { transcript, rolling } : null, resolve: options.resolve, trace: null, lock: options.lock });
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
    if (options.lock !== null && sent !== null) await withdraw(conversation.id, agent, sent);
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

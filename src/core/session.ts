import { runAntigravityChat } from "./antigravity-chat";
import { rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { metered } from "../api";
import { catalogLimitEntries, catalogReported, contextWindow, knownEfforts, modelContextLimit, modelNameProblem, prefetchContextLimits, UNROUTED, validateSettings, type RequestSettings } from "../api/model";
import type { Provider, TraceParent } from "../api";
import { errorMessage, fail, loadConfig, ok, paths, type Result } from "../config";
import { ensureDataDirs } from "./bubbles";
import { readConversation } from "./conversations";
import { referenceSections } from "./knowledge";
import { composeSystem, prepareUserPrompt } from "./system-prompt";
import { abortable, createAgent, type Resolved, type RunResult } from "./loop/agent";
import { RollingCompactor } from "./loop/rolling";
import { compactionTrigger } from "./compaction-trigger";
import { assemble, assembleLocked, type Assembled } from "./plugins/assemble";
import { memoryText } from "./host/remote";
import type { ToolLock } from "./tools/lock";
import type { Runtime } from "./tools/registry";
import { openTranscript, type Transcript } from "./transcript";
import { trustState } from "./trust";
import type { AgentEvent } from "./types";
import { scriptedProvider } from "./scripted";
import { modelProvider } from "./providers";
import { ensureBuiltinSkills } from "./builtin-skills";
import { spanRecorder, type Spans } from "./spans";

export type SessionInput = {
  conversation: string;
  agent: string;
  bundle: string;
  branch: string | null;
  cwd: string | null;
  fresh: boolean;
  requireInput: boolean;
  emit: (event: AgentEvent) => void;
  signal: AbortSignal;
  runtime: Runtime;
  compactRequested: () => boolean;
  model: string | null;
  effort: string | null;
  keep: { transcript: Transcript; rolling: RollingCompactor | null } | null;
  resolve: (() => Promise<Result<Resolved>>) | null;
  trace: TraceParent | null;
  lock: ToolLock | null;
};

export const GEMINI_LOCK = "a Google subscription chat runs its own tools, so a tool list cannot be enforced on it; choose an Orca-managed account";

export type Session = { assembled: Assembled; transcript: Transcript; run: () => Promise<RunResult>; rolling: RollingCompactor | null };

export async function resolveModel(conversation: string, override: string | null, effortOverride: string | null): Promise<Result<Resolved>> {
  const config = await loadConfig();
  const meta = await readConversation(conversation);
  const chat = meta?.model ?? config.model;
  const model = override ?? chat;
  const own = model !== chat;
  const scripted = process.env.ORCA_SCRIPTED;
  if (scripted !== undefined && scripted.length > 0) return ok({ model, provider: metered(scriptedProvider(scripted)), settings: null, contextLimit: null });
  const problem = modelNameProblem(model);
  if (problem !== null) return fail(`unknown model ${JSON.stringify(model)}${own ? "" : " saved for this chat"}: ${problem}. ${MODEL_FIX}`);
  const { name, provider } = await modelProvider(conversation, model, config);
  if (!provider.ok) return fail(`${name === UNROUTED ? provider.error : `model ${JSON.stringify(model)} uses ${name}: ${provider.error}`} Or choose another model with /model.`);
  const effort = effortOverride ?? (own ? null : meta?.effort ?? null);
  const fast = !own && meta?.fast === true;
  const unsure = contextWindow({}, model).estimated || (effort !== null && !knownEfforts(model).includes(effort)) || fast;
  await learnCatalog(model, provider.data, unsure);
  return ok({ model, provider: provider.data, settings: requestSettings(model, effort, fast), contextLimit: modelContextLimit(model) ?? null });
}

export const CATALOG_WAIT_MS = 5000;

const reported = (model: string): boolean => catalogReported(model) || catalogLimitEntries().some(([known]) => known === model);

export const MODEL_FIX = "Choose a model with /model (orca model <model>); orca model list shows the available ones.";

export async function learnCatalog(model: string, provider: Provider, wait: boolean): Promise<boolean> {
  if (reported(model)) return false;
  const fetched = prefetchContextLimits(provider);
  if (!wait) { void fetched; return false; }
  let wake = (): void => undefined;
  const deadline = new Promise<void>(done => { wake = done; });
  const timer = setTimeout(() => wake(), CATALOG_WAIT_MS);
  await Promise.race([fetched, deadline]);
  clearTimeout(timer);
  return reported(model);
}

export function requestSettings(model: string, effort: string | null, fast: boolean): RequestSettings | null {
  const level = knownEfforts(model).find(e => e === effort);
  const wanted: RequestSettings = { ...(level !== undefined ? { effort: level } : {}), ...(fast ? { fast: true } : {}) };
  const checked = validateSettings(model, wanted);
  if (checked.ok) return Object.keys(checked.data).length > 0 ? checked.data : null;
  const effortOnly = validateSettings(model, level !== undefined ? { effort: level } : {});
  return effortOnly.ok && Object.keys(effortOnly.data).length > 0 ? effortOnly.data : null;
}

export async function openSession(input: SessionInput): Promise<Result<Session>> {
  const spans = spanRecorder(input.conversation, input.agent, input.emit);
  const opening = spans.begin("prep", "session", null, null);
  try { return await assembleSession(input, spans); }
  finally { opening.end({}); }
}

async function announce(input: SessionInput, assembled: Assembled, transcript: Transcript, resolved: Result<Resolved>, saved: string): Promise<void> {
  const role = assembled.bundle.role;
  const model = resolved.ok ? resolved.data.model : input.model ?? saved;
  const plugins = assembled.plugins.map(p => p.name);
  const last = transcript.all().findLast(entry => entry.type === "meta");
  if (resolved.ok && (last?.type !== "meta" || last.model !== model || last.plugins.join(",") !== plugins.join(",")))
    await transcript.append({ type: "meta", role, agent: input.agent, model, plugins });
  input.emit({ kind: "start", agent: input.agent, role, model });
}

function allowedSections(lock: ToolLock | null, sections: Record<string, string>): Record<string, string> {
  if (lock === null || lock.tools.includes("skill")) return sections;
  return Object.fromEntries(Object.entries(sections).filter(([name]) => name !== "skills"));
}

async function assembleSession(input: SessionInput, spans: Spans): Promise<Result<Session>> {
  const meta = await readConversation(input.conversation);
  if (meta === null) return fail(`no conversation ${input.conversation}`);
  if (input.lock !== null && meta.antigravity !== null) return fail(GEMINI_LOCK);
  const cwd = input.cwd ?? meta.directory;
  const trusted = await trustState(meta.directory) === "trusted";
  const resolve = input.resolve ?? (() => resolveModel(input.conversation, input.model, input.effort));
  const resolveNow = (): Promise<Result<Resolved>> => abortable(resolve(), input.signal).catch((error: unknown): Result<Resolved> => fail(errorMessage(error)));
  const resolving = meta.antigravity === null ? resolveNow() : null;
  const shaped = input.lock !== null ? assembleLocked(input.lock, input.bundle) : await assemble({ conversation: input.conversation, agent: input.agent, bundle: input.bundle, branch: input.branch, cwd, directory: meta.directory, trusted });
  if (!shaped.ok) return shaped;
  const assembled = shaped.data;
  const notices = [...await prepareUserPrompt(), ...assembled.problems.map(problem => `plugin ${problem.name}: ${problem.problem}`)];
  for (const text of notices) input.emit({ kind: "notice", text });
  const path = paths.transcript(input.conversation, input.agent);
  if (input.fresh && existsSync(path)) await rename(path, path.replace(/\.jsonl$/, `.${Date.now()}.jsonl`));
  const transcript = input.keep?.transcript ?? openTranscript(path);
  transcript.refresh();
  const selected = meta.antigravity;
  if (selected !== null && input.agent === "orchestrator" && assembled.bundle.role === "orchestrator") {
    input.keep?.rolling?.dispose();
    const native = input.model === null ? selected : { ...selected, model: input.model === "default" ? null : input.model };
    return ok({ assembled, transcript, rolling: null, run: () => runAntigravityChat(input, native, meta.directory, trusted, transcript, assembled, spans) });
  }
  const dataDirs = await ensureDataDirs(input.conversation);
  if (!dataDirs.ok) input.emit({ kind: "notice", text: dataDirs.error });
  const data = dataDirs.ok ? dataDirs.data : paths.data(input.conversation);
  const skills = [...assembled.skills, ...await ensureBuiltinSkills()];
  const config = await loadConfig();
  let rolling: RollingCompactor | null = input.keep?.rolling ?? null;
  if (assembled.bundle.role === "orchestrator" && rolling === null) {
    const sections = assembled.plugins.flatMap(plugin => {
      const memory = plugin.manifest.contributes.memory;
      return memory === null ? [] : [{ title: memory.title, text: () => memoryText(input.conversation, plugin.name) }];
    });
    rolling = new RollingCompactor(input.conversation, transcript, { small: config.smallSummaries, triggerTokens: null, tailTokens: null, trigger: compactionTrigger, sections });
  }
  const resolved = await (resolving ?? resolveNow());
  await announce(input, assembled, transcript, resolved, meta.model ?? config.model);
  const agent = createAgent({
    conversation: input.conversation, agent: input.agent, role: assembled.bundle.role, branch: input.branch, cwd, data, trusted,
    pluginSkills: skills, transcript, tools: assembled.tools, system: () => composeSystem(input.conversation, assembled.parts),
    resolve,
    context: async query => allowedSections(input.lock, await referenceSections({ conversation: input.conversation, role: assembled.bundle.role, cwd, trusted, pluginSkills: skills, query })),
    hooks: assembled.hooks, guard: assembled.guard, runtime: input.runtime, emit: input.emit, signal: input.signal, concurrency: config.toolConcurrency,
    rolling, requireInput: input.requireInput, compactRequested: input.compactRequested, spans, bubble: meta.bubble, trace: input.trace,
  });
  return ok({ assembled, transcript, run: agent.run, rolling });
}

import { antigravityModels } from "../api/antigravity-models";
import { checkAntigravityProfile, readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { provider } from "../api";
import { accountPatch, accounts, configuredProfile, readApiKey, readOllamaUrl, type Account, type ProviderName } from "../api/auth";
import { modelCapabilities, modelContextLimit, modelNameProblem, offersModel, OLLAMA_PREFIX, providerFor } from "../api/model";
import { contextWarning, ollamaModel, ollamaToolSupport } from "../api/ollama";
import { errorMessage, loadConfig, ok, fail, paths, saveConfig, type Result } from "../config";
import { busy } from "./daemon/client";
import { readConversation, saveConversation, type Conversation } from "./conversations";
import { withStorageLock } from "./lock";
import { learnCatalog, someOf } from "./session";

export type Choice<T> = { value: T; label: string; detail: string; current: boolean };

export const RECENT_MODELS = 6;

export function recentModels(ids: string[], current: string): string[] {
  const head = ids.slice(0, RECENT_MODELS);
  return ids.includes(current) && !head.includes(current) ? [...head, current] : head;
}

export async function selectedAccount(model: string): Promise<{ provider: ProviderName; profile: string }> {
  const config = await loadConfig();
  const name = providerFor(model);
  const configured = configuredProfile(config, name);
  return { provider: name, profile: configured.length > 0 ? configured : "default" };
}

type Listed = { provider: ProviderName; account: string; ids: string[] };

const PROVIDERS: readonly ProviderName[] = ["anthropic", "openai", "openrouter", "ollama"];

async function listedBy(name: ProviderName): Promise<Result<Listed>> {
  const loaded = await provider(name, { profile: configuredProfile(await loadConfig(), name) });
  if (!loaded.ok) return loaded;
  const account = loaded.data.account ?? name;
  return loaded.data.models().then(
    (ids): Result<Listed> => ok({ provider: name, account, ids }),
    (error: unknown): Result<Listed> => fail(`${account} did not list its models: ${errorMessage(error)}`));
}

async function everyModel(): Promise<{ listed: Listed[]; missing: string[] }> {
  const all = await Promise.all(PROVIDERS.map(async name => ({ name, result: await listedBy(name) })));
  return {
    listed: all.flatMap(({ result }) => result.ok ? [result.data] : []),
    missing: all.flatMap(({ name, result }) => result.ok ? [] : [`${name} (${result.error})`]),
  };
}

export const MODEL_REFUSED = "model not changed: ";
const MODEL_LIST_HINT = "orca model list shows the available models.";

export async function checkModel(model: string): Promise<Result<string>> {
  const problem = modelNameProblem(model);
  if (problem !== null) return fail(`${MODEL_REFUSED}${JSON.stringify(model)} is not a model (${problem}). ${MODEL_LIST_HINT}`);
  const scripted = process.env.ORCA_SCRIPTED;
  if (scripted !== undefined && scripted.length > 0) return ok(model);
  const name = providerFor(model);
  const loaded = await provider(name, { profile: configuredProfile(await loadConfig(), name) });
  if (!loaded.ok) return fail(`${MODEL_REFUSED}${JSON.stringify(model)} would use ${name}, and ${loaded.error} ${MODEL_LIST_HINT}`);
  const account = loaded.data.account ?? name;
  const listed = await loaded.data.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
  if (!listed.ok) {
    if (modelContextLimit(model) !== undefined) return ok(model);
    return fail(`${MODEL_REFUSED}${JSON.stringify(model)} could not be checked, ${account} did not list its models (${listed.error}).`);
  }
  if (offersModel(listed.data, model)) return ok(model);
  return fail(`${MODEL_REFUSED}${JSON.stringify(model)} is not a model of ${account}, which offers ${someOf(listed.data)}. ${MODEL_LIST_HINT}`);
}

const SWITCH_HINT = "orca model <model> switches";

export async function modelListing(conversation: Conversation): Promise<Result<string>> {
  if (conversation.antigravity !== null) {
    const offered = await subscriptionModels(conversation.antigravity);
    if (!offered.ok) return offered;
    return ok(`gemini:${conversation.antigravity.profile}: ${offered.data.map(choice => choice.current ? `${choice.value} (current)` : choice.value).join(", ")}\n${SWITCH_HINT}`);
  }
  const current = conversation.model ?? (await loadConfig()).model;
  const { listed, missing } = await everyModel();
  if (listed.length === 0) return fail(`no account listed its models: ${missing.join("; ")}`);
  const known = listed.some(l => offersModel(l.ids, current));
  return ok([
    ...listed.map(l => `${l.account}: ${l.ids.length > 0 ? l.ids.map(id => id === current ? `${id} (current)` : id).join(", ") : "no models"}`),
    ...missing.map(reason => `not available: ${reason}`),
    known ? SWITCH_HINT : `the chat's model ${JSON.stringify(current)} is not one of these; ${SWITCH_HINT}`,
  ].join("\n"));
}

export async function everyModelChoice(current: string): Promise<Choice<string>[]> {
  const { listed } = await everyModel();
  return listed.flatMap(l => l.ids.map(id => ({ value: id, label: id, detail: l.account, current: id === current })));
}

export async function learnModel(model: string): Promise<boolean> {
  const account = await selectedAccount(model);
  const loaded = await provider(account.provider, { profile: account.profile });
  return loaded.ok ? learnCatalog(model, loaded.data, true) : false;
}

export async function modelChoices(model: string): Promise<Result<Choice<string>[]>> {
  const account = await selectedAccount(model);
  const loaded = await provider(account.provider, { profile: account.profile });
  if (!loaded.ok) return loaded;
  try {
    const ids = await loaded.data.models();
    const everything = account.provider === "openrouter" || account.provider === "ollama";
    const listed = everything ? (ids.includes(model) ? ids : [...ids, model]) : recentModels(ids, model);
    return ok(listed.map(id => ({ value: id, label: id, detail: modelDetail(account.provider, id, ids), current: id === model })));
  } catch (error) { return fail(`${account.provider}: ${error instanceof Error ? error.message : String(error)}`); }
}

function modelDetail(name: ProviderName, id: string, offered: string[]): string {
  if (name !== "ollama") return name;
  if (!offered.includes(id)) return "ollama (not installed)";
  return ollamaToolSupport(id) === null ? "ollama (tool support unknown)" : "ollama";
}

export async function ollamaNote(model: string): Promise<string> {
  if (providerFor(model) !== "ollama") return "";
  const account = await selectedAccount(model);
  const url = await readOllamaUrl(account.profile);
  if (url === null) return "";
  const warning = contextWarning(await ollamaModel(url, model.slice(OLLAMA_PREFIX.length), AbortSignal.timeout(10_000)));
  return warning === null ? "" : `. ${warning}`;
}

export function effortChoices(model: string, effort: string | null): Choice<string>[] {
  const current = effort ?? "default";
  return ["default", ...modelCapabilities(model).effort].map(value => ({ value, label: value, detail: "", current: value === current }));
}

export function fastChoices(fast: boolean): Choice<boolean>[] {
  return [{ value: false, label: "off", detail: "", current: !fast }, { value: true, label: "on", detail: "", current: fast }];
}

export async function accountChoices(model: string, subscription: Conversation["antigravity"]): Promise<Choice<string>[]> {
  const selected = await selectedAccount(model);
  const modelAccounts = (await accounts(selected)).filter(a => a.ok).map(a => ({ value: a.id, current: subscription === null && a.active, label: a.id.padEnd(22), detail: a.source }));
  const subscriptions = await readAntigravityProfiles();
  return [...modelAccounts, ...subscriptions.profiles.map(profile => {
    const id = `gemini:${profile}`;
    return { value: id, current: subscription?.profile === profile && subscriptions.selected === profile, label: id.padEnd(22), detail: subscriptions.selected === profile ? "signed in to Google" : "Google subscription" };
  })];
}

export async function subscriptionModels(subscription: NonNullable<Conversation["antigravity"]>): Promise<Result<Choice<string>[]>> {
  const active = await checkAntigravityProfile(subscription.profile);
  if (!active.ok) return active;
  const offered = await antigravityModels(null, process.env.PATH ?? "");
  if (!offered.ok) return offered;
  return ok([{ value: "default", label: "Gemini default", detail: "", current: subscription.model === null },
    ...offered.data.map(({ id, label }) => ({ value: id, label, detail: id, current: subscription.model === id }))]);
}

type Subscription = NonNullable<Conversation["antigravity"]>;

async function saveSubscription(previous: Conversation, selection: Subscription, signal: AbortSignal | null): Promise<Result<Conversation>> {
  return withStorageLock(`${paths.runtime}/gemini-model-locks/${previous.id}`, async () => {
    const active = await checkAntigravityProfile(selection.profile);
    if (!active.ok) return active;
    const current = await readConversation(previous.id);
    if (signal?.aborted === true) return fail("Google account or model selection was cancelled.");
    if (current === null) return fail("The original chat was removed.");
    if (current.antigravity?.profile !== previous.antigravity?.profile || current.antigravity?.model !== previous.antigravity?.model)
      return fail("The chat’s account or model changed during this operation. Kept the newer selection.");
    if (current.antigravity?.profile === selection.profile && current.antigravity.model === selection.model) return ok(current);
    const next = { ...current, antigravity: selection };
    await saveConversation(next);
    return ok(next);
  });
}

export async function selectSubscription(conversation: Conversation, profile: string, signal: AbortSignal | null): Promise<Result<string>> {
  let model = conversation.antigravity?.profile === profile ? conversation.antigravity.model : null;
  let note = "";
  if (model !== null) {
    const catalog = await antigravityModels(signal, process.env.PATH ?? "");
    if (!catalog.ok) note = ` Could not verify ${model}, so its selection was kept. ${catalog.error}`;
    else if (!catalog.data.some(entry => entry.id === model)) {
      note = ` Google’s model list for this sign-in does not include ${model}. Switched to Gemini default.`;
      model = null;
    }
  }
  const saved = await saveSubscription(conversation, { profile, model }, signal);
  return saved.ok ? ok(note) : saved;
}

export async function chooseModel(conversation: Conversation, model: string): Promise<Result<Conversation>> {
  if (conversation.antigravity === null) {
    const checked = await checkModel(model);
    if (!checked.ok) return checked;
  }
  return setModel(conversation, model);
}

export async function setModel(conversation: Conversation, model: string): Promise<Result<Conversation>> {
  if (conversation.antigravity !== null) {
    if (model !== "default") {
      const offered = await subscriptionModels(conversation.antigravity);
      if (!offered.ok) return offered;
      if (!offered.data.some(choice => choice.value === model)) return fail(`unknown model for gemini:${conversation.antigravity.profile}: ${model}. Run /model to see available models.`);
    }
    return saveSubscription(conversation, { profile: conversation.antigravity.profile, model: model === "default" ? null : model }, null);
  }
  const effort = modelCapabilities(model).effort.some(e => e === conversation.effort) ? conversation.effort : null;
  const fast = conversation.fast && modelCapabilities(model).fast;
  const next = { ...conversation, model, effort, fast };
  await saveConversation(next);
  return ok(next);
}

export async function setEffort(conversation: Conversation, level: string): Promise<Result<Conversation>> {
  const model = conversation.model ?? (await loadConfig()).model;
  if (level !== "default" && !modelCapabilities(model).effort.some(e => e === level)) return fail(`effort ${level} is unsupported for ${model}`);
  const next = { ...conversation, effort: level === "default" ? null : level };
  await saveConversation(next);
  return ok(next);
}

export async function setFast(conversation: Conversation, on: boolean): Promise<Result<Conversation>> {
  const model = conversation.model ?? (await loadConfig()).model;
  if (on && !modelCapabilities(model).fast) return fail(`fast mode is unsupported for ${model}`);
  const next = { ...conversation, fast: on };
  await saveConversation(next);
  return ok(next);
}

const variant = (id: string): boolean => /:(free|batch)$/.test(id);

export function defaultModel(name: ProviderName, offered: string[]): string | undefined {
  switch (name) {
    case "openrouter": {
      const plain = offered.filter(id => !variant(id));
      return plain.find(id => /^anthropic\/claude-(sonnet|opus)/.test(id)) ?? plain.find(id => id.startsWith("openai/gpt-")) ?? plain.at(0) ?? offered.at(0);
    }
    case "openai": return offered.find(id => !/(-pro|deep-research|-preview)/.test(id)) ?? offered.at(0);
    case "anthropic": return offered.at(0);
    case "ollama": return offered.find(id => ollamaToolSupport(id) === true) ?? offered.at(0);
  }
}

async function keyModels(account: Account): Promise<string[] | null> {
  const loaded = await provider(account.provider, { profile: account.profile });
  return loaded.ok ? loaded.data.models().catch(() => null) : null;
}

export async function useAccount(conversation: Conversation, account: Account): Promise<Result<{ conversation: Conversation; note: string }>> {
  const model = conversation.model ?? (await loadConfig()).model;
  if (conversation.antigravity !== null && await busy(conversation.id)) return fail("Wait for this chat’s current turn to finish before switching accounts.");
  const local = account.provider === "ollama";
  const keyed = local || await readApiKey(account.provider, account.profile) !== null;
  if (providerFor(model) === account.provider) {
    await saveConfig(accountPatch(account.provider, account.profile));
    const next = { ...conversation, antigravity: null };
    if (conversation.antigravity !== null) await saveConversation(next);
    const listed = keyed ? await keyModels(account) : null;
    const missing = listed !== null && listed.length > 0 && !listed.includes(model);
    const where = local ? "is not installed in this Ollama" : "is not in this key's model list";
    return ok({ conversation: next, note: `using ${account.id} from the next request${missing ? `; ${model} ${where}, pick one with /model` : ""}${missing ? "" : await ollamaNote(model)}` });
  }
  const loaded = await provider(account.provider, { profile: account.profile });
  if (!loaded.ok) return loaded;
  const listing = await loaded.data.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
  if (!listing.ok && local) return fail(`${listing.error} This chat keeps ${model}.`);
  const offered = listing.ok ? listing.data : [];
  const next = keyed ? defaultModel(account.provider, offered) : offered.at(0);
  if (next === undefined) return fail(local
    ? `Ollama (${account.id}) has no tool-capable models installed (ollama pull qwen3 installs one); this chat keeps ${model}`
    : `${account.provider} offers no models for ${account.id}; this chat keeps ${model}`);
  await saveConfig(accountPatch(account.provider, account.profile));
  const moved = await setModel({ ...conversation, antigravity: null }, next);
  if (!moved.ok) return moved;
  return ok({ conversation: moved.data, note: `using ${account.id}; the model changed from ${model} to ${next} (model picks another)${await ollamaNote(next)}` });
}

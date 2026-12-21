import { antigravityModels } from "../api/antigravity-models";
import { checkAntigravityProfile, readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { provider, type Provider } from "../api";
import { accountPatch, accounts, configuredProfile, readApiKey, readExternal, readOllamaUrl, type Account, type ProviderName } from "../api/auth";
import { modelCapabilities, modelContextLimit, modelNameProblem, offersModel, EXTERNAL_PREFIX, OLLAMA_PREFIX, providerFor, someOf } from "../api/model";
import { externalContextWarning, externalModel } from "../api/external";
import { contextWarning, ollamaModel, ollamaToolSupport } from "../api/ollama";
import { errorMessage, loadConfig, ok, fail, paths, saveConfig, type Result } from "../config";
import { busy } from "./daemon/client";
import { readConversation, saveConversation, type Conversation } from "./conversations";
import { withStorageLock } from "./lock";
import { learnCatalog } from "./session";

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

type Listed = { account: string; ids: Result<string[]> };

const PROVIDERS: readonly ProviderName[] = ["anthropic", "openai", "openrouter", "ollama", "external"];
export const MODEL_LIST_WAIT_MS = 15_000;

async function listModels(loaded: Provider): Promise<Result<string[]>> {
  const late = Promise.withResolvers<Result<string[]>>();
  const timer = setTimeout(() => { late.resolve(fail(`no model list after ${MODEL_LIST_WAIT_MS / 1000} s`)); }, MODEL_LIST_WAIT_MS);
  const listed = loaded.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
  const result = await Promise.race([listed, late.promise]);
  clearTimeout(timer);
  return result;
}

async function signedIn(): Promise<Listed[]> {
  const config = await loadConfig();
  const all = await Promise.all(PROVIDERS.map(async (name): Promise<Listed[]> => {
    const loaded = await provider(name, { profile: configuredProfile(config, name) });
    return loaded.ok ? [{ account: loaded.data.account ?? name, ids: await listModels(loaded.data) }] : [];
  }));
  return all.flat();
}

const MODEL_LIST_HINT = "orca model list shows the available models.";
const refused = (model: string, why: string): Result<string> => fail(`model not changed: ${JSON.stringify(model)} ${why}`);

export async function checkModel(model: string): Promise<Result<string>> {
  const problem = modelNameProblem(model);
  if (problem !== null) return refused(model, `is not a model (${problem}). ${MODEL_LIST_HINT}`);
  const scripted = process.env.ORCA_SCRIPTED;
  if (scripted !== undefined && scripted.length > 0) return ok(model);
  const name = providerFor(model);
  const loaded = await provider(name, { profile: configuredProfile(await loadConfig(), name) });
  if (!loaded.ok) return refused(model, `would use ${name}, and ${loaded.error} ${MODEL_LIST_HINT}`);
  if (modelContextLimit(model) !== undefined) return ok(model);
  const account = loaded.data.account ?? name;
  const listed = await listModels(loaded.data);
  if (!listed.ok) return refused(model, `could not be checked: ${account} did not list its models (${listed.error}).`);
  if (listed.data.length === 0 || offersModel(listed.data, model)) return ok(model);
  return refused(model, `is not a model of ${account}, which offers ${someOf(listed.data)}. ${MODEL_LIST_HINT}`);
}

const SWITCH_HINT = "orca model <model> switches";
export const LISTED_MODELS = 40;

function accountLines(account: string, ids: string[], current: string, filter: string): string[] {
  const matching = ids.filter(id => id.includes(filter));
  const shown = matching.slice(0, LISTED_MODELS);
  const kept = matching.includes(current) && !shown.includes(current) ? [...shown, current] : shown;
  const more = matching.length - kept.length;
  return [
    `${account}${ids.length === 0 ? ": no models" : ""}`,
    ...kept.map(id => `  ${id}${id === current ? " (current)" : ""}`),
    ...(more > 0 ? [`  and ${more} more; orca model list <text> shows the ids that contain <text>`] : []),
  ];
}

async function subscriptionListing(subscription: Subscription): Promise<Result<string>> {
  const offered = await subscriptionModels(subscription);
  if (!offered.ok) return offered;
  return ok([`gemini:${subscription.profile}`, ...offered.data.map(choice => `  ${choice.value}${choice.current ? " (current)" : ""}`), SWITCH_HINT].join("\n"));
}

export async function modelListing(conversation: Conversation, filter: string): Promise<Result<string>> {
  if (conversation.antigravity !== null) return subscriptionListing(conversation.antigravity);
  const current = conversation.model ?? (await loadConfig()).model;
  const accounts = await signedIn();
  if (accounts.length === 0) return fail("no account is signed in; orca login <provider> signs in");
  const lines = accounts.flatMap(({ account, ids }) => ids.ok ? accountLines(account, ids.data, current, filter) : [`${account}: no model list (${ids.error})`]);
  const known = accounts.some(({ ids }) => ids.ok && offersModel(ids.data, current));
  return ok([...lines, known ? SWITCH_HINT : `the chat's model ${JSON.stringify(current)} is not in these lists; ${SWITCH_HINT}`].join("\n"));
}

export async function everyModelChoice(current: string): Promise<Choice<string>[]> {
  const accounts = await signedIn();
  return accounts.flatMap(({ account, ids }) => ids.ok ? ids.data.map(id => ({ value: id, label: id, detail: account, current: id === current })) : []);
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
    const everything = account.provider === "openrouter" || account.provider === "ollama" || account.provider === "external";
    const listed = everything ? (ids.includes(model) ? ids : [...ids, model]) : recentModels(ids, model);
    return ok(listed.map(id => ({ value: id, label: id, detail: modelDetail(account.provider, id, ids), current: id === model })));
  } catch (error) { return fail(`${account.provider}: ${error instanceof Error ? error.message : String(error)}`); }
}

function modelDetail(name: ProviderName, id: string, offered: string[]): string {
  if (name !== "ollama") return name;
  if (!offered.includes(id)) return "ollama (not installed)";
  return ollamaToolSupport(id) === null ? "ollama (tool support unknown)" : "ollama";
}

async function localWarning(model: string): Promise<string | null> {
  const account = await selectedAccount(model);
  switch (account.provider) {
    case "ollama": {
      const url = await readOllamaUrl(account.profile);
      return url === null ? null : contextWarning(await ollamaModel(url, model.slice(OLLAMA_PREFIX.length), AbortSignal.timeout(10_000)));
    }
    case "external": {
      const server = await readExternal(account.profile);
      return server === null ? null : externalContextWarning(await externalModel(server, model.slice(EXTERNAL_PREFIX.length), AbortSignal.timeout(10_000)));
    }
    case "anthropic": case "openai": case "openrouter": return null;
  }
}

export async function contextNote(model: string): Promise<string> {
  const warning = await localWarning(model);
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
    case "external": return offered.at(0);
  }
}

async function keyModels(account: Account): Promise<string[] | null> {
  const loaded = await provider(account.provider, { profile: account.profile });
  return loaded.ok ? loaded.data.models().catch(() => null) : null;
}

function missingWhere(provider: ProviderName): string {
  switch (provider) {
    case "ollama": return "is not installed in this Ollama";
    case "external": return "is not served by this server";
    case "anthropic": case "openai": case "openrouter": return "is not in this key's model list";
  }
}

function noModels(account: Account, model: string): string {
  switch (account.provider) {
    case "ollama": return `Ollama (${account.id}) has no tool-capable models installed (ollama pull qwen3 installs one); this chat keeps ${model}`;
    case "external": return `the server of ${account.id} lists no models; load one and try again; this chat keeps ${model}`;
    case "anthropic": case "openai": case "openrouter": return `${account.provider} offers no models for ${account.id}; this chat keeps ${model}`;
  }
}

export async function useAccount(conversation: Conversation, account: Account): Promise<Result<{ conversation: Conversation; note: string }>> {
  const model = conversation.model ?? (await loadConfig()).model;
  if (conversation.antigravity !== null && await busy(conversation.id)) return fail("Wait for this chat’s current turn to finish before switching accounts.");
  const local = account.provider === "ollama" || account.provider === "external";
  const keyed = local || await readApiKey(account.provider, account.profile) !== null;
  if (providerFor(model) === account.provider) {
    await saveConfig(accountPatch(account.provider, account.profile));
    const next = { ...conversation, antigravity: null };
    if (conversation.antigravity !== null) await saveConversation(next);
    const listed = keyed ? await keyModels(account) : null;
    const missing = listed !== null && listed.length > 0 && !listed.includes(model);
    const where = missingWhere(account.provider);
    return ok({ conversation: next, note: `using ${account.id} from the next request${missing ? `; ${model} ${where}, pick one with /model` : ""}${missing ? "" : await contextNote(model)}` });
  }
  const loaded = await provider(account.provider, { profile: account.profile });
  if (!loaded.ok) return loaded;
  const listing = await loaded.data.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
  if (!listing.ok && local) return fail(`${listing.error} This chat keeps ${model}.`);
  const offered = listing.ok ? listing.data : [];
  const next = keyed ? defaultModel(account.provider, offered) : offered.at(0);
  if (next === undefined) return fail(noModels(account, model));
  await saveConfig(accountPatch(account.provider, account.profile));
  const moved = await setModel({ ...conversation, antigravity: null }, next);
  if (!moved.ok) return moved;
  return ok({ conversation: moved.data, note: `using ${account.id}; the model changed from ${model} to ${next} (model picks another)${await contextNote(next)}` });
}

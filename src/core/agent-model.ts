import { provider as loadProvider, type Provider } from "../api";
import { configuredProfile } from "../api/auth";
import { modelCapabilities, providerFor } from "../api/model";
import { errorMessage, fail, loadConfig, ok, type Result } from "../config";
import { readConversation } from "./conversations";
import { learnCatalog } from "./session";

export type AgentModel = { model: string | null; effort: string | null };

export function chooseAgentModel(previous: AgentModel | null, wanted: AgentModel): AgentModel {
  const model = wanted.model ?? previous?.model ?? null;
  const kept = previous !== null && model === previous.model ? previous.effort : null;
  return { model, effort: wanted.effort ?? kept };
}

export const describeAgentModel = (chosen: AgentModel): string =>
  `${chosen.model ?? "the default model"}${chosen.effort !== null ? ` (effort ${chosen.effort})` : ""}`;

const OFFERED_SHOWN = 12;

export function unknownAgentModel(model: string, account: string, offered: string[]): string {
  if (offered.length === 0) return `unknown model ${model} for ${account}; it offers no models`;
  const more = offered.length - OFFERED_SHOWN;
  return `unknown model ${model} for ${account}; it offers ${offered.slice(0, OFFERED_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const modelTokens = (name: string): string[] => name.toLowerCase().match(/[a-z]+|\d+(?:\.\d+)*/g) ?? [];

export function resolveAgentModel(wanted: string, offered: string[]): string | null {
  if (offered.includes(wanted)) return wanted;
  const lower = wanted.toLowerCase();
  const tokens = modelTokens(wanted);
  if (tokens.length === 0) return null;
  const covers = (id: string): boolean => {
    const has = new Set(modelTokens(id));
    return tokens.every(token => has.has(token));
  };
  return offered.find(id => id.toLowerCase() === lower) ?? offered.find(covers) ?? null;
}

export async function checkAgentModel(conversation: string, previous: AgentModel | null, wanted: AgentModel): Promise<Result<AgentModel>> {
  const given = chooseAgentModel(previous, wanted);
  if (given.model === null && given.effort === null) return ok(given);
  const scripted = process.env.ORCA_SCRIPTED;
  if (scripted !== undefined && scripted.length > 0) return ok(given);
  const config = await loadConfig();
  const meta = await readConversation(conversation);
  const named = given.model ?? meta?.model ?? config.model;
  const name = providerFor(named);
  const loaded = await loadProvider(name, { profile: configuredProfile(config, name) });
  if (!loaded.ok) return fail(`${named} needs a ${name} account: ${loaded.error}`);
  const account = loaded.data.account ?? name;
  const chosen = given.model === null ? ok(given) : await listedAgentModel(previous, wanted, given.model, account, loaded.data);
  if (!chosen.ok) return chosen;
  const model = chosen.data.model ?? named;
  if (chosen.data.effort !== null) {
    await learnCatalog(model, loaded.data, true);
    const efforts = modelCapabilities(model).effort;
    if (!efforts.includes(chosen.data.effort))
      return fail(efforts.length === 0 ? `${model} has no effort setting; spawn it without effort` : `effort ${chosen.data.effort} is unsupported for ${model}; choose ${efforts.join(", ")}`);
  }
  return chosen;
}

async function listedAgentModel(previous: AgentModel | null, wanted: AgentModel, given: string, account: string, provider: Provider): Promise<Result<AgentModel>> {
  const listed = await provider.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
  if (!listed.ok) return fail(`could not check ${given} with ${account}: ${listed.error}`);
  const resolved = wanted.model === null ? (listed.data.includes(given) ? given : null) : resolveAgentModel(given, listed.data);
  if (resolved === null) return fail(unknownAgentModel(given, account, listed.data));
  return ok(chooseAgentModel(previous, { model: wanted.model === null ? null : resolved, effort: wanted.effort }));
}

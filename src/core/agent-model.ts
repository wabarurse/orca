import { modelCapabilities, UNROUTED } from "../api/model";
import { errorMessage, fail, loadConfig, ok, type Result } from "../config";
import { readConversation } from "./conversations";
import { learnCatalog } from "./session";
import { modelProvider } from "./providers";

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

const needsAccount = (model: string, name: string, error: string): string => name === UNROUTED ? error : `${model} needs a ${name} account: ${error}`;

export async function checkAgentModel(conversation: string, chosen: AgentModel): Promise<Result<AgentModel>> {
  if (chosen.model === null && chosen.effort === null) return ok(chosen);
  const scripted = process.env.ORCA_SCRIPTED;
  if (scripted !== undefined && scripted.length > 0) return ok(chosen);
  const config = await loadConfig();
  const meta = await readConversation(conversation);
  const model = chosen.model ?? meta?.model ?? config.model;
  const { name, provider: loaded } = await modelProvider(conversation, model, config);
  if (!loaded.ok) return fail(needsAccount(model, name, loaded.error));
  const account = loaded.data.account ?? name;
  if (chosen.model !== null) {
    const listed = await loaded.data.models().then((ids): Result<string[]> => ok(ids), (error: unknown): Result<string[]> => fail(errorMessage(error)));
    if (!listed.ok) return fail(`could not check ${model} with ${account}: ${listed.error}`);
    if (!listed.data.includes(model)) return fail(unknownAgentModel(model, account, listed.data));
  }
  if (chosen.effort !== null) {
    await learnCatalog(model, loaded.data, true);
    const efforts = modelCapabilities(model).effort;
    if (!efforts.includes(chosen.effort))
      return fail(efforts.length === 0 ? `${model} has no effort setting; spawn it without effort` : `effort ${chosen.effort} is unsupported for ${model}; choose ${efforts.join(", ")}`);
  }
  return ok(chosen);
}

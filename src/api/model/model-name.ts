import { catalogModels, modelContextLimit } from "./context-window";
import { OLLAMA_PREFIX, providerFor } from "./provider-for";

const COMMAND_WORDS: readonly string[] = ["list", "help"];

export function modelNameProblem(model: string): string | null {
  if (model.length === 0) return "it is empty";
  if (model.startsWith("-")) return "it is an option, not a model id";
  if (/\s/.test(model)) return "a model id has no spaces";
  if (COMMAND_WORDS.includes(model)) return "it is a command word, not a model id";
  return null;
}

const ROUTING_SUFFIX = /:(nitro|floor|exacto|online)$/;
const FINE_TUNE = /^ft:([^:]+):/;

export function listedForm(model: string): string {
  switch (providerFor(model)) {
    case "openrouter": return model.replace(ROUTING_SUFFIX, "");
    case "ollama": return model.slice(OLLAMA_PREFIX.length).includes(":") ? model : `${model}:latest`;
    case "openai": return FINE_TUNE.exec(model)?.[1] ?? model;
    case "anthropic": case "external": return model;
  }
}

export function offersModel(ids: string[], model: string): boolean {
  const form = listedForm(model);
  return ids.some(id => id === model || id === form || id.replace(/-\d{8}$/, "") === model);
}

export function listedWithout(model: string, provider: string): string[] | null {
  const offered = catalogModels(provider);
  if (offered === null || offered.length === 0 || offersModel(offered, model) || modelContextLimit(model) !== undefined) return null;
  return offered;
}

const SHOWN_MODELS = 12;

export const someOf = (ids: string[]): string =>
  ids.length === 0 ? "no models" : `${ids.slice(0, SHOWN_MODELS).join(", ")}${ids.length > SHOWN_MODELS ? ` and ${ids.length - SHOWN_MODELS} more` : ""}`;

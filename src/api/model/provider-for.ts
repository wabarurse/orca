import type { ProviderName } from "../auth";

export const OLLAMA_PREFIX = "ollama:";
export const EXTERNAL_PREFIX = "external:";

export function providerFor(model: string): ProviderName {
  if (model.startsWith(OLLAMA_PREFIX)) return "ollama";
  if (model.startsWith(EXTERNAL_PREFIX)) return "external";
  if (model.includes("/")) return "openrouter";
  return model.startsWith("claude") ? "anthropic" : "openai";
}

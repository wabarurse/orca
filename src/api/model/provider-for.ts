import type { ProviderName } from "../auth";

export const OLLAMA_PREFIX = "ollama:";

export function providerFor(model: string): ProviderName {
  if (model.startsWith(OLLAMA_PREFIX)) return "ollama";
  if (model.includes("/")) return "openrouter";
  return model.startsWith("claude") ? "anthropic" : "openai";
}

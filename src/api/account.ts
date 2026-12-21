import { fail, loadConfig, ok, type Result } from "../config";
import { activeProfile, readApiKey, type ProviderName } from "./auth";
import { claudeCredentials, readClaudeTokens } from "./auth";
import { codexCredentials, readCodexTokens } from "./auth";
import { ANTHROPIC_API_BASE_URL, CODEX_BASE_URL, OPENAI_API_BASE_URL } from "./auth/api-keys";
import { providerFor } from "./model";
import { readOllamaUrl } from "./auth/ollama";
import { readExternal } from "./auth/external";
import type { RecoveryPolicy } from "./errors";
import type { Provider } from "./provider";
import { metered, recordRetry } from "./usage";

async function serverProvider(name: "ollama" | "external", profile: string, recovery: RecoveryPolicy): Promise<Result<Provider>> {
  const account = `${name}:${profile}`;
  if (name === "ollama") {
    const url = await readOllamaUrl(profile);
    if (url === null) return fail(`ollama account '${profile}' is not set up; run /login ollama ${profile}.`);
    const { ollama } = await import("./ollama");
    return ok(metered({ account, ...ollama(url, { recovery, retry: null }) }));
  }
  const server = await readExternal(profile);
  if (server === null) return fail(`external account '${profile}' is not set up; run /login external ${profile} --url <address>.`);
  const { external } = await import("./external");
  return ok(metered({ account, ...external(server, { recovery, retry: null }) }));
}

export async function provider(name: ProviderName, options: { promptCache?: boolean; profile?: string } = {}): Promise<Result<Provider>> {
  const config = await loadConfig();
  const profile = activeProfile(options.profile ?? "");
  const account = `${name}:${profile}`;
  const recovery: RecoveryPolicy = { enabled: true, account, onRetry: event => { recordRetry(name, event); } };
  if (name === "anthropic" && process.env.ANTHROPIC_CUSTOM_HEADERS?.split("\n").some((line) => /^\s*authorization\s*:/i.test(line)) === true) {
    return fail(`custom anthropic authorization headers are unsupported. Run /login anthropic ${profile} to use your subscription.`);
  }
  if (name === "ollama" || name === "external") return serverProvider(name, profile, recovery);
  const key = await readApiKey(name, profile);
  if (key !== null) {
    switch (name) {
      case "anthropic": {
        const { default: Anthropic } = await import("@anthropic-ai/sdk");
        const { anthropic } = await import("./anthropic");
        return ok(metered({ account, ...anthropic(new Anthropic({
          apiKey: key, authToken: null, baseURL: ANTHROPIC_API_BASE_URL, fetchOptions: { redirect: "error" },
        }), { promptCache: options.promptCache ?? (config.anthropicPromptCache === true), recovery }, "") }));
      }
      case "openai": return ok(metered({ account, ...(await import("./openai")).openaiApiKey(key, { recovery }) }));
      case "openrouter": return ok(metered({ account, ...(await import("./openrouter")).openrouter(key, { recovery, retry: null }) }));
    }
  }
  if (name === "openrouter") return fail(`openrouter profile '${profile}' is not signed in; run /login openrouter ${profile}.`);
  if (name === "anthropic") {
    if ((await readClaudeTokens(profile)) === null) return fail(`claude profile '${profile}' is not signed in; run /login anthropic ${profile}.`);
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const { anthropic, CLAUDE_BETAS } = await import("./anthropic");
    return ok(metered({ account, ...anthropic(new Anthropic({
      apiKey: null, authToken: null, baseURL: ANTHROPIC_API_BASE_URL,
      credentials: claudeCredentials(profile),
      defaultHeaders: { "anthropic-beta": CLAUDE_BETAS, "x-api-key": null },
      fetchOptions: { redirect: "error" },
    }), { promptCache: options.promptCache ?? (config.anthropicPromptCache === true), recovery: { enabled: true, account, onRetry: event => recordRetry("anthropic", event) } }) }));
  }
  if ((await readCodexTokens(profile)) === null) return fail(`codex profile '${profile}' is not signed in; run /login openai ${profile}.`);
  const { openai } = await import("./openai");
  return ok(metered({ account, ...openai(codexCredentials(profile), { recovery: { enabled: true, account, onRetry: event => recordRetry("openai", event) } }) }));
}

export async function providerEndpoint(model: string): Promise<string | null> {
  const name = providerFor(model);
  const config = await loadConfig();
  switch (name) {
    case "anthropic": return ANTHROPIC_API_BASE_URL;
    case "openai": return await readApiKey("openai", activeProfile(config.openaiAccount)) !== null ? OPENAI_API_BASE_URL : CODEX_BASE_URL;
    case "openrouter":
    case "ollama":
    case "external": return null;
  }
}

export async function warmProvider(model: string): Promise<void> {
  const url = await providerEndpoint(model);
  if (url !== null) fetch.preconnect(url);
}

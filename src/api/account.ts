import { fail, loadConfig, ok, type Result } from "../config";
import { activeProfile, readApiKey } from "./auth";
import { claudeCredentials, readClaudeTokens } from "./auth";
import { codexCredentials, readCodexTokens } from "./auth";
import { ANTHROPIC_API_BASE_URL, CODEX_BASE_URL, OPENAI_API_BASE_URL } from "./auth/api-keys";
import { providerFor, type NativeProvider } from "./model";
import type { RecoveryPolicy } from "./errors";
import type { Provider } from "./provider";
import { metered, recordRetry } from "./usage";

export async function provider(name: NativeProvider, options: { promptCache?: boolean; profile?: string } = {}): Promise<Result<Provider>> {
  const config = await loadConfig();
  const profile = activeProfile(options.profile ?? "");
  const account = `${name}:${profile}`;
  const recovery: RecoveryPolicy = { enabled: true, account, onRetry: event => { recordRetry(name, event); } };
  if (name === "anthropic" && process.env.ANTHROPIC_CUSTOM_HEADERS?.split("\n").some((line) => /^\s*authorization\s*:/i.test(line)) === true) {
    return fail(`custom anthropic authorization headers are unsupported. Run /login anthropic ${profile} to use your subscription.`);
  }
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
    }
  }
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
  if (name === "anthropic") return ANTHROPIC_API_BASE_URL;
  if (name === "openai") return await readApiKey("openai", activeProfile(config.openaiAccount)) !== null ? OPENAI_API_BASE_URL : CODEX_BASE_URL;
  return null;
}

export async function warmProvider(model: string): Promise<void> {
  const url = await providerEndpoint(model);
  if (url !== null) fetch.preconnect(url);
}

import { claudeProfiles, readClaudeTokens } from "./claude";
import { codexProfiles, readCodexTokens } from "./codex";
import { validateProfile } from "./oauth";
import { apiKeyProfiles, readApiKey } from "./api-keys";
import { readOllamaUrl } from "./ollama";
import { readExternal } from "./external";
import { loadConfig, type Config } from "../../config";

export type ProviderName = "anthropic" | "openai" | "openrouter" | "ollama" | "external";

export type AccountRef = { provider: ProviderName; profile: string };
export const accountId = (ref: AccountRef) => `${ref.provider}:${ref.profile}`;

export type Account = {
  id: string;
  provider: ProviderName;
  profile: string;
  ok: boolean;
  active: boolean;
  source: string;
};

export const activeProfile = (configured: string) => validateProfile(configured !== "" ? configured : "default");

export function configuredProfile(config: Config, name: ProviderName): string {
  switch (name) {
    case "anthropic": return config.account;
    case "openai": return config.openaiAccount;
    case "openrouter": return config.openrouterAccount;
    case "ollama": return config.ollamaAccount;
    case "external": return config.externalAccount;
  }
}

export function accountPatch(name: ProviderName, profile: string): Partial<Config> {
  const saved = profile === "default" ? "" : profile;
  switch (name) {
    case "anthropic": return { account: saved };
    case "openai": return { openaiAccount: saved };
    case "openrouter": return { openrouterAccount: saved };
    case "ollama": return { ollamaAccount: saved };
    case "external": return { externalAccount: saved };
  }
}

export async function legacyProfile(name: ProviderName): Promise<string> {
  return activeProfile(configuredProfile(await loadConfig(), name));
}

const SUBSCRIPTIONS: Record<ProviderName, { profiles: () => string[]; signedIn: (profile: string) => Promise<boolean>; source: string } | null> = {
  anthropic: { profiles: claudeProfiles, signedIn: profile => readClaudeTokens(profile).then(tokens => tokens !== null), source: "claude code (claude subscription)" },
  openai: { profiles: codexProfiles, signedIn: profile => readCodexTokens(profile).then(tokens => tokens !== null), source: "codex (chatgpt subscription)" },
  openrouter: null,
  ollama: null,
  external: null,
};

type Saved = { ok: boolean; source: string; retry: string };

async function savedAccount(name: ProviderName, profile: string): Promise<Saved> {
  switch (name) {
    case "ollama": {
      const url = await readOllamaUrl(profile).catch(() => null);
      return { ok: url !== null, source: `ollama (${url ?? "no address"})`, retry: "" };
    }
    case "external": {
      const server = await readExternal(profile).catch(() => null);
      return { ok: server !== null, source: `external (${server?.url ?? "no address"})`, retry: " --url <address>" };
    }
    case "anthropic": case "openai": case "openrouter":
      return { ok: await readApiKey(name, profile).then(key => key !== null, () => false), source: `${name} (API key)`, retry: name === "openrouter" ? "" : " --key" };
  }
}

export async function accounts(selected?: AccountRef): Promise<Account[]> {
  const out: Account[] = [];
  const names: ProviderName[] = ["anthropic", "openai", "openrouter", "ollama", "external"];
  const add = (name: ProviderName, profile: string, ok: boolean, source: string, retry: string): void => {
    out.push({ id: `${name}:${profile}`, provider: name, profile, ok, active: selected?.provider === name && selected.profile === profile,
      source: ok ? source : `not signed in or invalid credentials; orca login ${name} ${profile}${retry}` });
  };
  for (const name of names) {
    const keys = apiKeyProfiles(name);
    const subscription = SUBSCRIPTIONS[name];
    if (subscription !== null) for (const profile of subscription.profiles()) {
      if (keys.includes(profile)) continue;
      add(name, profile, await subscription.signedIn(profile).catch(() => false), subscription.source, "");
    }
    for (const profile of keys) {
      const saved = await savedAccount(name, profile);
      add(name, profile, saved.ok, saved.source, saved.retry);
    }
  }
  return out;
}

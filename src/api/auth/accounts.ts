import { claudeProfiles, readClaudeTokens } from "./claude";
import { codexProfiles, readCodexTokens } from "./codex";
import { validateProfile } from "./oauth";
import { apiKeyProfiles, readApiKey } from "./api-keys";
import { loadConfig, type Config } from "../../config";
import type { NativeProvider } from "../model/provider-for";

export type ProviderName = string;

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
  if (name === "anthropic") return config.account;
  if (name === "openai") return config.openaiAccount;
  return config.providerAccounts[name] ?? "";
}

export function accountPatch(name: ProviderName, profile: string): Partial<Config> {
  const saved = profile === "default" ? "" : profile;
  if (name === "anthropic") return { account: saved };
  if (name === "openai") return { openaiAccount: saved };
  return { providerAccounts: { [name]: saved } };
}

export async function legacyProfile(name: ProviderName): Promise<string> {
  return activeProfile(configuredProfile(await loadConfig(), name));
}

const SUBSCRIPTIONS: Record<NativeProvider, { profiles: () => string[]; signedIn: (profile: string) => Promise<boolean>; source: string }> = {
  anthropic: { profiles: claudeProfiles, signedIn: profile => readClaudeTokens(profile).then(tokens => tokens !== null), source: "claude code (claude subscription)" },
  openai: { profiles: codexProfiles, signedIn: profile => readCodexTokens(profile).then(tokens => tokens !== null), source: "codex (chatgpt subscription)" },
};

export type StoredAccount = { name: string; source: (profile: string) => Promise<{ ok: boolean; source: string }>; retry: string };

export async function accounts(selected?: AccountRef, stored: StoredAccount[] = []): Promise<Account[]> {
  const out: Account[] = [];
  const names: NativeProvider[] = ["anthropic", "openai"];
  const add = (name: ProviderName, profile: string, ok: boolean, source: string, retry: string): void => {
    out.push({ id: `${name}:${profile}`, provider: name, profile, ok, active: selected?.provider === name && selected.profile === profile,
      source: ok ? source : `not signed in or invalid credentials; orca login ${name} ${profile}${retry}` });
  };
  for (const name of names) {
    const keys = apiKeyProfiles(name);
    const subscription = SUBSCRIPTIONS[name];
    for (const profile of subscription.profiles()) {
      if (keys.includes(profile)) continue;
      add(name, profile, await subscription.signedIn(profile).catch(() => false), subscription.source, "");
    }
    for (const profile of keys)
      add(name, profile, await readApiKey(name, profile).then(key => key !== null, () => false), `${name} (API key)`, " --key");
  }
  for (const entry of stored) for (const profile of apiKeyProfiles(entry.name)) {
    const described = await entry.source(profile).catch(() => ({ ok: false, source: "" }));
    add(entry.name, profile, described.ok, described.source, entry.retry);
  }
  return out;
}

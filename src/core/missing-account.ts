import { accounts, claudeProfiles, codexProfiles, configuredProfile, DEFAULT_PROFILE, storedProviders, type Account, type ProviderName } from "../api/auth";
import { readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { isNative, modelNameProblem, UNROUTED } from "../api/model";
import { loadConfig } from "../config";
import { readConversation } from "./conversations";
import { allAccounts, providerOf } from "./providers";

export type MissingAccount =
  | { kind: "none" }
  | { kind: "provider"; model: string; provider: ProviderName; others: string[] }
  | { kind: "profile"; provider: ProviderName; profile: string; others: string[] };

const scripted = (): boolean => (process.env.ORCA_SCRIPTED ?? "").length > 0;

export async function neverSignedIn(): Promise<boolean> {
  if (scripted() || [...claudeProfiles(), ...codexProfiles(), ...storedProviders()].length > 0) return false;
  return (await readAntigravityProfiles()).profiles.length === 0;
}

export async function missingAccount(conversation: string, override: string | null): Promise<MissingAccount | null> {
  if (scripted()) return null;
  const chat = await readConversation(conversation);
  if ((chat?.antigravity ?? null) !== null) return null;
  const config = await loadConfig();
  const model = override ?? chat?.model ?? config.model;
  if (modelNameProblem(model) !== null) return null;
  const provider = await providerOf(conversation, model);
  const configured = configuredProfile(config, provider);
  const profile = configured.length > 0 ? configured : DEFAULT_PROFILE;
  const selected = (list: Account[]): boolean => list.some(account => account.ok && account.provider === provider && account.profile === profile);
  if (isNative(provider) && selected(await accounts())) return null;
  const every = await allAccounts(conversation);
  if (selected(every)) return null;
  const signedIn = every.filter(account => account.ok);
  const own = signedIn.filter(account => account.provider === provider).map(account => account.id);
  if (own.length > 0) return { kind: "profile", provider, profile, others: own };
  const google = (await readAntigravityProfiles()).profiles.map(name => `gemini:${name}`);
  const others = [...signedIn.map(account => account.id), ...google];
  if (others.length === 0) return { kind: "none" };
  return provider === UNROUTED ? null : { kind: "provider", model, provider, others };
}

export function missingAccountText(missing: MissingAccount, where: "tui" | "shell"): string {
  const command = where === "tui" ? "/" : "orca ";
  switch (missing.kind) {
    case "none": return where === "tui" ? "no account is signed in yet. run /login first."
      : "no account is signed in yet. run orca login anthropic first (or another provider: orca login lists them).";
    case "provider": return `${missing.model} runs on ${missing.provider}, and no ${missing.provider} account is signed in. run ${command}login ${missing.provider}, or pick another model with ${command}model (signed in: ${missing.others.join(", ")}).`;
    case "profile": {
      const name = missing.profile === DEFAULT_PROFILE ? "" : ` ${missing.profile}`;
      return `${missing.provider}:${missing.profile} is not signed in. run ${command}login ${missing.provider}${name}, or switch with ${command}accounts (signed in: ${missing.others.join(", ")}).`;
    }
  }
}

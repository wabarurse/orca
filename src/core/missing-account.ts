import { accounts, apiKeyProfiles, claudeProfiles, codexProfiles, configuredProfile, DEFAULT_PROFILE, storedProviders, type ProviderName } from "../api/auth";
import { readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { isNative, modelNameProblem, UNROUTED } from "../api/model";
import { loadConfig } from "../config";
import { readConversation, saveConversation, type Conversation } from "./conversations";
import { providerOf } from "./providers";

export type MissingAccount =
  | { kind: "none" }
  | { kind: "provider"; model: string; provider: ProviderName; others: string[] }
  | { kind: "profile"; provider: ProviderName; profile: string; others: string[] };

export const ACCOUNT_WAIT_MS = 1000;

type RouteOf = (conversation: string, model: string) => Promise<string>;

async function savedAccounts(): Promise<{ provider: ProviderName; profile: string }[]> {
  const native = (await accounts()).filter(account => account.ok);
  const plugins = storedProviders().filter(name => !isNative(name)).flatMap(provider => apiKeyProfiles(provider).map(profile => ({ provider, profile })));
  const google = (await readAntigravityProfiles()).profiles.map(profile => ({ provider: "gemini", profile }));
  return [...native, ...plugins, ...google];
}

const scripted = (): boolean => (process.env.ORCA_SCRIPTED ?? "").length > 0;

export async function neverSignedIn(): Promise<boolean> {
  if (scripted() || [...claudeProfiles(), ...codexProfiles(), ...storedProviders().flatMap(apiKeyProfiles)].length > 0) return false;
  return (await readAntigravityProfiles()).profiles.length === 0;
}

export async function onGoogleOnly(chat: Conversation): Promise<Conversation> {
  if (scripted() || chat.antigravity !== null) return chat;
  const { selected } = await readAntigravityProfiles();
  if (selected === null || (await savedAccounts()).some(account => account.provider !== "gemini")) return chat;
  const next = { ...chat, antigravity: { profile: selected, model: null } };
  await saveConversation(next);
  return next;
}

async function findMissing(conversation: string, override: string | null, routeOf: RouteOf): Promise<MissingAccount | null> {
  if (scripted()) return null;
  const chat = await readConversation(conversation);
  if ((chat?.antigravity ?? null) !== null) return null;
  const config = await loadConfig();
  const model = override ?? chat?.model ?? config.model;
  if (modelNameProblem(model) !== null) return null;
  const provider = await routeOf(conversation, model);
  if (provider === UNROUTED) return null;
  const configured = configuredProfile(config, provider);
  const profile = configured.length > 0 ? configured : DEFAULT_PROFILE;
  const saved = await savedAccounts();
  if (saved.some(account => account.provider === provider && account.profile === profile)) return null;
  if (saved.length === 0) return { kind: "none" };
  const own = saved.filter(account => account.provider === provider);
  const others = (own.length > 0 ? own : saved).map(account => `${account.provider}:${account.profile}`);
  return own.length > 0 ? { kind: "profile", provider, profile, others } : { kind: "provider", model, provider, others };
}

export async function missingAccount(conversation: string, override: string | null, routeOf: RouteOf = providerOf): Promise<MissingAccount | null> {
  const late = Promise.withResolvers<null>();
  const timer = setTimeout(() => { late.resolve(null); }, ACCOUNT_WAIT_MS);
  const found = findMissing(conversation, override, routeOf).catch((): null => null);
  return Promise.race([found, late.promise]).finally(() => { clearTimeout(timer); });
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

import type { ContentBlock } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { metered, provider as loadProvider, type CompleteRequest, type Provider, type Turn } from "../api";
import { accounts, configuredProfile, readStored, type Account, type AccountRef, type StoredAccount } from "../api/auth";
import { modelErrorFrom, ModelRequestError } from "../api/errors";
import { isNative, looksNative, providerFor, rememberCatalogEfforts, rememberCatalogFast, rememberCatalogLimits, rememberRoutes, UNROUTED, type ModelRoute } from "../api/model";
import { callTrace } from "../api/usage";
import { fail, loadConfig, ok, type Config, type Result } from "../config";
import { hostCall, type Frontend } from "./host/client";
import type { ManifestProvider } from "./host/manifest";
import { fillTemplate } from "./host/manifest";
import { ErrorRecord, ProviderDeltaRecord, type ProviderOp, type WireRequest } from "./host/provider";
import { enabledOf, hostRegistry } from "./host/remote";

export type PluginRoute = { plugin: string; entry: ManifestProvider };

let current: PluginRoute[] = [];

const modelRoute = ({ entry }: PluginRoute): ModelRoute => ({
  name: entry.name, label: entry.label, prefix: entry.prefix, namespaced: entry.namespaced, suffixes: entry.suffixes, tag: entry.tag,
  effort: entry.effort, fast: entry.fast, summaryEffort: entry.summaryEffort, summaryRoom: entry.summaryRoom, slowMs: entry.slowMs,
});

export async function loadRoutes(conversation: string): Promise<PluginRoute[]> {
  const registry = await hostRegistry(conversation);
  current = registry.ok ? enabledOf(registry.data).flatMap(plugin => plugin.manifest.contributes.providers.map(entry => ({ plugin: plugin.name, entry }))) : [];
  rememberRoutes(current.map(modelRoute));
  return current;
}

export const pluginRoutes = (): PluginRoute[] => current;
export const pluginRoute = (name: string): PluginRoute | null => current.find(route => route.entry.name === name) ?? null;

export async function providerOf(conversation: string, model: string): Promise<string> {
  if (!looksNative(model)) await loadRoutes(conversation);
  return providerFor(model);
}

export const NO_PLUGIN_PROVIDER = "no provider plugin that is on in this chat's bubble serves it; orca plugin list shows the plugins (orca plugin enable <name> turns one on)";

export async function providerNamed(conversation: string, name: string, profile: string): Promise<Result<Provider>> {
  if (isNative(name)) return loadProvider(name, { profile });
  const route = pluginRoute(name) ?? (await loadRoutes(conversation), pluginRoute(name));
  if (route === null) return fail(name === UNROUTED ? `the model has an id ${NO_PLUGIN_PROVIDER}.` : `provider ${name}: ${NO_PLUGIN_PROVIDER}.`);
  const named = profile.length > 0 ? profile : "default";
  if (await readStored(name, named) === null) return fail(`${name} account '${named}' is not set up; run /login ${name} ${named}.`);
  return ok(pluginProvider(conversation, route, named));
}

export async function modelProvider(conversation: string, model: string, config: Config | null = null): Promise<{ name: string; provider: Result<Provider> }> {
  const name = await providerOf(conversation, model);
  return { name, provider: await providerNamed(conversation, name, configuredProfile(config ?? await loadConfig(), name)) };
}

const Passed = <T>() => z.custom<T>(() => true);
const UsageRecord = z.object({ input: z.number(), cachedInput: z.number().nullish(), cacheWriteInput: z.number().nullish(), output: z.number(), reasoning: z.number().nullish() });
const TurnRecord = z.object({
  content: z.array(Passed<ContentBlock>()), stop: z.enum(["end", "tool_use", "limit", "pause", "refusal", "error"]),
  usage: UsageRecord.nullish(), inputTokens: z.number().nullish(), completion: z.string().nullish(),
});
const CompleteAnswer = z.union([z.object({ ok: z.literal(true), turn: TurnRecord }), z.object({ ok: z.literal(false), error: ErrorRecord })]);
const ModelRecord = z.object({ id: z.string(), context: z.number().nullable(), efforts: z.array(z.string()).nullable(), fast: z.boolean().nullable(), detail: z.string().nullable(), preferred: z.boolean() });
const ResultRecord = z.union([z.object({ ok: z.literal(true), data: z.string() }), z.object({ ok: z.literal(false), error: z.string() })]);
const SearchAnswer = z.object({ sources: z.array(z.object({ url: z.string(), title: z.string().optional(), excerpt: z.string().optional() })) });

type Listed = z.infer<typeof ModelRecord>;
const details = new Map<string, Listed>();
export const listedModel = (id: string): Listed | null => details.get(id) ?? null;

function turnOf(raw: z.infer<typeof TurnRecord>): Turn {
  const usage = raw.usage === null || raw.usage === undefined ? null : {
    input: raw.usage.input, output: raw.usage.output,
    ...(raw.usage.cachedInput !== null && raw.usage.cachedInput !== undefined ? { cachedInput: raw.usage.cachedInput } : {}),
    ...(raw.usage.cacheWriteInput !== null && raw.usage.cacheWriteInput !== undefined ? { cacheWriteInput: raw.usage.cacheWriteInput } : {}),
    ...(raw.usage.reasoning !== null && raw.usage.reasoning !== undefined ? { reasoning: raw.usage.reasoning } : {}),
  };
  return {
    content: raw.content, stop: raw.stop,
    ...(usage !== null ? { usage } : {}),
    ...(raw.inputTokens !== null && raw.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
    ...(raw.completion !== null && raw.completion !== undefined ? { completion: raw.completion } : {}),
  };
}

const unreachable = (route: PluginRoute, error: string): Error =>
  new ModelRequestError("permanent", undefined, "setup", `${route.entry.name} (plugin ${route.plugin}) did not answer: ${error}. orca reload restarts the plugin host.`);

export function wireRequest(request: CompleteRequest, profile: string): WireRequest {
  return {
    model: request.model, profile, system: request.system ?? null, messages: request.messages, tools: request.tools, maxTokens: request.maxTokens,
    format: request.format ?? null, settings: request.settings ?? null, cacheScope: request.cacheScope ?? null,
  };
}

function call<T>(conversation: string, route: PluginRoute, op: ProviderOp, params: unknown, schema: z.ZodType<T>, extra: { signal: AbortSignal | null; frontend: Frontend | null; stream: ((data: unknown) => void) | null }): Promise<Result<T>> {
  return hostCall(conversation, "provider", { plugin: route.plugin, provider: route.entry.name, op, params }, schema, { frontend: extra.frontend, signal: extra.signal, repeat: false, stream: extra.stream });
}

const NOTHING = { signal: null, frontend: null, stream: null };

export function pluginProvider(conversation: string, route: PluginRoute, profile: string): Provider {
  const name = route.entry.name;
  return metered({
    name, account: `${name}:${profile}`,
    async complete(request) {
      const trace = callTrace();
      const stream = (data: unknown): void => {
        const delta = ProviderDeltaRecord.safeParse(data);
        if (!delta.success) return;
        switch (delta.data.kind) {
          case "text": request.onText(delta.data.text); return;
          case "token": trace.firstToken(); return;
          case "notice": request.onNotice?.(delta.data.text); return;
          case "retry": trace.retry(name, delta.data.event); return;
        }
      };
      const answer = await call(conversation, route, "complete", wireRequest(request, profile), CompleteAnswer, { signal: request.signal ?? null, frontend: null, stream });
      if (!answer.ok) throw unreachable(route, answer.error);
      if (!answer.data.ok) throw modelErrorFrom(answer.data.error);
      return turnOf(answer.data.turn);
    },
    async models() {
      const answer = await call(conversation, route, "models", { profile }, z.array(ModelRecord), NOTHING);
      if (!answer.ok) throw new Error(answer.error);
      for (const model of answer.data) details.set(model.id, model);
      rememberCatalogLimits(answer.data.map(model => [model.id, model.context]));
      rememberCatalogEfforts(answer.data.map(model => [model.id, model.efforts]));
      rememberCatalogFast(answer.data.map(model => [model.id, model.fast]));
      return answer.data.map(model => model.id);
    },
    ...(route.entry.search ? { search: async request => {
      const answer = await call(conversation, route, "search", { profile, model: request.model, query: request.query, maxResults: request.maxResults, settings: request.settings ?? null }, SearchAnswer, { ...NOTHING, signal: request.signal });
      if (!answer.ok) throw new Error(answer.error);
      return { sources: answer.data.sources.map(source => ({ url: source.url, ...(source.title !== undefined ? { title: source.title } : {}), ...(source.excerpt !== undefined ? { excerpt: source.excerpt } : {}) })) };
    } } : {}),
  });
}

export function preferredModel(offered: string[]): string | undefined {
  return offered.find(id => details.get(id)?.preferred === true) ?? offered.at(0);
}

export async function providerWarning(conversation: string, model: string, profile: string): Promise<string | null> {
  const route = pluginRoute(providerFor(model));
  if (route === null) return null;
  const answer = await call(conversation, route, "warning", { profile, model }, z.string().nullable(), { ...NOTHING, signal: AbortSignal.timeout(10_000) });
  return answer.ok ? answer.data : null;
}

function storedAccount(route: PluginRoute): StoredAccount {
  const { entry } = route;
  const retry = entry.login.includes("url") && (entry.url?.default ?? null) === null ? " --url <address>" : "";
  return {
    name: entry.name, retry,
    source: async profile => {
      const stored = await readStored(entry.name, profile);
      if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return { ok: false, source: "" };
      const values: Record<string, unknown> = { ...stored, label: entry.label, name: entry.name };
      const source = entry.account === null ? `${entry.label} (${entry.name})` : fillTemplate(entry.account, values);
      return source === null ? { ok: false, source: "" } : { ok: true, source };
    },
  };
}

export async function allAccounts(conversation: string | null, selected?: AccountRef): Promise<Account[]> {
  const routes = conversation === null ? current : await loadRoutes(conversation);
  return accounts(selected, routes.map(storedAccount));
}

export type LoginInput = { profile: string; kind: "key" | "oauth" | "url"; url: string | null; key: boolean; settings: Record<string, string> };

export function parsePluginLogin(route: PluginRoute, args: string[], usage: string): Result<LoginInput> {
  const { entry } = route;
  const [first, ...after] = args;
  const named = first !== undefined && !first.startsWith("--");
  const profile = named ? first : "default";
  const flags = named ? after : args;
  let key = false, url: string | null = null;
  const settings: Record<string, string> = {};
  for (let at = 0; at < flags.length; at++) {
    const flag = flags[at] ?? "";
    if (flag === "--key" && entry.login.includes("key") && !key) { key = true; continue; }
    const value = flags[at + 1];
    if (value === undefined || value.trim() === "") return fail(usage);
    if (flag === "--url" && entry.login.includes("url") && url === null) { url = value; at++; continue; }
    const setting = entry.settings.find(s => `--${s.name}` === flag);
    if (setting === undefined || settings[setting.name] !== undefined) return fail(usage);
    if (setting.type === "integer" && !/^\d+$/.test(value.trim())) return fail(`--${setting.name} takes a whole number (got ${JSON.stringify(value)})`);
    settings[setting.name] = value.trim();
    at++;
  }
  const kind = entry.login.includes("url") ? "url" : key ? "key" : entry.login[0] ?? "key";
  return ok({ profile, kind, url, key: kind === "key" || key, settings });
}

export type LoginIo = {
  input: (prompt: string, initial: string) => Promise<Result<string>>;
  secret: (prompt: string) => Promise<Result<string>>;
  write: (text: string) => void;
  openBrowser: (url: string) => Promise<void>;
  signal: AbortSignal | null;
};

export async function pluginLogin(conversation: string, route: PluginRoute, login: LoginInput, io: LoginIo): Promise<Result<string>> {
  const { entry } = route;
  const id = `${entry.name}:${login.profile}`;
  const example = entry.url?.example ?? null;
  const url = login.kind !== "url" ? ok(null) : login.url !== null ? ok(login.url)
    : await io.input(`${entry.label} address for ${id}${example === null ? "" : ` (for example ${example})`}: `, entry.url?.default ?? "");
  if (!url.ok) return url;
  const key = login.key ? await io.secret(`API key for ${id}: `) : ok(null);
  if (!key.ok) return key;
  const frontend: Frontend = async ask => {
    if (ask.kind === "note" || ask.kind === "say") io.write(ask.text);
    if (ask.kind === "browse") await io.openBrowser(ask.url);
    return null;
  };
  const answer = await call(conversation, route, "login", { profile: login.profile, kind: login.kind, url: url.data, key: key.data, settings: login.settings }, ResultRecord, { signal: io.signal, frontend, stream: null });
  if (!answer.ok) return fail(`${entry.name} (plugin ${route.plugin}) did not answer the login: ${answer.error}`);
  return answer.data;
}

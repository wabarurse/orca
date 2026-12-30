import { copyFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { paths } from "./paths";
import { asRecord, errorMessage, fail, ok, type Result } from "./result";

export type Runner = "plain" | string;

export type Config = {
  model: string;
  account: string;
  openaiAccount: string;
  providerAccounts: Record<string, string>;
  anthropicPromptCache: boolean;
  smallSummaries: boolean;
  toolConcurrency: number;
  maxLaunchDepth: number;
  maxProcesses: number;
  maxStartsPerMinute: number;
  maxCommandProcesses: number;
  maxTreeProcesses: number;
  memoryGuard: boolean;
  memoryFloorPercent: number;
  maxToolResultBytes: number;
  maxToolOutputBytes: number;
  plugins: string[];
  approved: string[];
  untrusted: string[];
  runner: Runner;
  notifications: boolean;
  notificationChannel: string;
};

export const defaults: Config = {
  model: "claude-sonnet-5-5",
  account: "",
  openaiAccount: "",
  providerAccounts: {},
  anthropicPromptCache: true,
  smallSummaries: true,
  toolConcurrency: 4,
  maxLaunchDepth: 8,
  maxProcesses: 0,
  maxStartsPerMinute: 60,
  maxCommandProcesses: 1000,
  maxTreeProcesses: 200,
  memoryGuard: true,
  memoryFloorPercent: 2,
  maxToolResultBytes: 16 * 1024,
  maxToolOutputBytes: 64 * 1024 * 1024,
  plugins: [],
  approved: [],
  untrusted: [],
  runner: "plain",
  notifications: true,
  notificationChannel: "auto",
};

let warned = "";

const strings = (value: unknown, fallback: string[]): string[] =>
  Array.isArray(value) && value.every(item => typeof item === "string") ? value : fallback;
const integer = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
const text = (value: unknown, fallback: string): string => typeof value === "string" ? value : fallback;
const flag = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;

const PROVIDER_ACCOUNT = /^([a-z][a-z0-9-]{0,39})Account$/;
const NATIVE_ACCOUNTS = new Set(["account", "openaiAccount"]);

function providerAccounts(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = PROVIDER_ACCOUNT.exec(key)?.[1];
    if (name !== undefined && !NATIVE_ACCOUNTS.has(key) && typeof value === "string") out[name] = value;
  }
  return out;
}

const accountKeys = (accounts: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(accounts).map(([name, profile]) => [`${name}Account`, profile]));

export function parseConfig(raw: Record<string, unknown>): Config {
  return {
    model: text(raw.model, defaults.model),
    account: text(raw.account, defaults.account),
    openaiAccount: text(raw.openaiAccount, defaults.openaiAccount),
    providerAccounts: providerAccounts(raw),
    anthropicPromptCache: flag(raw.anthropicPromptCache, defaults.anthropicPromptCache),
    smallSummaries: flag(raw.smallSummaries, defaults.smallSummaries),
    toolConcurrency: integer(raw.toolConcurrency, 1, 32, defaults.toolConcurrency),
    maxLaunchDepth: integer(raw.maxLaunchDepth, 3, 64, defaults.maxLaunchDepth),
    maxProcesses: integer(raw.maxProcesses, 0, 2000, defaults.maxProcesses),
    maxStartsPerMinute: integer(raw.maxStartsPerMinute, 4, 2000, defaults.maxStartsPerMinute),
    maxCommandProcesses: integer(raw.maxCommandProcesses, 50, 20_000, defaults.maxCommandProcesses),
    maxTreeProcesses: integer(raw.maxTreeProcesses, 50, 20_000, defaults.maxTreeProcesses),
    memoryGuard: flag(raw.memoryGuard, defaults.memoryGuard),
    memoryFloorPercent: integer(raw.memoryFloorPercent, 1, 20, defaults.memoryFloorPercent),
    maxToolResultBytes: integer(raw.maxToolResultBytes, 512, 65536, defaults.maxToolResultBytes),
    maxToolOutputBytes: integer(raw.maxToolOutputBytes, 1024, 256 * 1024 * 1024, defaults.maxToolOutputBytes),
    plugins: strings(raw.plugins, defaults.plugins),
    approved: strings(raw.approved, defaults.approved),
    untrusted: strings(raw.untrusted, defaults.untrusted),
    runner: text(raw.runner, defaults.runner),
    notifications: flag(raw.notifications, defaults.notifications),
    notificationChannel: text(raw.notificationChannel, defaults.notificationChannel),
  };
}

export async function readConfigTable(): Promise<Result<Record<string, unknown>>> {
  const file = Bun.file(paths.config);
  if (!(await file.exists())) return ok({});
  try {
    const parsed: unknown = Bun.TOML.parse(await file.text());
    return ok(asRecord(parsed) ?? {});
  } catch (error) { return fail(errorMessage(error)); }
}

function configOf(table: Result<Record<string, unknown>>): Config {
  if (table.ok) return parseConfig(table.data);
  const warning = `orca: ignoring ${paths.config}: ${table.error}`;
  if (warning !== warned) console.error(warning);
  warned = warning;
  return { ...defaults };
}

export async function loadConfig(): Promise<Config> {
  return configOf(await readConfigTable());
}

export async function saveConfig(patch: Partial<Config>): Promise<Config> {
  const table = await readConfigTable();
  const current = configOf(table);
  const next = { ...current, ...patch, providerAccounts: { ...current.providerAccounts, ...patch.providerAccounts } };
  await mkdir(dirname(paths.config), { recursive: true, mode: 0o700 });
  if (!table.ok) await copyFile(paths.config, `${paths.config}.invalid`);
  const { providerAccounts: accounts, ...plain } = next;
  await Bun.write(paths.config, Bun.TOML.stringify({ ...(table.ok ? table.data : {}), ...plain, ...accountKeys(accounts) }));
  return next;
}

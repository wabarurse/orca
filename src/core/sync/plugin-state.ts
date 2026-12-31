import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig, paths, saveConfig } from "../../config";
import { withStorageLock } from "../lock";
import { PLUGIN } from "./items";
import { readParsed, syncDir, syncLock, writeJson } from "./transport";

const KnownPlugin = z.object({
  hash: z.string(), stamp: z.string(),
  state: z.enum(["synced", "gone"]).default("synced"),
  seenAt: z.number().default(0), seenStamp: z.string().nullable().default(null),
});
export type KnownPlugin = z.infer<typeof KnownPlugin>;
const KnownPlugins = z.record(z.string(), KnownPlugin);
export type KnownPlugins = z.infer<typeof KnownPlugins>;

const pluginsFile = (): string => join(syncDir(), "plugins.json");
export const readKnown = async (): Promise<KnownPlugins> => await readParsed(pluginsFile(), KnownPlugins) ?? {};
export const saveKnown = (known: KnownPlugins): Promise<void> => writeJson(pluginsFile(), known);
export const synced = (hash: string, stamp: string): KnownPlugin => ({ hash, stamp, state: "synced", seenAt: 0, seenStamp: null });
export const gone = (hash: string, stamp: string): KnownPlugin => ({ ...synced(hash, stamp), state: "gone" });

export async function changeKnown(change: (known: KnownPlugins) => Promise<void> | void): Promise<void> {
  await withStorageLock(syncLock("plugins"), async () => {
    const known = await readKnown();
    await change(known);
    await saveKnown(known);
  });
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

export async function pluginNames(): Promise<string[] | null> {
  const names = await readdir(paths.plugins).catch(() => null);
  return names === null ? null : names.filter(name => PLUGIN.test(name));
}

export async function pluginMissing(name: string): Promise<boolean> {
  const entries = await readdir(paths.plugins).catch(() => null);
  if (entries === null || entries.includes(name)) return false;
  for (const entry of entries.filter(n => n.startsWith(".install-"))) if (await exists(join(paths.plugins, entry, name))) return false;
  return await exists(paths.plugins) && !await exists(join(paths.plugins, name));
}

export const deletedPlugins = async (): Promise<string[]> => Object.entries(await readKnown()).filter(([, entry]) => entry.state === "gone").map(([name]) => name);

export async function forgetPlugin(name: string): Promise<string[]> {
  const config = await loadConfig(), approved = config.approved.filter(pin => !pin.startsWith(`${name}@`)), ran = config.runner === name;
  if (approved.length !== config.approved.length || ran) await saveConfig({ approved, runner: ran ? "plain" : config.runner });
  return ran ? [`${name} was the runner here; agents now start with the plain runner (/mux picks another)`] : [];
}

export async function syncSwitched(name: string): Promise<void> {
  await changeKnown(async known => { if (await pluginMissing(name)) delete known[name]; });
}

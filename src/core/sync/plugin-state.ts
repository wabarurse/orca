import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig, paths, saveConfig } from "../../config";
import { listBubbles, setBubblePlugin } from "../bubbles";
import { withStorageLock } from "../lock";
import { PLUGIN } from "./items";
import { readParsed, syncDir, syncLock, writeJson } from "./transport";

const KnownPlugin = z.object({
  hash: z.string(), stamp: z.string(),
  state: z.enum(["synced", "gone", "kept"]).default("synced"),
  missingSince: z.string().nullable().default(null),
});
export type KnownPlugin = z.infer<typeof KnownPlugin>;
const KnownPlugins = z.record(z.string(), KnownPlugin);
export type KnownPlugins = z.infer<typeof KnownPlugins>;

const pluginsFile = (): string => join(syncDir(), "plugins.json");
export const readKnown = async (): Promise<KnownPlugins> => await readParsed(pluginsFile(), KnownPlugins) ?? {};
export const saveKnown = (known: KnownPlugins): Promise<void> => writeJson(pluginsFile(), known);
export const synced = (hash: string, stamp: string): KnownPlugin => ({ hash, stamp, state: "synced", missingSince: null });
export const gone = (hash: string, stamp: string): KnownPlugin => ({ hash, stamp, state: "gone", missingSince: null });
export const kept = (hash: string, stamp: string): KnownPlugin => ({ hash, stamp, state: "kept", missingSince: null });

export async function changeKnown(change: (known: KnownPlugins) => Promise<void> | void): Promise<void> {
  await withStorageLock(syncLock("plugins"), async () => {
    const known = await readKnown();
    await change(known);
    await saveKnown(known);
  });
}

export type PluginsFolder = { names: ReadonlySet<string>; changedMs: number };

export async function pluginsFolder(): Promise<PluginsFolder | null> {
  try { return { names: new Set((await readdir(paths.plugins)).filter(name => PLUGIN.test(name))), changedMs: (await stat(paths.plugins)).mtimeMs }; }
  catch { return null; }
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

export async function pluginMissing(name: string): Promise<boolean> {
  const entries = await readdir(paths.plugins).catch(() => null);
  if (entries === null || entries.includes(name)) return false;
  for (const entry of entries.filter(n => n.startsWith(".install-"))) if (await exists(join(paths.plugins, entry, name))) return false;
  return await exists(paths.plugins) && !await exists(join(paths.plugins, name));
}

export async function forgetPlugin(name: string): Promise<void> {
  const config = await loadConfig();
  const approved = config.approved.filter(pin => !pin.startsWith(`${name}@`)), plugins = config.plugins.filter(entry => entry !== name);
  const runner = config.runner === name ? "plain" : config.runner;
  if (approved.length !== config.approved.length || plugins.length !== config.plugins.length || runner !== config.runner) await saveConfig({ approved, plugins, runner });
  for (const bubble of await listBubbles()) {
    if (bubble.plugins.on.includes(name) || bubble.plugins.off.includes(name)) await setBubblePlugin(bubble.id, name, null);
  }
}

export async function syncSwitched(name: string, on: boolean): Promise<void> {
  await changeKnown(async known => {
    const entry = known[name];
    if (entry === undefined) return;
    if (!on || await pluginMissing(name)) delete known[name];
    else if (entry.state === "kept") known[name] = { ...entry, state: "gone" };
  });
}

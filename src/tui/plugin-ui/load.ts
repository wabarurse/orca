import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { z } from "zod";
import { errorMessage, fail, loadConfig, ok, type Result } from "../../config";
import type { RegistryPlugin } from "../../core/host/plugin";
import { approvalOf, pluginHash } from "../../core/plugins/loader";
import type { BoxComponent, TabComponent } from "./api";
import { registerUiModules } from "./modules";

export type Loaded = { boxes: Map<string, BoxComponent<unknown>>; tabs: Map<string, TabComponent> };

const isFunction = (value: unknown): boolean => typeof value === "function";
const Boxes = z.record(z.string(), z.custom<BoxComponent<unknown>>(isFunction)).default({});
const Tabs = z.record(z.string(), z.custom<TabComponent>(isFunction)).default({});
const UiModule = z.object({ components: z.object({ boxes: Boxes, tabs: Tabs }) });

const imported = new Map<string, Promise<Result<Loaded>>>();

async function within(dir: string, file: string): Promise<Result<string>> {
  const path = join(dir, file);
  const info = await lstat(path).catch(() => null);
  if (info === null || !info.isFile()) return fail(`${file} is not a file in the plugin folder`);
  const [root, real] = await Promise.all([realpath(dir), realpath(path)]);
  return real.startsWith(root + sep) ? ok(real) : fail(`${file} is outside the plugin folder`);
}

export async function approvedUi(plugin: RegistryPlugin): Promise<Result<string>> {
  const file = plugin.manifest.ui;
  if (file === null) return fail(`${plugin.name} has no ui`);
  const path = await within(plugin.dir, file);
  if (!path.ok) return path;
  const hash = await pluginHash(plugin.dir);
  if (hash !== plugin.hash) return fail(`${plugin.name} changed since the plugin host loaded it; run orca plugin update ${plugin.name}, then orca reload`);
  if (plugin.source === "user") {
    const problem = approvalOf(plugin.name, hash, (await loadConfig()).approved);
    if (problem !== null) return fail(`${plugin.name}: ${problem}`);
  }
  return path;
}

async function importUi(plugin: RegistryPlugin, path: string): Promise<Result<Loaded>> {
  registerUiModules();
  let module: unknown;
  try { module = await import(`${path}?orca-ui=${plugin.hash}`); }
  catch (error) { return fail(`${plugin.manifest.ui ?? "ui"} does not load: ${errorMessage(error)}`); }
  const parsed = UiModule.safeParse(module);
  if (!parsed.success) return fail(`${plugin.manifest.ui ?? "ui"} must export components: { boxes: { <event>: props => renderable }, tabs: { <tab>: props => view } }`);
  return ok({
    boxes: new Map(Object.entries(parsed.data.components.boxes)),
    tabs: new Map(Object.entries(parsed.data.components.tabs)),
  });
}

export async function loadUi(plugin: RegistryPlugin): Promise<Result<Loaded>> {
  const path = await approvedUi(plugin).catch((error: unknown) => fail(errorMessage(error)));
  if (!path.ok) return path;
  const key = `${path.data}\0${plugin.hash}`;
  const known = imported.get(key);
  if (known !== undefined) return known;
  const loading = importUi(plugin, path.data).catch((error: unknown) => fail(errorMessage(error)));
  imported.set(key, loading);
  return loading;
}

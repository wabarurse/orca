import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import { errorMessage, fail, loadConfig, ok, paths, type Result } from "../../config";
import { writeAtomic } from "../../core/conversations";
import type { RegistryPlugin } from "../../core/host/plugin";
import { approvalOf, pluginHash } from "../../core/plugins/loader";
import type { BoxComponent, InlineComponent, TabComponent } from "./api";
import { watchUiFolder } from "./faults";
import { registerUiModules } from "./modules";

export type Loaded = { boxes: Map<string, BoxComponent<unknown>>; tabs: Map<string, TabComponent>; inline: Map<string, InlineComponent> };
export const nothingLoaded = (): Loaded => ({ boxes: new Map(), tabs: new Map(), inline: new Map() });

const isFunction = (value: unknown): boolean => typeof value === "function";
const Boxes = z.record(z.string(), z.custom<BoxComponent<unknown>>(isFunction)).default({});
const Tabs = z.record(z.string(), z.custom<TabComponent>(isFunction)).default({});
const Inline = z.record(z.string(), z.custom<InlineComponent>(isFunction)).default({});
const UiModule = z.object({ components: z.object({ boxes: Boxes, tabs: Tabs, inline: Inline }) });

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

async function bundled(plugin: RegistryPlugin, path: string): Promise<Result<string>> {
  const out = join(paths.runtime, "ui", `${plugin.name}-${plugin.hash}.js`);
  if (await Bun.file(out).exists()) return ok(out);
  const built = await Bun.build({ entrypoints: [path], target: "bun", format: "esm", external: ["orca/*", "orca2/*"], sourcemap: "inline" });
  const [first] = built.outputs;
  if (!built.success || first === undefined) return fail(`${plugin.manifest.ui ?? "ui"} does not build: ${built.logs.map(log => log.message).join("; ")}`);
  const text = await first.text();
  if (await pluginHash(plugin.dir) !== plugin.hash) return fail(`${plugin.name} changed while its ui was built; run orca plugin update ${plugin.name}, then orca reload`);
  await mkdir(dirname(out), { recursive: true });
  await writeAtomic(out, text);
  return ok(out);
}

async function importUi(plugin: RegistryPlugin, path: string): Promise<Result<Loaded>> {
  registerUiModules();
  const file = await bundled(plugin, path);
  if (!file.ok) return file;
  watchUiFolder(plugin.name, await realpath(plugin.dir), file.data);
  let module: unknown;
  try { module = await import(file.data); }
  catch (error) { return fail(`${plugin.manifest.ui ?? "ui"} does not load: ${errorMessage(error)}`); }
  const parsed = UiModule.safeParse(module);
  if (!parsed.success) return fail(`${plugin.manifest.ui ?? "ui"} must export components: { boxes: { <event>: props => renderable }, tabs: { <tab>: props => view }, inline: { <scheme>: props => { spans, onClick, onHover } } }`);
  return ok({
    boxes: new Map(Object.entries(parsed.data.components.boxes)),
    tabs: new Map(Object.entries(parsed.data.components.tabs)),
    inline: new Map(Object.entries(parsed.data.components.inline)),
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

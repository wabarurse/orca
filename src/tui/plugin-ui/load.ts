import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, utimes } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { BUILD_ID, errorMessage, fail, loadConfig, ok, paths, type Result } from "../../config";
import { writeAtomic } from "../../core/conversations";
import type { RegistryPlugin } from "../../core/host/plugin";
import { approvalOf, pluginHash, pluginSnapshot, type PluginSnapshot } from "../../core/plugins/loader";
import type { BoxComponent, TabComponent } from "./api";
import { watchUiFolder } from "./faults";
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

export const UI_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const uiFolder = (): string => join(paths.runtime, "ui");
const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const buildKey = (): string => sha256(BUILD_ID).slice(0, 12);
const uiName = (plugin: RegistryPlugin): string => plugin.manifest.ui ?? "ui";

async function verified(out: string): Promise<boolean> {
  const [bytes, stored] = await Promise.all([readFile(out).catch(() => null), readFile(`${out}.sha256`, "utf8").catch(() => null)]);
  if (bytes === null || stored === null || sha256(new Uint8Array(bytes)) !== stored.trim()) return false;
  const now = new Date();
  await Promise.all([utimes(out, now, now), utimes(`${out}.sha256`, now, now)]).catch(() => undefined);
  return true;
}

async function sweep(keep: string): Promise<void> {
  const folder = uiFolder(), now = Date.now();
  for (const name of await readdir(folder).catch((): string[] => [])) {
    const path = join(folder, name);
    if (path === keep || path === `${keep}.sha256`) continue;
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > UI_KEEP_MS) await rm(path, { force: true, recursive: true }).catch(() => undefined);
  }
}

const outsideFolder = (snapshot: PluginSnapshot, inputs: string[]): string[] => inputs.map(input => resolve(process.cwd(), input)).filter(input => !snapshot.files.has(input));

async function build(plugin: RegistryPlugin, path: string): Promise<Result<string>> {
  const snapshot = await pluginSnapshot(await realpath(plugin.dir));
  if (snapshot.hash !== plugin.hash) return fail(`${plugin.name} changed since the plugin host loaded it; run orca plugin update ${plugin.name}, then orca reload`);
  const built = await Bun.build({ entrypoints: [path], files: Object.fromEntries(snapshot.files), target: "bun", format: "esm", external: ["orca/*", "orca2/*"], sourcemap: "inline", metafile: true, throw: false });
  const [first] = built.outputs;
  if (!built.success || first === undefined) return fail(`${uiName(plugin)} does not build: ${built.logs.map(log => log.message).join("; ")}`);
  const outside = outsideFolder(snapshot, Object.keys(built.metafile?.inputs ?? {}));
  if (outside.length > 0) return fail(`${uiName(plugin)} imports ${outside.slice(0, 3).join(", ")} from outside its plugin folder; a ui may import only orca/*, node: modules and files of its own folder (no node_modules)`);
  return ok(await first.text());
}

export async function bundleUi(plugin: RegistryPlugin, path: string): Promise<Result<string>> {
  const out = join(uiFolder(), `${plugin.name}-${plugin.hash}-${buildKey()}.js`);
  if (await verified(out)) return ok(out);
  const text = await build(plugin, path);
  if (!text.ok) return text;
  await mkdir(dirname(out), { recursive: true });
  await writeAtomic(out, text.data);
  await writeAtomic(`${out}.sha256`, sha256(text.data));
  await sweep(out);
  return ok(out);
}

async function importUi(plugin: RegistryPlugin, path: string): Promise<Result<Loaded>> {
  registerUiModules();
  const file = await bundleUi(plugin, path);
  if (!file.ok) return file;
  watchUiFolder(plugin.name, await realpath(plugin.dir), await realpath(file.data));
  let module: unknown;
  try { module = await import(file.data); }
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

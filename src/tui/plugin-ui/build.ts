import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fail, ok, type Result } from "../../config";
import { pluginSnapshot, type PluginSnapshot } from "../../core/plugins/loader";

const outsideFolder = (snapshot: PluginSnapshot, inputs: string[]): string[] => inputs.map(input => resolve(process.cwd(), input)).filter(input => !snapshot.files.has(input));

export type UiSource = { name: string; dir: string; ui: string; hash: string | null };

export async function buildUi(source: UiSource, entry: string): Promise<Result<string>> {
  const snapshot = await pluginSnapshot(await realpath(source.dir));
  if (source.hash !== null && snapshot.hash !== source.hash) return fail(`${source.name} changed since the plugin host loaded it; run orca plugin update ${source.name}, then orca reload`);
  const built = await Bun.build({ entrypoints: [entry], files: Object.fromEntries(snapshot.files), target: "bun", format: "esm", external: ["orca/*", "orca2/*"], sourcemap: "inline", metafile: true, throw: false });
  const [first] = built.outputs;
  if (!built.success || first === undefined) return fail(`${source.ui} does not build: ${built.logs.map(log => log.message).join("; ")}`);
  const outside = outsideFolder(snapshot, Object.keys(built.metafile?.inputs ?? {}));
  if (outside.length > 0) return fail(`${source.ui} imports ${outside.slice(0, 3).join(", ")}, which the plugin hash leaves out; a ui may import only orca/*, node: modules and files of its own folder (no node_modules or dotfiles)`);
  return ok(await first.text());
}

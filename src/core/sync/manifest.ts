import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { editStamp, laterStamp } from "./items";
import { keepsWhenMissing, syncsKey, type LocalItem } from "./local";
import { readParsed, syncDir, writeJson } from "./transport";

export const Known = z.object({ hash: z.string(), stamp: z.string(), deleted: z.boolean() });
export type Known = z.infer<typeof Known>;
const ManifestFile = z.object({ cursor: z.number(), items: z.record(z.string(), Known), pending: z.record(z.string(), Known).default({}), syncedAt: z.number(), checkedAt: z.number() });
export type Manifest = z.infer<typeof ManifestFile>;

export const manifestFile = (scope: string): string => join(syncDir(), `${scope}.json`);
export const EMPTY: Manifest = { cursor: 0, items: {}, pending: {}, syncedAt: 0, checkedAt: 0 };

export type Loaded = { manifest: Manifest; fresh: boolean; corrupt: boolean };

export async function loadManifest(scope: string): Promise<Loaded> {
  const manifest = await readParsed(manifestFile(scope), ManifestFile);
  if (manifest !== null) return { manifest, fresh: false, corrupt: false };
  const exists = await Bun.file(manifestFile(scope)).exists();
  if (exists) await rename(manifestFile(scope), `${manifestFile(scope)}.corrupt-${Date.now()}`).catch(() => undefined);
  return { manifest: EMPTY, fresh: true, corrupt: exists };
}

export const readManifest = async (scope: string): Promise<Manifest> => (await loadManifest(scope)).manifest;
export const saveManifest = (scope: string, manifest: Manifest): Promise<void> => writeJson(manifestFile(scope), manifest);
export const removeManifest = (scope: string): Promise<void> => rm(manifestFile(scope), { force: true });

function stampChanged(manifest: Manifest, pending: Record<string, Known>, local: readonly LocalItem[], device: string, now: number): void {
  for (const item of local) {
    const known = manifest.items[item.key], queued = pending[item.key];
    if (known !== undefined && !known.deleted && known.hash === item.hash) { delete pending[item.key]; continue; }
    if (queued !== undefined && !queued.deleted && queued.hash === item.hash) continue;
    const edited = Math.min(item.editedMs ?? now, now);
    pending[item.key] = { hash: item.hash, deleted: false, stamp: editStamp(edited, device, laterStamp(known?.stamp ?? null, queued?.stamp ?? null)) };
  }
}

function stampGone(manifest: Manifest, pending: Record<string, Known>, present: ReadonlySet<string>, scope: string, device: string, now: number): void {
  for (const [key, known] of Object.entries(manifest.items)) {
    if (known.deleted || present.has(key) || keepsWhenMissing(key) || !syncsKey(scope, key)) continue;
    const queued = pending[key];
    if (queued !== undefined && queued.deleted) continue;
    pending[key] = { hash: "", deleted: true, stamp: editStamp(now, device, laterStamp(known.stamp, queued?.stamp ?? null)) };
  }
  for (const key of Object.keys(pending)) {
    const known = manifest.items[key];
    if (pending[key]?.deleted === true && !present.has(key) && (known === undefined || known.deleted)) delete pending[key];
    else if (pending[key]?.deleted === false && !present.has(key)) delete pending[key];
  }
}

export function stampPending(manifest: Manifest, scope: string, local: readonly LocalItem[], device: string, now: number): Manifest {
  const items = local.filter(item => syncsKey(scope, item.key)), pending: Record<string, Known> = {};
  for (const [key, entry] of Object.entries(manifest.pending)) if (syncsKey(scope, key)) pending[key] = entry;
  stampChanged(manifest, pending, items, device, now);
  stampGone(manifest, pending, new Set(items.map(item => item.key)), scope, device, now);
  const known = Object.fromEntries(Object.entries(manifest.items).filter(([key]) => syncsKey(scope, key)));
  return { ...manifest, items: known, pending };
}

import { createHash, createHmac } from "node:crypto";
import { z } from "zod";

export const SCOPE = /^(?:bubble-[a-f0-9]{8}|user)$/;
export const USER_SCOPE = "user";
export const DEVICE = /^d-[a-f0-9]{8}$/;
export const DEVICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PLUGIN = /^[a-z][a-z0-9-]{0,39}$/;
export const PLUGIN_HASH = /^[a-f0-9]{16}$/;
export const STAMP = /^\d{13}:\d{6}:d-[a-f0-9]{8}$/;
export const SKEW_MS = 5 * 60_000;
export const TOMBSTONE_DAYS = 30;
export const BATCH_BYTES = 8 * 1024 * 1024;
export const MAX_CHANGES = 1000;
export const ITEM_MAX_BYTES = 9 * 1024 * 1024;
export const REQUEST_MAX_BYTES = BATCH_BYTES + ITEM_MAX_BYTES + 1024 * 1024;
export const MAX_BUNDLE_FILES = 20_000;
export const BUNDLE_LIST_MAX_BYTES = 8 * 1024 * 1024;

export const Item = z.object({
  key: z.string().min(1).max(300),
  stamp: z.string().regex(STAMP),
  deleted: z.boolean(),
  hash: z.string().max(64),
  body: z.string().nullable(),
});
export type Item = z.infer<typeof Item>;

export const BubbleRow = z.object({ id: z.string().regex(SCOPE), name: z.string(), rev: z.number(), deleted: z.boolean(), stamp: z.string().regex(STAMP).nullable().optional() });
export type BubbleRow = z.infer<typeof BubbleRow>;
export const BUBBLE_DELETED = "bubble:deleted";
export const SyncRequest = z.object({ cursor: z.number().int().min(0), changes: z.array(Item).max(MAX_CHANGES), restores: z.string().regex(STAMP).nullable().default(null) });
export type SyncRequest = z.infer<typeof SyncRequest>;
export const SyncResponse = z.object({ rev: z.number(), changes: z.array(Item), accepted: z.array(z.string()), rejected: z.array(z.string()), more: z.boolean(), full: z.boolean() });
export type SyncResponse = z.infer<typeof SyncResponse>;
export const PluginRow = z.object({ name: z.string().regex(PLUGIN), hash: z.string().regex(PLUGIN_HASH), stamp: z.string().regex(STAMP), size: z.number(), from: z.string() });
export type PluginRow = z.infer<typeof PluginRow>;
export const BLOB = /^[a-f0-9]{64}$/;
export const BUNDLE_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[^/\0][^\0]{0,1023}$/;
export const BundleFile = z.object({ path: z.string().regex(BUNDLE_PATH), sha256: z.string().regex(BLOB), size: z.number().int().min(0), mode: z.number().int().min(0).max(0o777) });
export type BundleFile = z.infer<typeof BundleFile>;
export const PutPlugin = z.object({ stamp: z.string().regex(STAMP), revives: z.string().regex(STAMP).nullable().default(null), files: z.array(BundleFile).min(1).max(MAX_BUNDLE_FILES) });
export const PutPluginReply = z.object({ result: z.enum(["stored", "older", "missing"]), missing: z.array(z.string().regex(BLOB)) });
export const PluginDeletion = z.object({ name: z.string().regex(PLUGIN), hash: z.string().regex(PLUGIN_HASH), stamp: z.string().regex(STAMP), from: z.string() });
export type PluginDeletion = z.infer<typeof PluginDeletion>;
export const DeletePlugin = z.object({ stamp: z.string().regex(STAMP) });
export const DeletePluginReply = z.object({ result: z.enum(["deleted", "older"]) });
export const PluginFiles = z.object({ files: z.array(BundleFile).max(MAX_BUNDLE_FILES) });
export const Register = z.object({ name: z.string().regex(DEVICE_NAME) });
export const Registered = z.object({ device: z.string().regex(DEVICE), name: z.string(), token: z.string() });
export const NONCE = /^[a-f0-9]{64}$/;
export const ProofRequest = z.object({ device: z.string().regex(DEVICE), nonce: z.string().regex(NONCE) });
export const Proof = z.object({ proof: z.string().regex(/^[a-f0-9]{64}$/) });
export const tokenProof = (tokenSha256: string, nonce: string): string => createHmac("sha256", tokenSha256).update(nonce).digest("hex");
export const tokenSha256 = (token: string): string => createHash("sha256").update(token).digest("hex");
export const Me = z.object({ device: z.string().regex(DEVICE), name: z.string() });

export function deviceName(host: string): string {
  const name = (host.split(".")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 32).replace(/-+$/, "");
  return DEVICE_NAME.test(name) ? name : "device";
}

export const hashText = (text: string | null): string => text === null ? "" : createHash("sha256").update(text).digest("hex").slice(0, 32);

export type Clock = { ms: number; counter: number };

export function tick(clock: Clock, device: string, now: number): { clock: Clock; stamp: string } {
  const next: Clock = now > clock.ms ? { ms: now, counter: 0 } : { ms: clock.ms, counter: clock.counter + 1 };
  return { clock: next, stamp: `${String(next.ms).padStart(13, "0")}:${String(next.counter).padStart(6, "0")}:${device}` };
}

export function observe(clock: Clock, seen: string): Clock {
  const [ms, counter] = seen.split(":").map(Number);
  if (ms === undefined || counter === undefined || !Number.isFinite(ms) || !Number.isFinite(counter)) return clock;
  if (ms > clock.ms || (ms === clock.ms && counter > clock.counter)) return { ms, counter };
  return clock;
}

export const stampMs = (value: string): number => Number(value.split(":")[0]);

export const wins = (incoming: { stamp: string }, stored: { stamp: string } | null): boolean => stored === null || incoming.stamp > stored.stamp;

export function bundleHash(files: readonly BundleFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) hash.update(`${file.path}\0${file.sha256}\0${(file.mode & 0o111) !== 0 ? "x" : "-"}\n`);
  return hash.digest("hex").slice(0, 16);
}

export function editStamp(ms: number, device: string, after: string | null): string {
  const fresh = `${String(Math.max(0, Math.floor(ms))).padStart(13, "0")}:000000:${device}`;
  if (after === null || fresh > after) return fresh;
  const [seenMs, seenCounter] = after.split(":").map(Number);
  return `${String(seenMs ?? 0).padStart(13, "0")}:${String((seenCounter ?? 0) + 1).padStart(6, "0")}:${device}`;
}

export const laterStamp = (a: string | null, b: string | null): string | null => a === null ? b : b === null ? a : a > b ? a : b;

const hasGitPart = (path: string): boolean => path.split("/").some(part => part.toLowerCase() === ".git" || part === "");

export function bundleProblem(files: readonly BundleFile[], maxBytes: number): string | null {
  if (files.length > MAX_BUNDLE_FILES) return `more than ${MAX_BUNDLE_FILES} files`;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > maxBytes) return `${total} bytes is over the limit of ${maxBytes}`;
  const names = new Set<string>(), folders = new Set<string>();
  for (const file of files) {
    if (hasGitPart(file.path)) return `${file.path}: a .git path component is not allowed`;
    const lower = file.path.toLowerCase();
    if (names.has(lower)) return `${file.path}: listed twice`;
    names.add(lower);
    const parts = lower.split("/");
    for (let n = 1; n < parts.length; n++) folders.add(parts.slice(0, n).join("/"));
  }
  const clash = [...names].find(name => folders.has(name));
  return clash === undefined ? null : `${clash} is both a file and a folder`;
}

export const MISC_ID = "bubble-00000000";
export const MISC_NAME = "misc";
export const SERVER_DEVICE = "d-00000000";
export const memoryEntryKey = (e: { text: string; at: string; author: string; sources: readonly string[] }): string => hashText(JSON.stringify([e.text, e.at, e.author, e.sources])).slice(0, 16);

export const App = z.object({ id: z.string(), name: z.string(), created: z.string(), lastUsed: z.string().nullable() });
export type App = z.infer<typeof App>;
export const AddedApp = z.object({ id: z.string(), name: z.string(), secret: z.string(), url: z.string().nullable() });
export type AddedApp = z.infer<typeof AddedApp>;
export type PageMeta = { title: string; summary: string; author: string; createdAt: string };
export const pageItemHash = (id: string, contentHash: string, meta: PageMeta): string =>
  hashText(JSON.stringify({ id, content: contentHash, title: meta.title, summary: meta.summary, author: meta.author, createdAt: meta.createdAt }));

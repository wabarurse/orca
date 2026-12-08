import { createHash } from "node:crypto";
import { z } from "zod";

export const SCOPE = /^(?:bubble-[a-f0-9]{8}|user)$/;
export const USER_SCOPE = "user";
export const DEVICE = /^d-[a-f0-9]{8}$/;
export const PLUGIN = /^[a-z][a-z0-9-]{0,39}$/;
export const PLUGIN_HASH = /^[a-f0-9]{16}$/;
export const STAMP = /^\d{13}:\d{6}:d-[a-f0-9]{8}$/;
export const SKEW_MS = 5 * 60_000;
export const TOMBSTONE_DAYS = 30;
export const BATCH_BYTES = 8 * 1024 * 1024;

export const Item = z.object({
  key: z.string().min(1).max(300),
  stamp: z.string().regex(STAMP),
  deleted: z.boolean(),
  hash: z.string().max(64),
  body: z.string().nullable(),
});
export type Item = z.infer<typeof Item>;

export const BubbleRow = z.object({ id: z.string().regex(SCOPE), name: z.string(), rev: z.number(), deleted: z.boolean() });
export type BubbleRow = z.infer<typeof BubbleRow>;
export const SyncRequest = z.object({ cursor: z.number().int().min(0), changes: z.array(Item) });
export type SyncRequest = z.infer<typeof SyncRequest>;
export const SyncResponse = z.object({ rev: z.number(), changes: z.array(Item), rejected: z.array(z.string()), more: z.boolean(), full: z.boolean() });
export type SyncResponse = z.infer<typeof SyncResponse>;
export const PluginRow = z.object({ name: z.string().regex(PLUGIN), hash: z.string().regex(PLUGIN_HASH), stamp: z.string().regex(STAMP), deleted: z.boolean() });
export type PluginRow = z.infer<typeof PluginRow>;
export const Paired = z.object({ device: z.string().regex(DEVICE), name: z.string(), token: z.string() });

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

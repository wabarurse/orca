import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { writeAtomic } from "../conversations";
import { withStorageLock } from "../lock";
import { observe, tick, type Clock } from "./items";

export type Problem = { kind: "unreachable" | "gone" | "server" | "setup"; message: string };
export const Settings = z.object({ server: z.string(), device: z.string(), name: z.string(), token: z.string(), off: z.array(z.string()), pluginsOff: z.array(z.string()) });
export type Settings = z.infer<typeof Settings>;
const ClockFile = z.object({ ms: z.number(), counter: z.number() });

export const settingsFile = (): string => join(paths.root, "sync.json");
export const syncDir = (): string => join(paths.root, "sync");
export const syncLock = (scope: string): string => join(paths.runtime, "sync-locks", scope);

export async function readParsed<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
  const text = await Bun.file(file).text().catch(() => null);
  if (text === null) return null;
  const raw = parseJson(text);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? parsed.data : null;
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeAtomic(file, JSON.stringify(value));
}

export const readSettings = (): Promise<Settings | null> => readParsed(settingsFile(), Settings);
export async function saveSettings(settings: Settings): Promise<void> {
  await writeJson(settingsFile(), settings);
  await chmod(settingsFile(), 0o600);
}

export async function stamps(device: string, count: number, seen: readonly string[]): Promise<string[]> {
  return withStorageLock(syncLock("clock"), async () => {
    let clock: Clock = await readParsed(join(syncDir(), "clock.json"), ClockFile) ?? { ms: 0, counter: 0 };
    for (const s of seen) clock = observe(clock, s);
    const out: string[] = [];
    for (let n = 0; n < count; n++) { const next = tick(clock, device, Date.now()); clock = next.clock; out.push(next.stamp); }
    await writeJson(join(syncDir(), "clock.json"), clock);
    return out;
  });
}

export async function request(settings: Settings | null, server: string, method: string, path: string, body: string | Blob | null, timeoutMs: number, json: boolean): Promise<Result<Response, Problem>> {
  const headers: Record<string, string> = settings === null ? {} : { authorization: `Bearer ${settings.token}` };
  if (json) headers["content-type"] = "application/json";
  let res: Response;
  try { res = await fetch(`${server.replace(/\/$/, "")}${path}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { return fail({ kind: "unreachable", message: errorMessage(error) }); }
  if (res.status === 410) return fail({ kind: "gone", message: `${path} was deleted on the server` });
  if (!res.ok) return fail({ kind: "server", message: `${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}` });
  return ok(res);
}

export async function call<T>(settings: Settings | null, server: string, method: string, path: string, body: unknown, schema: z.ZodType<T>, timeoutMs: number): Promise<Result<T, Problem>> {
  const res = await request(settings, server, method, path, body === null ? null : JSON.stringify(body), timeoutMs, body !== null);
  if (!res.ok) return res;
  const raw = parseJson(await res.data.text());
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? ok(parsed.data) : fail({ kind: "server", message: `${path}: unexpected reply` });
}

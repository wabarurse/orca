import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { writeAtomic } from "../conversations";
import { withStorageLock } from "../lock";
import { REQUEST_MAX_BYTES, observe, tick, type Clock } from "./items";

export type Problem = { kind: "unreachable" | "gone" | "no route" | "server" | "setup"; message: string };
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
  const file = settingsFile(), temp = `${file}.${crypto.randomUUID()}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(settings), { mode: 0o600 });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
export function serverProblem(server: string): string | null {
  if (!URL.canParse(server)) return `${server} is not a URL`;
  const url = new URL(server);
  if (url.username !== "" || url.password !== "") return "put no credentials in the server URL";
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.test(url.hostname))) return null;
  return `${url.protocol}//${url.host} would send the device token unencrypted; use an https:// address (plain http is only for localhost)`;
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

export type Watch = { signal: AbortSignal; poke: () => void; stop: () => void };

export const formatDuration = (ms: number): string => ms < 10_000 ? `${Number((ms / 1000).toFixed(1))}s` : ms < 120_000 ? `${Math.round(ms / 1000)}s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`;

export function stallWatch(ms: number): Watch {
  const controller = new AbortController(), fire = (): void => { controller.abort(new Error(`stalled: no data for ${formatDuration(ms)}`)); };
  let timer = setTimeout(fire, ms);
  return { signal: controller.signal, poke: () => { clearTimeout(timer); timer = setTimeout(fire, ms); }, stop: () => { clearTimeout(timer); } };
}

export const failureText = (error: unknown, timeoutMs: number): string =>
  error instanceof Error && error.name === "TimeoutError" ? `timed out after ${formatDuration(timeoutMs)}` : errorMessage(error);

export type Body = string | Blob | ReadableStream<Uint8Array> | null;

export async function request(settings: Settings | null, server: string, method: string, path: string, body: Body, timeoutMs: number, json: boolean, watch: Watch | null): Promise<Result<Response, Problem>> {
  const unsafe = serverProblem(server);
  if (unsafe !== null) return fail({ kind: "setup", message: unsafe });
  const headers: Record<string, string> = settings === null ? {} : { authorization: `Bearer ${settings.token}` };
  if (json) headers["content-type"] = "application/json";
  const signal = watch === null ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([AbortSignal.timeout(timeoutMs), watch.signal]);
  let res: Response;
  try { res = await fetch(`${server.replace(/\/$/, "")}${path}`, { method, headers, body, signal }); }
  catch (error) { return fail({ kind: "unreachable", message: failureText(error, timeoutMs) }); }
  if (res.status === 410) return fail({ kind: "gone", message: `${path} was deleted on the server` });
  if (!res.ok) return refusal(res, `${method} ${path}`);
  return ok(res);
}

const NoRoute = z.object({ error: z.literal("no such route") });

async function refusal(res: Response, what: string): Promise<Result<Response, Problem>> {
  const text = await res.text().catch(() => ""), raw = parseJson(text);
  const noRoute = res.status === 404 && raw.ok && NoRoute.safeParse(raw.data).success;
  return fail({ kind: noRoute ? "no route" : "server", message: `${what}: ${res.status} ${text.slice(0, 300)}` });
}

export async function call<T>(settings: Settings | null, server: string, method: string, path: string, body: unknown, schema: z.ZodType<T>, timeoutMs: number): Promise<Result<T, Problem>> {
  const res = await request(settings, server, method, path, body === null ? null : JSON.stringify(body), timeoutMs, body !== null, null);
  if (!res.ok) return res;
  let text: string | null;
  try { text = await readCapped(res.data, REQUEST_MAX_BYTES); }
  catch (error) { return fail({ kind: "unreachable", message: `reading the reply to ${method} ${path}: ${failureText(error, timeoutMs)}` }); }
  if (text === null) return fail({ kind: "server", message: `${path}: the reply is larger than ${REQUEST_MAX_BYTES} bytes` });
  const raw = parseJson(text);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? ok(parsed.data) : fail({ kind: "server", message: `${path}: unexpected reply` });
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  if (res.body === null) return "";
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const read = await reader.read();
    if (read.done) return text + decoder.decode();
    const chunk: unknown = read.value;
    if (!(chunk instanceof Uint8Array)) return null;
    size += chunk.byteLength;
    if (size > max) { await reader.cancel(); return null; }
    text += decoder.decode(chunk, { stream: true });
  }
}

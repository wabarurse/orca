import { fail, ok, type Result } from "../src/config/result";

export type Limiter = { allow: (key: string, now?: number) => boolean };

export function limiter(max: number, windowMs: number): Limiter {
  const hits = new Map<string, number[]>();
  return {
    allow(key, now = Date.now()) {
      const recent = (hits.get(key) ?? []).filter(at => now - at < windowMs);
      if (recent.length >= max) { hits.set(key, recent); return false; }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > 10_000) for (const [name, times] of hits) if (times.every(at => now - at >= windowMs)) hits.delete(name);
      return true;
    },
  };
}

export type Refused = { status: number; error: string };

export async function readBounded(req: Request, max: number): Promise<Result<string, Refused>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) { await req.body?.cancel(); return fail({ status: 413, error: `the body may be at most ${max} bytes` }); }
  if (req.body === null) return ok("");
  const reader = req.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const read = await reader.read();
    if (read.done) return ok(text + decoder.decode());
    const chunk: unknown = read.value;
    if (!(chunk instanceof Uint8Array)) return fail({ status: 400, error: "unreadable body" });
    size += chunk.byteLength;
    if (size > max) { await reader.cancel(); return fail({ status: 413, error: `the body may be at most ${max} bytes` }); }
    text += decoder.decode(chunk, { stream: true });
  }
}

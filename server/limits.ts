import { fail, ok, type Result } from "../src/config/result";

export type Limiter = { allow: (key: string, now?: number) => boolean; full: (key: string, now?: number) => boolean };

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
    full(key, now = Date.now()) {
      return (hits.get(key) ?? []).filter(at => now - at < windowMs).length >= max;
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

const PROXY_PEER = /^(?:::ffff:)?(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$|^::1$/;

export const UNIX_PEER = "unix";

export function clientAddress(req: Request, peer: string): string {
  if (peer !== UNIX_PEER && !PROXY_PEER.test(peer)) return peer;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return forwarded === "" ? peer : forwarded;
}

export function publicAddress(req: Request, peer: string): string {
  const edge = req.headers.get("cf-connecting-ip")?.trim() ?? "";
  return PROXY_PEER.test(peer) && edge !== "" ? edge : clientAddress(req, peer);
}

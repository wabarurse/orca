import { z } from "zod";
import type { Db } from "./db";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})*(?::\\d{1,5})?$`);
const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

const firstValue = (value: string | null): string | null => {
  const first = value?.split(",")[0]?.trim().toLowerCase() ?? "";
  return first === "" ? null : first;
};
const nameOf = (host: string): string => host.replace(/:\d+$/, "");

export function requestHost(req: Request): string | null {
  const host = firstValue(req.headers.get("x-forwarded-host")) ?? firstValue(req.headers.get("host")) ?? new URL(req.url).host.toLowerCase();
  return HOST.test(host) ? host : null;
}

export function publicOrigin(req: Request, override: string | null): string | null {
  if (override !== null) return override;
  const host = requestHost(req);
  if (host === null) return null;
  const local = LOOPBACK.has(nameOf(host)) && firstValue(req.headers.get("x-forwarded-proto")) !== "https";
  return new URL(`${local ? "http" : "https"}://${host}`).origin;
}

export function tailnetOriginOf(req: Request): string | null {
  const host = requestHost(req);
  return host !== null && nameOf(host).endsWith(".ts.net") ? new URL(`https://${host}`).origin : null;
}

export function originOk(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin !== value) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

export type Tailnet = { known: () => Promise<string | null>; learn: (req: Request) => void };

const Row = z.object({ origin: z.string() });

export function tailnetOrigin(sql: Db, override: string | null, log: (text: string) => void = () => undefined): Tailnet {
  if (override !== null) return { known: async () => override, learn: () => undefined };
  const state: { loaded: boolean; origin: string | null; learned: number } = { loaded: false, origin: null, learned: 0 };
  return {
    known: async () => {
      if (state.loaded) return state.origin;
      const learned = state.learned;
      const [row] = z.array(Row).parse(await sql`select origin from server_origins where kind = 'tailnet'`);
      if (state.learned === learned) state.origin = row?.origin ?? null;
      state.loaded = true;
      return state.origin;
    },
    learn: req => {
      const origin = tailnetOriginOf(req);
      if (origin === null || (state.loaded && origin === state.origin)) return;
      state.loaded = true;
      state.origin = origin;
      state.learned++;
      sql`insert into server_origins (kind, origin) values ('tailnet', ${origin}) on conflict (kind) do update set origin = excluded.origin, seen_at = now()`
        .then(() => { log(`tailnet address learned: ${origin}\n`); }, (error: unknown) => { state.loaded = false; log(`saving the tailnet address failed: ${String(error)}\n`); });
    },
  };
}

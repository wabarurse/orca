import { SQL } from "bun";
import { z } from "zod";
import { PLUGIN, PLUGIN_HASH, SCOPE, STAMP, SyncRequest } from "../src/core/sync/items";
import {
  addPairing, authenticate, cleanup, deleteBubble, listBubbles, listDevices, listPlugins, migrate, pair, pluginTarball, putPlugin, revokeDevice, syncBubble, type Db,
} from "./db";

const Env = z.object({
  DATABASE_URL: z.string().min(1, "set DATABASE_URL, e.g. postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable"),
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default("0.0.0.0"),
  CLEANUP_HOUR: z.coerce.number().int().min(0).max(23).default(4),
});
const DAY_MS = 86_400_000, TARBALL_MAX = 50 * 1024 * 1024;
const Pair = z.object({ code: z.string().min(1).max(64), name: z.string().max(60) });

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const problem = (status: number, message: string): Response => json({ error: message }, status);

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T | null> {
  const text = await req.text();
  try { const raw: unknown = JSON.parse(text); const parsed = schema.safeParse(raw); return parsed.success ? parsed.data : null; }
  catch { return null; }
}

export function handler(sql: Db): (req: Request) => Promise<Response> {
  return async req => {
    const url = new URL(req.url), parts = url.pathname.split("/").filter(p => p !== "");
    const route = `${req.method} /${parts.map((p, n) => n >= 2 ? ":" : p).join("/")}`;
    if (route === "GET /v1/health") return json({ ok: true });
    if (route === "POST /v1/pair") {
      const input = await body(req, Pair);
      if (input === null) return problem(400, "expected {code, name}");
      const paired = await pair(sql, input.code);
      return paired === null ? problem(403, "unknown or expired pairing code") : json(paired);
    }
    const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    const device = token === null ? null : await authenticate(sql, token);
    if (device === null) return problem(401, "missing, unknown or revoked device token");
    const [, , id = "", hash = ""] = parts;
    switch (route) {
      case "GET /v1/bubbles": return json(await listBubbles(sql));
      case "POST /v1/bubbles/:/:": {
        if (!SCOPE.test(id) || parts[3] !== "sync") return problem(404, "no such route");
        const input = await body(req, SyncRequest);
        if (input === null) return problem(400, "expected {cursor, changes}");
        const done = await syncBubble(sql, id, device, input.cursor, input.changes);
        return done === "gone" ? problem(410, `${id} was deleted`) : json(done);
      }
      case "DELETE /v1/bubbles/:": {
        if (!SCOPE.test(id)) return problem(400, "invalid bubble id");
        await deleteBubble(sql, id);
        return json({ ok: true });
      }
      case "GET /v1/plugins": return json(await listPlugins(sql));
      case "PUT /v1/plugins/:/:": {
        const stamp = url.searchParams.get("stamp") ?? "";
        if (!PLUGIN.test(id) || !PLUGIN_HASH.test(hash) || !STAMP.test(stamp)) return problem(400, "expected /v1/plugins/<name>/<hash>?stamp=<stamp>");
        const tarball = new Uint8Array(await req.arrayBuffer());
        if (tarball.byteLength === 0 || tarball.byteLength > TARBALL_MAX) return problem(413, "plugin tarball must be 1 byte to 50 MiB");
        const stored = await putPlugin(sql, device, id, hash, stamp, tarball);
        return stored === "rejected" ? problem(400, "stamp refused (clock ahead or not this device's)") : json({ result: stored });
      }
      case "GET /v1/plugins/:/:": {
        if (!PLUGIN.test(id) || !PLUGIN_HASH.test(hash)) return problem(400, "invalid plugin name or hash");
        const tarball = await pluginTarball(sql, id, hash);
        return tarball === null ? problem(404, `no ${id}@${hash}`) : new Response(tarball, { headers: { "content-type": "application/gzip" } });
      }
      default: return problem(404, "no such route");
    }
  };
}

async function runCleanup(sql: Db, log: (text: string) => void): Promise<void> {
  try {
    const done = await cleanup(sql);
    log(`cleanup: snapshot ${done.snapshot}; purged ${done.items} tombstones, ${done.bubbles} deleted bubbles, ${done.blobs} old plugin tarballs\n`);
  } catch (error) { log(`cleanup failed: ${String(error)}\n`); }
}

const USAGE = `usage:
  bun server/main.ts                     serve (runs migrations first; nightly cleanup inside)
  bun server/main.ts device add <name>   print a one-time pairing code (10 minutes) for orca sync login
  bun server/main.ts device list
  bun server/main.ts device revoke <name>
  bun server/main.ts cleanup             snapshot, then purge tombstones and deleted bubbles older than 30 days and replaced plugin tarballs
`;

async function main(argv: string[]): Promise<number> {
  const log = (text: string): void => { process.stdout.write(text); };
  const env = Env.safeParse(process.env);
  if (!env.success) { process.stderr.write(`${env.error.issues.map(i => i.message).join("\n")}\n`); return 2; }
  const sql = new SQL(env.data.DATABASE_URL);
  const migrated = await migrate(sql);
  if (migrated.length > 0) log(`migrations applied: ${migrated.join(", ")}\n`);
  const [command, action, name] = argv;
  if (command === "device" && action === "add" && name !== undefined) { log(`pairing code for ${name} (valid 10 minutes): ${await addPairing(sql, name)}\n`); return 0; }
  if (command === "device" && action === "list") { for (const d of await listDevices(sql)) log(`${d.id}  ${d.name.padEnd(20)} ${d.revoked ? "revoked" : `last seen ${d.last_seen ?? "never"}`}\n`); return 0; }
  if (command === "device" && action === "revoke" && name !== undefined) { log(await revokeDevice(sql, name) ? `revoked ${name}\n` : `no active device ${name}\n`); return 0; }
  if (command === "cleanup") { await runCleanup(sql, log); return 0; }
  if (command !== undefined) { log(USAGE); return 2; }
  const server = Bun.serve({ hostname: env.data.HOST, port: env.data.PORT, maxRequestBodySize: 64 * 1024 * 1024, fetch: handler(sql),
    error: error => problem(500, error.message) });
  log(`orca sync server on ${server.url.toString()}\n`);
  let lastCleanup = 0;
  setInterval(() => {
    if (new Date().getHours() !== env.data.CLEANUP_HOUR || Date.now() - lastCleanup < DAY_MS / 2) return;
    lastCleanup = Date.now();
    void runCleanup(sql, log);
  }, 600_000);
  return new Promise<number>(() => undefined);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exit(code); }, (error: unknown) => {
    process.stderr.write(`orca sync server: ${String(error)}\n`);
    process.exit(1);
  });
}

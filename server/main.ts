import { SQL } from "bun";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../src/config/result";
import { BLOB, BUNDLE_LIST_MAX_BYTES, PLUGIN, PLUGIN_HASH, PutPlugin, Register, REQUEST_MAX_BYTES, SCOPE, SyncRequest } from "../src/core/sync/items";
import { s3Blobs, type BlobStore } from "./blobs";
import {
  addBlob, authenticate, cleanup, deleteBubble, findBlob, listBubbles, listDevices, listPlugins, migrate, pluginFiles, putPlugin, register, revokeDevice, syncBubble, type Db, type Device,
} from "./db";
import { limiter, readBounded, type Limiter } from "./limits";

const Env = z.object({
  DATABASE_URL: z.string().min(1, "set DATABASE_URL, e.g. postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable"),
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default("0.0.0.0"),
  CLEANUP_HOUR: z.coerce.number().int().min(0).max(23).default(4),
  S3_ENDPOINT: z.string().min(1, "set S3_ENDPOINT, e.g. http://infra-minio:9000"),
  S3_BUCKET: z.string().min(1, "set S3_BUCKET, e.g. orca"),
  S3_ACCESS_KEY: z.string().min(1, "set S3_ACCESS_KEY"),
  S3_SECRET_KEY: z.string().min(1, "set S3_SECRET_KEY"),
  PLUGIN_MAX_BYTES: z.coerce.number().int().positive().default(2 * 1024 ** 3),
});
const DAY_MS = 86_400_000;
const REGISTER_BODY_MAX = 4096, REGISTER_WINDOW_MS = 10 * 60_000;
const PROXY_PEER = /^(?:::ffff:)?(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$|^::1$/;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const problem = (status: number, message: string): Response => json({ error: message }, status);

type Ctx = { sql: Db; blobs: BlobStore; max: number; registerIp: Limiter; registerAll: Limiter };
type Request3 = { req: Request; device: Device; id: string; hash: string; parts: string[] };
type Route = (ctx: Ctx, call: Request3) => Promise<Response>;

async function body<T>(req: Request, schema: z.ZodType<T>, max: number): Promise<Result<T, Response>> {
  const text = await readBounded(req, max);
  if (!text.ok) return fail(problem(text.error.status, text.error.error));
  const raw = parseJson(text.data);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? ok(parsed.data) : fail(problem(400, "unexpected body"));
}

export function clientAddress(req: Request, peer: string): string {
  if (!PROXY_PEER.test(peer)) return peer;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return forwarded === "" ? peer : forwarded;
}

async function registerRoute(ctx: Ctx, req: Request, peer: string): Promise<Response> {
  if (!ctx.registerIp.allow(clientAddress(req, peer)) || !ctx.registerAll.allow("all")) return problem(429, "too many devices registered; wait a few minutes");
  const input = await body(req, Register, REGISTER_BODY_MAX);
  if (!input.ok) return input.error;
  return json(await register(ctx.sql, input.data.name));
}

const syncRoute: Route = async (ctx, { req, device, id, parts }) => {
  if (!SCOPE.test(id) || parts[3] !== "sync") return problem(404, "no such route");
  const input = await body(req, SyncRequest, REQUEST_MAX_BYTES);
  if (!input.ok) return input.error;
  const done = await syncBubble(ctx.sql, id, device, input.data.cursor, input.data.changes);
  return done.ok ? json(done.data) : problem(410, `${id} was deleted`);
};

const deleteRoute: Route = async (ctx, { id }) => {
  if (!SCOPE.test(id)) return problem(400, "invalid bubble id");
  await deleteBubble(ctx.sql, id);
  return json({ ok: true });
};

const putPluginRoute: Route = async (ctx, { req, device, id, hash }) => {
  if (!PLUGIN.test(id) || !PLUGIN_HASH.test(hash)) return problem(400, "expected /v1/plugins/<name>/<hash>");
  const input = await body(req, PutPlugin, BUNDLE_LIST_MAX_BYTES);
  if (!input.ok) return input.error;
  const stored = await putPlugin(ctx.sql, device, id, hash, input.data.stamp, input.data.files, ctx.max);
  return stored.ok ? json(stored.data) : problem(400, stored.error);
};

const getPluginRoute: Route = async (ctx, { id, hash }) => {
  if (!PLUGIN.test(id) || !PLUGIN_HASH.test(hash)) return problem(400, "invalid plugin name or hash");
  const files = await pluginFiles(ctx.sql, id, hash);
  return files === null ? problem(404, `no ${id}@${hash}`) : json({ files });
};

const putBlobRoute: Route = async (ctx, { req, id }) => {
  if (!BLOB.test(id)) return problem(400, "expected /v1/blobs/<sha256>");
  if (await findBlob(ctx.sql, id) !== null) { await req.body?.cancel(); return json({ ok: true }); }
  if (req.body === null) return problem(400, "empty body");
  const put = await ctx.blobs.put(id, req.body, ctx.max);
  if (!put.ok) return problem(put.error.status, put.error.error);
  if (!await addBlob(ctx.sql, id, put.data.object, put.data.size)) await ctx.blobs.remove(put.data.object).catch(() => undefined);
  return json({ ok: true });
};

const getBlobRoute: Route = async (ctx, { id }) => {
  if (!BLOB.test(id)) return problem(400, "expected /v1/blobs/<sha256>");
  const found = await findBlob(ctx.sql, id);
  return found === null ? problem(404, `no blob ${id}`) : new Response(ctx.blobs.stream(found.object), { headers: { "content-type": "application/octet-stream", "content-length": String(found.size) } });
};

const ROUTES = new Map<string, Route>([
  ["GET /v1/device", async (_ctx, { device }) => json({ device: device.id, name: device.name })],
  ["GET /v1/bubbles", async ctx => json(await listBubbles(ctx.sql))],
  ["POST /v1/bubbles/:/:", syncRoute], ["DELETE /v1/bubbles/:", deleteRoute],
  ["GET /v1/plugins", async ctx => json(await listPlugins(ctx.sql))],
  ["PUT /v1/plugins/:/:", putPluginRoute], ["GET /v1/plugins/:/:", getPluginRoute], ["PUT /v1/blobs/:", putBlobRoute], ["GET /v1/blobs/:", getBlobRoute],
]);

export function handler(sql: Db, blobs: BlobStore, max: number): (req: Request, peer: string) => Promise<Response> {
  const ctx: Ctx = { sql, blobs, max, registerIp: limiter(10, REGISTER_WINDOW_MS), registerAll: limiter(40, REGISTER_WINDOW_MS) };
  return async (req, peer) => {
    const url = new URL(req.url), parts = url.pathname.split("/").filter(p => p !== "");
    const route = `${req.method} /${parts.map((p, n) => n >= 2 ? ":" : p).join("/")}`;
    if (route === "GET /v1/health") return json({ ok: true });
    if (route === "POST /v1/register") return registerRoute(ctx, req, peer);
    const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    const device = token === null ? null : await authenticate(sql, token);
    if (device === null) return problem(401, "missing, unknown or revoked device token");
    const [, , id = "", hash = ""] = parts, found = ROUTES.get(route);
    return found === undefined ? problem(404, "no such route") : found(ctx, { req, device, id, hash, parts });
  };
}

async function runCleanup(sql: Db, blobs: BlobStore, log: (text: string) => void): Promise<void> {
  try {
    const done = await cleanup(sql, blobs);
    log(`cleanup: snapshot ${done.snapshot}; purged ${done.items} tombstones, ${done.bubbles} deleted bubbles, ${done.versions} replaced plugin versions, ${done.blobs} unused plugin files\n`);
  } catch (error) { log(`cleanup failed: ${String(error)}\n`); }
}

const USAGE = `usage:
  bun server/main.ts                     serve (runs migrations first; nightly cleanup inside)
  bun server/main.ts device list
  bun server/main.ts device revoke <name>
  bun server/main.ts cleanup             snapshot, then purge tombstones, deleted bubbles and replaced plugin versions older than 30 days and unused plugin files
`;

async function command(sql: Db, blobs: BlobStore, argv: string[], log: (text: string) => void): Promise<number | null> {
  const [command, action, name] = argv;
  if (command === "device" && action === "list") { for (const d of await listDevices(sql)) log(`${d.id}  ${d.name.padEnd(20)} ${d.revoked ? "revoked" : `last seen ${d.last_seen ?? "never"}`}\n`); return 0; }
  if (command === "device" && action === "revoke" && name !== undefined) { log(await revokeDevice(sql, name) ? `revoked ${name}\n` : `no active device ${name}\n`); return 0; }
  if (command === "cleanup") { await runCleanup(sql, blobs, log); return 0; }
  if (command !== undefined) { log(USAGE); return 2; }
  return null;
}

async function serve(env: z.infer<typeof Env>, sql: Db, blobs: BlobStore, log: (text: string) => void): Promise<number> {
  const handle = handler(sql, blobs, env.PLUGIN_MAX_BYTES);
  const server = Bun.serve({ hostname: env.HOST, port: env.PORT, idleTimeout: 255, maxRequestBodySize: env.PLUGIN_MAX_BYTES + 1024 * 1024,
    fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? "unknown"), error: error => problem(500, error.message) });
  log(`orca sync server on ${server.url.toString()}\n`);
  let lastCleanup = 0;
  setInterval(() => {
    if (new Date().getHours() !== env.CLEANUP_HOUR || Date.now() - lastCleanup < DAY_MS / 2) return;
    lastCleanup = Date.now();
    void runCleanup(sql, blobs, log);
  }, 600_000);
  return new Promise<number>(() => undefined);
}

async function main(argv: string[]): Promise<number> {
  const log = (text: string): void => { process.stdout.write(text); };
  const env = Env.safeParse(process.env);
  if (!env.success) { process.stderr.write(`${env.error.issues.map(i => i.message).join("\n")}\n`); return 2; }
  const sql = new SQL(env.data.DATABASE_URL);
  const blobs = s3Blobs({ endpoint: env.data.S3_ENDPOINT, bucket: env.data.S3_BUCKET, accessKeyId: env.data.S3_ACCESS_KEY, secretAccessKey: env.data.S3_SECRET_KEY });
  const migrated = await migrate(sql);
  if (migrated.length > 0) log(`migrations applied: ${migrated.join(", ")}\n`);
  return await command(sql, blobs, argv, log) ?? serve(env.data, sql, blobs, log);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exit(code); }, (error: unknown) => {
    process.stderr.write(`orca sync server: ${String(error)}\n`);
    process.exit(1);
  });
}

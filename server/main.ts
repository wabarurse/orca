import { SQL } from "bun";
import { rm } from "node:fs/promises";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../src/config/result";
import { BLOB, BUNDLE_LIST_MAX_BYTES, DeletePlugin, MISC_ID, PLUGIN, PLUGIN_HASH, ProofRequest, PutPlugin, Register, REQUEST_MAX_BYTES, SCOPE, SyncRequest } from "../src/core/sync/items";
import { s3Blobs, type BlobStore } from "./blobs";
import {
  addBlob, authenticate, cleanup, deviceProof, deleteBubbleNow, deletePlugin, findBlob, listBubbles, listDevices, listPluginDeletions, listPlugins, migrate, pluginFiles, putPlugin, register, revokeDevice, syncBubble, type Db, type Device,
} from "./db";
import { clientAddress, limiter, readBounded, UNIX_PEER, type Limiter } from "./limits";

export { clientAddress };
import { MCP_BODY_MAX } from "./mcp";
import { AddApp, addApp, allowed, approvePage, approveSubmit, cleanupOauth, listApps, oauthLimits, revokeApp, type Limits, type McpConfig } from "./oauth";
import { tailnetOrigin } from "./origins";
import { publicHandler } from "./public";

const unset = <T>(schema: z.ZodType<T>): z.ZodType<T | null> => z.preprocess(value => value === undefined || value === "" ? null : value, schema.nullable());
export const Env = z.object({
  DATABASE_URL: z.string().min(1, "set DATABASE_URL, e.g. postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable"),
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default("127.0.0.1"),
  TAILNET_SOCKET: unset(z.string()),
  MCP_PUBLIC_HOST: z.string().default("0.0.0.0"),
  CLEANUP_HOUR: z.coerce.number().int().min(0).max(23).default(4),
  S3_ENDPOINT: z.string().min(1, "set S3_ENDPOINT, e.g. http://infra-minio:9000"),
  S3_BUCKET: z.string().min(1, "set S3_BUCKET, e.g. orca"),
  S3_ACCESS_KEY: z.string().min(1, "set S3_ACCESS_KEY"),
  S3_SECRET_KEY: z.string().min(1, "set S3_SECRET_KEY"),
  PLUGIN_MAX_BYTES: z.coerce.number().int().positive().default(2 * 1024 ** 3),
  MCP_PUBLIC_PORT: z.coerce.number().int().positive().default(8788),
  MCP_PUBLIC_URL: unset(z.string()),
  MCP_TAILNET_URL: unset(z.string()),
});
type Env = z.infer<typeof Env>;
const baseUrl = (url: string): string | null => URL.canParse(url) && new URL(url).protocol === "https:" ? new URL(url).origin : null;

export function mcpOverrides(env: Pick<Env, "MCP_PUBLIC_URL" | "MCP_TAILNET_URL">): Result<{ publicUrl: string | null; tailnetUrl: string | null }, string> {
  const publicUrl = env.MCP_PUBLIC_URL === null ? null : baseUrl(env.MCP_PUBLIC_URL), tailnetUrl = env.MCP_TAILNET_URL === null ? null : baseUrl(env.MCP_TAILNET_URL);
  if (env.MCP_PUBLIC_URL !== null && publicUrl === null) return fail("MCP_PUBLIC_URL must be an https URL (or unset it: the public address comes from each request)");
  if (env.MCP_TAILNET_URL !== null && tailnetUrl === null) return fail("MCP_TAILNET_URL must be an https URL (or unset it: the server learns it from tailnet requests)");
  return ok({ publicUrl, tailnetUrl });
}
const DAY_MS = 86_400_000;
const REGISTER_BODY_MAX = 4096, REGISTER_WINDOW_MS = 10 * 60_000;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const problem = (status: number, message: string): Response => json({ error: message }, status);

type Ctx = { sql: Db; blobs: BlobStore; max: number; registerIp: Limiter; registerAll: Limiter; mcp: McpConfig; limits: Limits };
type Request3 = { req: Request; device: Device; id: string; hash: string; parts: string[] };
type Route = (ctx: Ctx, call: Request3) => Promise<Response>;

async function body<T>(req: Request, schema: z.ZodType<T>, max: number): Promise<Result<T, Response>> {
  const text = await readBounded(req, max);
  if (!text.ok) return fail(problem(text.error.status, text.error.error));
  const raw = parseJson(text.data);
  const parsed = raw.ok ? schema.safeParse(raw.data) : null;
  return parsed !== null && parsed.success ? ok(parsed.data) : fail(problem(400, "unexpected body"));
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
  const done = await syncBubble(ctx.sql, id, device, input.data.cursor, input.data.changes, input.data.restores);
  return done.ok ? json(done.data) : problem(410, `${id} was deleted`);
};

const deleteRoute: Route = async (ctx, { device, id }) => {
  if (!SCOPE.test(id)) return problem(400, "invalid bubble id");
  if (id === MISC_ID) return problem(400, "misc is shared by every device and the MCP connector and cannot be deleted");
  await deleteBubbleNow(ctx.sql, id, device);
  return json({ ok: true });
};

const putPluginRoute: Route = async (ctx, { req, device, id, hash }) => {
  if (!PLUGIN.test(id) || !PLUGIN_HASH.test(hash)) return problem(400, "expected /v1/plugins/<name>/<hash>");
  const input = await body(req, PutPlugin, BUNDLE_LIST_MAX_BYTES);
  if (!input.ok) return input.error;
  const stored = await putPlugin(ctx.sql, device, id, hash, input.data.stamp, input.data.files, ctx.max, input.data.revives);
  return stored.ok ? json(stored.data) : problem(400, stored.error);
};

const deletedPluginsRoute: Route = async (ctx, { id }) => id === "deleted" ? json(await listPluginDeletions(ctx.sql)) : problem(404, "no such route");

const deletePluginRoute: Route = async (ctx, { req, device, id }) => {
  if (!PLUGIN.test(id)) return problem(400, "expected /v1/plugins/<name>");
  const input = await body(req, DeletePlugin, REGISTER_BODY_MAX);
  if (!input.ok) return input.error;
  const done = await deletePlugin(ctx.sql, device, id, input.data.stamp);
  return done.ok ? json({ result: done.data }) : problem(400, done.error);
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

const revokeAppRoute: Route = async (ctx, { id }) => json({ revoked: await revokeApp(ctx.sql, id) });

const addAppRoute: Route = async (ctx, { req }) => {
  const input = await body(req, AddApp, REGISTER_BODY_MAX);
  if (!input.ok) return input.error;
  const made = await addApp(ctx.sql, input.data);
  return made.ok ? json({ id: made.data.id, name: made.data.name, secret: made.data.secret, url: ctx.mcp.publicUrl === null ? null : `${ctx.mcp.publicUrl}/mcp` }) : problem(400, made.error);
};

const ROUTES = new Map<string, Route>([
  ["GET /v1/apps", async ctx => json(await listApps(ctx.sql))], ["POST /v1/apps", addAppRoute], ["DELETE /v1/apps/:", revokeAppRoute],
  ["GET /v1/device", async (_ctx, { device }) => json({ device: device.id, name: device.name })],
  ["GET /v1/bubbles", async ctx => json(await listBubbles(ctx.sql))],
  ["POST /v1/bubbles/:/:", syncRoute], ["DELETE /v1/bubbles/:", deleteRoute],
  ["GET /v1/plugins", async ctx => json(await listPlugins(ctx.sql))], ["GET /v1/plugins/:", deletedPluginsRoute],
  ["DELETE /v1/plugins/:", deletePluginRoute],
  ["PUT /v1/plugins/:/:", putPluginRoute], ["GET /v1/plugins/:/:", getPluginRoute], ["PUT /v1/blobs/:", putBlobRoute], ["GET /v1/blobs/:", getBlobRoute],
]);

async function proofRoute(ctx: Ctx, req: Request, peer: string): Promise<Response> {
  if (!ctx.registerIp.allow(clientAddress(req, peer)) || !ctx.registerAll.allow("all")) return problem(429, "too many tries; wait a few minutes");
  const input = await body(req, ProofRequest, REGISTER_BODY_MAX);
  if (!input.ok) return input.error;
  const proof = await deviceProof(ctx.sql, input.data.device, input.data.nonce);
  return proof === null ? problem(404, "no active device with that id") : json({ proof });
}

async function approveRoute(ctx: Ctx, req: Request, peer: string): Promise<Response> {
  if (!allowed(ctx.limits.approve, clientAddress(req, peer))) return problem(429, "too many tries; wait a few minutes");
  return req.method === "POST" ? approveSubmit(ctx.sql, ctx.mcp.tailnet, req) : approvePage(ctx.sql, ctx.mcp.tailnet, req);
}

const OPEN_ROUTES = new Map<string, (ctx: Ctx, req: Request, peer: string) => Promise<Response>>([
  ["GET /v1/health", async () => json({ ok: true })], ["POST /v1/proof", proofRoute], ["POST /v1/register", registerRoute],
  ["GET /mcp-auth/approve", approveRoute], ["POST /mcp-auth/approve", approveRoute],
]);

export function handler(sql: Db, blobs: BlobStore, max: number, mcp: McpConfig = { publicUrl: null, tailnet: tailnetOrigin(sql, null) }, limits: Limits = oauthLimits()): (req: Request, peer: string) => Promise<Response> {
  const ctx: Ctx = { sql, blobs, max, registerIp: limiter(10, REGISTER_WINDOW_MS), registerAll: limiter(40, REGISTER_WINDOW_MS), mcp, limits };
  return async (req, peer) => {
    mcp.tailnet.learn(req);
    const url = new URL(req.url), parts = url.pathname.split("/").filter(p => p !== "");
    const route = `${req.method} /${parts.map((p, n) => n >= 2 ? ":" : p).join("/")}`;
    const open = OPEN_ROUTES.get(route);
    if (open !== undefined) return open(ctx, req, peer);
    const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    const device = token === null ? null : await authenticate(sql, token);
    if (device === null) return problem(401, "missing, unknown or revoked device token");
    const [, , id = "", hash = ""] = parts, found = ROUTES.get(route);
    return found === undefined ? problem(404, "no such route") : found(ctx, { req, device, id, hash, parts });
  };
}

async function runCleanup(sql: Db, blobs: BlobStore, log: (text: string) => void): Promise<void> {
  try {
    await cleanupOauth(sql);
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

const internalError = (log: (text: string) => void) => (error: Error): Response => {
  log(`request failed: ${error.message}\n`);
  return problem(500, "internal error");
};

function servePublic(env: Env, mcp: McpConfig, sql: Db, limits: Limits, log: (text: string) => void): void {
  const handle = publicHandler(sql, mcp, limits);
  const server = Bun.serve({ hostname: env.MCP_PUBLIC_HOST, port: env.MCP_PUBLIC_PORT, idleTimeout: 120, maxRequestBodySize: MCP_BODY_MAX + 1024,
    fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? "unknown"), error: internalError(log) });
  log(`orca bubbles MCP connector on ${server.url.toString()} (public address ${mcp.publicUrl ?? "from each request's host"})\n`);
}

const WATCH_MS = 30_000, WATCH_FAILURES = 4, WATCH_TIMEOUT_MS = 5000, IDLE_SECONDS = 255;

export async function databaseAnswers(sql: Db, timeoutMs: number): Promise<boolean> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const late = new Promise<boolean>(resolve => { timers.push(setTimeout(() => { resolve(false); }, timeoutMs)); });
  const answered = sql`select 1`.then(() => true, () => false);
  const result = await Promise.race([answered, late]);
  for (const timer of timers) clearTimeout(timer);
  return result;
}

function watchDatabase(sql: Db, log: (text: string) => void): void {
  let failures = 0, checking = false;
  setInterval(() => {
    if (checking) return;
    checking = true;
    void databaseAnswers(sql, WATCH_TIMEOUT_MS).then(alive => {
      checking = false;
      failures = alive ? 0 : failures + 1;
      if (!alive) log(`database check failed or took over ${WATCH_TIMEOUT_MS / 1000} s (${failures}/${WATCH_FAILURES})\n`);
      if (failures >= WATCH_FAILURES) { log("exiting so the restart policy rejoins the network\n"); process.exit(1); }
    });
  }, WATCH_MS);
}

export type TailnetListen = Pick<Env, "HOST" | "PORT" | "TAILNET_SOCKET" | "PLUGIN_MAX_BYTES">;
type Handle = (req: Request, peer: string) => Promise<Response>;

export async function listenTailnet(env: TailnetListen, handle: Handle, log: (text: string) => void): Promise<{ stop: () => Promise<void> }> {
  const common = { maxRequestBodySize: env.PLUGIN_MAX_BYTES + 1024 * 1024, error: internalError(log) };
  if (env.TAILNET_SOCKET !== null) {
    await rm(env.TAILNET_SOCKET, { force: true });
    const server = Bun.serve({ ...common, unix: env.TAILNET_SOCKET, fetch: (req, srv) => { srv.timeout(req, IDLE_SECONDS); return handle(req, UNIX_PEER); } });
    log(`orca sync server on unix:${env.TAILNET_SOCKET} (no TCP port)\n`);
    return { stop: () => server.stop(true) };
  }
  const server = Bun.serve({ ...common, idleTimeout: IDLE_SECONDS, hostname: env.HOST, port: env.PORT, fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? "unknown") });
  log(`orca sync server on ${server.url.toString()}\n`);
  return { stop: () => server.stop(true) };
}

async function serve(env: Env, mcp: McpConfig, sql: Db, blobs: BlobStore, log: (text: string) => void): Promise<number> {
  const limits = oauthLimits();
  const handle = handler(sql, blobs, env.PLUGIN_MAX_BYTES, mcp, limits);
  await listenTailnet(env, handle, log);
  servePublic(env, mcp, sql, limits, log);
  watchDatabase(sql, log);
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
  const overrides = mcpOverrides(env.data);
  if (!overrides.ok) { process.stderr.write(`${overrides.error}\n`); return 2; }
  const sql = new SQL(env.data.DATABASE_URL);
  const mcp: McpConfig = { publicUrl: overrides.data.publicUrl, tailnet: tailnetOrigin(sql, overrides.data.tailnetUrl, log) };
  const blobs = s3Blobs({ endpoint: env.data.S3_ENDPOINT, bucket: env.data.S3_BUCKET, accessKeyId: env.data.S3_ACCESS_KEY, secretAccessKey: env.data.S3_SECRET_KEY });
  const migrated = await migrate(sql);
  if (migrated.length > 0) log(`migrations applied: ${migrated.join(", ")}\n`);
  return await command(sql, blobs, argv, log) ?? serve(env.data, mcp, sql, blobs, log);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exit(code); }, (error: unknown) => {
    process.stderr.write(`orca sync server: ${String(error)}\n`);
    process.exit(1);
  });
}

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bundleHash, PluginFiles, type BundleFile } from "../src/core/sync/items";
import type { BlobStore } from "./blobs";
import { addBlob, cleanup, migrate, putPlugin, register, syncBubble, type Device } from "./db";
import { handler } from "./main";

const MIGRATIONS = join(import.meta.dir, "migrations");
const removed: string[] = [];
const blobs: BlobStore = { put: async () => { throw new Error("unused"); }, stream: () => new ReadableStream(), remove: async object => { removed.push(object); } };

let pg: PGlite, socket: PGLiteSocketServer, sql: SQL, oldDir: string;
let device: Device, token: string;

const stamp = (ms: number): string => `${String(ms)}:000000:${device.id}`;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

async function bundle(text: string): Promise<BundleFile[]> {
  const sha256 = sha(text);
  await addBlob(sql, sha256, `blobs/${sha256}`, text.length);
  return [{ path: "main.ts", sha256, size: text.length, mode: 0o644 }];
}

const download = (name: string, hash: string): Promise<Response> =>
  handler(sql, blobs, 1024 * 1024)(new Request(`http://orca.test/v1/plugins/${name}/${hash}`, { headers: { authorization: `Bearer ${token}` } }), "127.0.0.1");

const kinds = async (): Promise<string[]> =>
  z.array(z.object({ kind: z.string() })).parse(await sql`select jsonb_typeof(files) as kind from plugin_versions order by name, hash`).map(row => row.kind);

beforeAll(async () => {
  pg = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pg, port: 0, host: "127.0.0.1" });
  await socket.start();
  const port = Number(socket.getServerConn().split(":").at(-1));
  sql = new SQL({ url: `postgres://postgres@127.0.0.1:${port}/postgres`, max: 1 });
  oldDir = mkdtempSync(join(tmpdir(), "orca-migrations-"));
  for (const file of readdirSync(MIGRATIONS).filter(name => name < "0005")) copyFileSync(join(MIGRATIONS, file), join(oldDir, file));
  await migrate(sql, oldDir);
  const added = await register(sql, "laptop");
  device = { id: added.device, name: added.name };
  token = added.token;
});

afterAll(async () => {
  await sql.close();
  await socket.stop();
  await pg.close();
  rmSync(oldDir, { recursive: true, force: true });
});

describe("jsonb columns with prepared statements", () => {
  test("the repair migration turns rows stored as jsonb strings back into json", async () => {
    const files = await bundle("old plugin");
    const hash = bundleHash(files);
    await sql`insert into plugin_versions (name, hash, size, device_id, stamp, files) values ('old', ${hash}, 10, ${device.id}, ${stamp(Date.now())}, ${JSON.stringify(files)}::jsonb)`;
    await sql`insert into snapshots (reason, payload) values ('cleanup', ${JSON.stringify({ items: [] })}::jsonb)`;
    expect(await kinds()).toEqual(["string"]);
    await expect(download("old", hash)).rejects.toThrow("expected array, received string");
    expect((await migrate(sql)).filter(file => file.startsWith("0005"))).toEqual(["0005_repair_jsonb_strings.sql"]);
    expect(await kinds()).toEqual(["array"]);
    const snapshots = z.array(z.object({ kind: z.string() })).parse(await sql`select jsonb_typeof(payload) as kind from snapshots`);
    expect(snapshots.map(row => row.kind)).toEqual(["object"]);
    const res = await download("old", hash);
    expect(res.status).toBe(200);
    expect(PluginFiles.parse(await res.json()).files).toEqual(files);
  });

  test("an uploaded plugin is stored as a json array and downloads", async () => {
    const files = await bundle("new plugin");
    const hash = bundleHash(files);
    const put = await putPlugin(sql, device, "fresh", hash, stamp(Date.now()), files, 1024 * 1024);
    expect(put.ok && put.data.result).toBe("stored");
    expect(await kinds()).toEqual(["array", "array"]);
    const res = await download("fresh", hash);
    expect(res.status).toBe(200);
    expect(PluginFiles.parse(await res.json()).files).toEqual(files);
  });

  test("cleanup purges old tombstones and replaced versions and keeps a json snapshot", async () => {
    const first = await bundle("v1"), second = await bundle("v2");
    const now = Date.now();
    for (const [files, at] of [[first, now - 2], [second, now - 1]] as const) {
      const put = await putPlugin(sql, device, "swapped", bundleHash(files), stamp(at), files, 1024 * 1024);
      expect(put.ok && put.data.result).toBe("stored");
    }
    await sql`update plugin_versions set replaced_at = now() - interval '40 days' where name = 'swapped' and replaced_at is not null`;
    const synced = await syncBubble(sql, "bubble-1", device, 0, [{ key: "page:p-1", stamp: stamp(now), deleted: true, hash: "", body: null }]);
    expect(synced.ok).toBe(true);
    await sql`update items set updated_at = now() - interval '40 days'`;
    await sql`update blobs set created_at = now() - interval '2 days'`;

    const done = await cleanup(sql, blobs);
    expect(done).toMatchObject({ items: 1, versions: 1 });
    expect(done.snapshot).toBeGreaterThan(0);
    const left = z.array(z.object({ count: z.coerce.number() })).parse(await sql`select count(*) as count from items where bubble_id = 'bubble-1'`);
    expect(left[0]?.count).toBe(0);
    const versions = z.array(z.object({ hash: z.string() })).parse(await sql`select hash from plugin_versions where name = 'swapped'`);
    expect(versions.map(row => row.hash)).toEqual([bundleHash(second)]);
    const unused = z.array(z.object({ sha256: z.string() })).parse(await sql`select sha256 from blobs where unused_since is not null`);
    expect(unused.map(row => row.sha256)).toEqual([sha("v1")]);
    const snapshot = z.array(z.object({ kind: z.string(), versions: z.coerce.number() }))
      .parse(await sql`select jsonb_typeof(payload) as kind, jsonb_array_length(payload->'versions') as versions from snapshots where id = ${done.snapshot}`);
    expect(snapshot).toEqual([{ kind: "object", versions: 1 }]);
  });
});

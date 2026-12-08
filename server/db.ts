import type { SQL, TransactionSQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BATCH_BYTES, BundleFile, SKEW_MS, TOMBSTONE_DAYS, bundleHash, stampMs, wins, type BubbleRow, type Item, type SyncResponse } from "../src/core/sync/items";
import type { BlobStore } from "./blobs";

export type Db = SQL;
export type Device = { id: string; name: string };
type Tx = SQL | TransactionSQL;

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");
const ITEM_MAX = 9 * 1024 * 1024, SNAPSHOT_DAYS = 14;
const num = z.coerce.number();
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function jsonOrNull(text: string): unknown {
  try { const parsed: unknown = JSON.parse(text); return parsed; } catch { return null; }
}

async function rows<T>(schema: z.ZodType<T>, query: Promise<unknown>): Promise<T[]> {
  return z.array(schema).parse(await query);
}

export async function migrate(sql: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  await sql`create table if not exists schema_migrations (filename text primary key, applied_at timestamptz not null default now())`;
  const files = (await readdir(dir)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const applied: string[] = [];
  for (const file of files) {
    const text = await Bun.file(join(dir, file)).text();
    const ran = await sql.begin(async tx => {
      await tx`select pg_advisory_xact_lock(4207)`;
      const [done] = await rows(z.object({ filename: z.string() }), tx`select filename from schema_migrations where filename = ${file}`);
      if (done !== undefined) return false;
      await tx.unsafe(text);
      await tx`insert into schema_migrations (filename) values (${file})`;
      return true;
    });
    if (ran) applied.push(file);
  }
  return applied;
}

export async function authenticate(sql: Db, token: string): Promise<Device | null> {
  const found = await rows(z.object({ id: z.string(), name: z.string() }),
    sql`update devices set last_seen = now() where token_sha256 = ${sha256(token)} and revoked_at is null returning id, name`);
  return found[0] ?? null;
}

export async function addPairing(sql: Db, name: string): Promise<string> {
  const code = randomBytes(8).toString("base64url").slice(0, 10);
  await sql`delete from pairings where expires_at < now()`;
  await sql`insert into pairings (code_sha256, device_name, expires_at) values (${sha256(code)}, ${name}, now() + interval '10 minutes')`;
  return code;
}

export async function pair(sql: Db, code: string): Promise<{ device: string; name: string; token: string } | null> {
  return sql.begin(async tx => {
    const [pairing] = await rows(z.object({ device_name: z.string() }), tx`delete from pairings where code_sha256 = ${sha256(code)} and expires_at > now() returning device_name`);
    if (pairing === undefined) return null;
    const device = `d-${randomBytes(4).toString("hex")}`, token = randomBytes(32).toString("hex");
    await tx`delete from devices where name = ${pairing.device_name} and revoked_at is not null`;
    await tx`insert into devices (id, name, token_sha256) values (${device}, ${pairing.device_name}, ${sha256(token)})`;
    return { device, name: pairing.device_name, token };
  });
}

export async function listDevices(sql: Db): Promise<{ id: string; name: string; last_seen: string | null; revoked: boolean }[]> {
  return rows(z.object({ id: z.string(), name: z.string(), last_seen: z.coerce.string().nullable(), revoked: z.boolean() }),
    sql`select id, name, last_seen, revoked_at is not null as revoked from devices order by name`);
}

export async function revokeDevice(sql: Db, name: string): Promise<boolean> {
  return (await rows(z.object({ id: z.string() }), sql`update devices set revoked_at = now() where name = ${name} and revoked_at is null returning id`)).length > 0;
}

export async function listBubbles(sql: Db): Promise<BubbleRow[]> {
  return rows(z.object({ id: z.string(), name: z.string(), rev: num, deleted: z.boolean() }),
    sql`select id, name, rev, deleted_at is not null as deleted from bubbles order by id`);
}

export async function deleteBubble(sql: Db, id: string): Promise<void> {
  await sql`insert into bubbles (id, rev, deleted_at) values (${id}, 1, now()) on conflict (id) do update set deleted_at = coalesce(bubbles.deleted_at, now()), rev = bubbles.rev + 1`;
}

const ItemRow = z.object({ key: z.string(), stamp: z.string(), deleted: z.boolean(), hash: z.string(), body: z.string().nullable(), rev: num, size: num });

async function store(tx: Tx, bubble: string, device: Device, change: Item, rev: number): Promise<void> {
  const size = change.body?.length ?? 0;
  await tx`insert into items (bubble_id, key, stamp, rev, deleted, hash, body, size, device_id)
    values (${bubble}, ${change.key}, ${change.stamp}, ${rev}, ${change.deleted}, ${change.hash}, ${change.body}, ${size}, ${device.id})
    on conflict (bubble_id, key) do update set stamp = excluded.stamp, rev = excluded.rev, deleted = excluded.deleted, hash = excluded.hash,
      body = excluded.body, size = excluded.size, device_id = excluded.device_id, updated_at = now()`;
}

export async function syncBubble(sql: Db, bubble: string, device: Device, cursor: number, changes: Item[]): Promise<SyncResponse | "gone"> {
  return sql.begin(async tx => {
    await tx`insert into bubbles (id) values (${bubble}) on conflict (id) do nothing`;
    const [head] = await rows(z.object({ name: z.string(), rev: num, purged_rev: num, deleted: z.boolean() }),
      tx`select name, rev, purged_rev, deleted_at is not null as deleted from bubbles where id = ${bubble} for update`);
    if (head === undefined || head.deleted) return "gone";
    const before = head.rev, rejected: string[] = [];
    let rev = head.rev, name = head.name;
    for (const change of changes) {
      if (stampMs(change.stamp) > Date.now() + SKEW_MS || (change.body?.length ?? 0) > ITEM_MAX || !change.stamp.endsWith(device.id)) { rejected.push(change.key); continue; }
      const [stored] = await rows(z.object({ stamp: z.string() }), tx`select stamp from items where bubble_id = ${bubble} and key = ${change.key}`);
      if (!wins(change, stored ?? null)) continue;
      rev += 1;
      await store(tx, bubble, device, change, rev);
      if (change.key === "meta:name" && !change.deleted && change.body !== null) name = z.string().catch(name).parse(jsonOrNull(change.body));
    }
    await tx`update bubbles set rev = ${rev}, name = ${name} where id = ${bubble}`;
    const found = await rows(ItemRow, tx`select key, stamp, deleted, hash, body, rev, size from items
      where bubble_id = ${bubble} and rev > ${cursor} and not (device_id = ${device.id} and rev > ${before}) order by rev limit 1000`);
    const out: SyncResponse["changes"] = [];
    let bytes = 0, last = cursor;
    for (const row of found) {
      if (out.length > 0 && bytes + row.size > BATCH_BYTES) break;
      bytes += row.size;
      last = row.rev;
      out.push({ key: row.key, stamp: row.stamp, deleted: row.deleted, hash: row.hash, body: row.body });
    }
    const more = out.length < found.length || found.length === 1000;
    const reply = more ? last : rev;
    await tx`insert into cursors (device_id, scope, rev) values (${device.id}, ${bubble}, ${reply})
      on conflict (device_id, scope) do update set rev = excluded.rev, synced_at = now()`;
    return { rev: reply, changes: out, rejected, more, full: cursor > 0 && cursor < head.purged_rev };
  });
}

export async function listPlugins(sql: Db): Promise<{ name: string; hash: string; stamp: string; size: number; from: string }[]> {
  return rows(z.object({ name: z.string(), hash: z.string(), stamp: z.string(), size: num, from: z.string() }),
    sql`select p.name, p.hash, p.stamp, coalesce(v.size, 0) as size, coalesce(d.name, p.device_id) as "from" from plugins p
      left join plugin_versions v on v.name = p.name and v.hash = p.hash left join devices d on d.id = p.device_id order by p.name`);
}

export async function pluginFiles(sql: Db, name: string, hash: string): Promise<BundleFile[] | null> {
  const [found] = await rows(z.object({ files: z.array(BundleFile) }), sql`select files from plugin_versions where name = ${name} and hash = ${hash}`);
  return found?.files ?? null;
}

export async function hasBlob(sql: Db, sha256: string): Promise<number | null> {
  const [found] = await rows(z.object({ size: num }), sql`select size from blobs where sha256 = ${sha256}`);
  return found?.size ?? null;
}

export async function addBlob(sql: Db, sha256: string, size: number): Promise<void> {
  await sql`insert into blobs (sha256, size) values (${sha256}, ${size}) on conflict (sha256) do nothing`;
}

export type PutResult = { result: "stored" | "older" | "missing"; missing: string[] } | { result: "rejected"; error: string };

export async function putPlugin(sql: Db, device: Device, name: string, hash: string, stamp: string, files: BundleFile[], max: number): Promise<PutResult> {
  if (stampMs(stamp) > Date.now() + SKEW_MS || !stamp.endsWith(device.id)) return { result: "rejected", error: "stamp refused (clock ahead or not this device's)" };
  if (bundleHash(files) !== hash) return { result: "rejected", error: "the file list does not match the hash" };
  const size = files.reduce((sum, file) => sum + file.size, 0);
  if (size > max) return { result: "rejected", error: `${name} is ${size} bytes; the limit is ${max} (PLUGIN_MAX_BYTES)` };
  const wanted = [...new Set(files.map(file => file.sha256))];
  const stored = new Map((await rows(z.object({ sha256: z.string(), size: num }), sql`select sha256, size from blobs where sha256 in ${sql(wanted)}`)).map(b => [b.sha256, b.size]));
  const missing = wanted.filter(sha => !stored.has(sha));
  if (missing.length > 0) return { result: "missing", missing };
  if (files.some(file => stored.get(file.sha256) !== file.size)) return { result: "rejected", error: "a file's size does not match the stored content" };
  return sql.begin(async tx => {
    await tx`insert into plugin_versions (name, hash, size, device_id, stamp, files) values (${name}, ${hash}, ${size}, ${device.id}, ${stamp}, ${JSON.stringify(files)}::jsonb)
      on conflict (name, hash) do nothing`;
    const [current] = await rows(z.object({ hash: z.string(), stamp: z.string() }), tx`select hash, stamp from plugins where name = ${name} for update`);
    if (!wins({ stamp }, current ?? null)) return { result: "older", missing: [] };
    if (current !== undefined && current.hash !== hash) await tx`update plugin_versions set replaced_at = now() where name = ${name} and hash = ${current.hash}`;
    await tx`update plugin_versions set replaced_at = null where name = ${name} and hash = ${hash}`;
    await tx`insert into plugins (name, hash, stamp, device_id) values (${name}, ${hash}, ${stamp}, ${device.id})
      on conflict (name) do update set hash = excluded.hash, stamp = excluded.stamp, device_id = excluded.device_id`;
    return { result: "stored", missing: [] };
  });
}

export async function cleanup(sql: Db, blobs: BlobStore): Promise<{ snapshot: number; items: number; bubbles: number; versions: number; blobs: number }> {
  const days = `${TOMBSTONE_DAYS} days`;
  const done = await sql.begin(async tx => {
    const items = await rows(ItemRow.extend({ bubble_id: z.string() }), tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items
      where deleted and updated_at < now() - ${days}::interval and bubble_id in (select id from bubbles where deleted_at is null)`);
    const bubbles = await rows(z.object({ id: z.string(), name: z.string() }), tx`select id, name from bubbles where deleted_at < now() - ${days}::interval`);
    const bubbleItems = bubbles.length === 0 ? [] : await rows(ItemRow.extend({ bubble_id: z.string() }),
      tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items where bubble_id in ${tx(bubbles.map(b => b.id))}`);
    const versions = await rows(z.object({ name: z.string(), hash: z.string(), size: num, device_id: z.string(), stamp: z.string(), files: z.array(BundleFile) }),
      tx`select name, hash, size, device_id, stamp, files from plugin_versions where replaced_at < now() - ${days}::interval`);
    for (const version of versions) await tx`delete from plugin_versions where name = ${version.name} and hash = ${version.hash}`;
    const orphans = (await rows(z.object({ sha256: z.string() }), tx`select b.sha256 from blobs b where b.created_at < now() - interval '1 day'
      and not exists (select 1 from plugin_versions v, jsonb_array_elements(v.files) f where f->>'sha256' = b.sha256)`)).map(b => b.sha256);
    let snapshot = 0;
    if (items.length + bubbles.length + versions.length + orphans.length > 0) {
      const payload = JSON.stringify({ items, bubbles, bubbleItems, versions, orphanBlobs: orphans });
      const [row] = await rows(z.object({ id: num }), tx`insert into snapshots (reason, payload) values ('cleanup', ${payload}::jsonb) returning id`);
      snapshot = row?.id ?? 0;
    }
    for (const item of items) {
      await tx`update bubbles set purged_rev = greatest(purged_rev, ${item.rev}) where id = ${item.bubble_id}`;
      await tx`delete from items where bubble_id = ${item.bubble_id} and key = ${item.key} and rev = ${item.rev}`;
    }
    if (bubbles.length > 0) await tx`delete from bubbles where id in ${tx(bubbles.map(b => b.id))}`;
    if (orphans.length > 0) await tx`delete from blobs where sha256 in ${tx(orphans)}`;
    await tx`delete from snapshots where taken_at < now() - ${`${SNAPSHOT_DAYS} days`}::interval`;
    await tx`delete from pairings where expires_at < now()`;
    return { snapshot, items: items.length, bubbles: bubbles.length, versions: versions.length, orphans };
  });
  for (const sha of done.orphans) await blobs.remove(sha).catch(() => undefined);
  return { snapshot: done.snapshot, items: done.items, bubbles: done.bubbles, versions: done.versions, blobs: done.orphans.length };
}

import type { SQL, TransactionSQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fail, ok, type Result } from "../src/config/result";
import { BATCH_BYTES, BUBBLE_DELETED, BundleFile, ITEM_MAX_BYTES, MAX_CHANGES, MISC_ID, SKEW_MS, TOMBSTONE_DAYS, USER_SCOPE, bundleHash, bundleProblem, editStamp, stampMs, tokenProof, type BubbleRow, type Item, type PluginDeletion, type SyncResponse } from "../src/core/sync/items";
import type { BlobStore } from "./blobs";

export type Db = SQL;
export type Device = { id: string; name: string };
export type Tx = SQL | TransactionSQL;

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");
const SNAPSHOT_DAYS = 14, LIST_LIMIT = 5000;
const num = z.coerce.number();
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function jsonOrNull(text: string): unknown {
  try { const parsed: unknown = JSON.parse(text); return parsed; } catch { return null; }
}

export async function rows<T>(schema: z.ZodType<T>, query: Promise<unknown>): Promise<T[]> {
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

export async function deviceProof(sql: Db, device: string, nonce: string): Promise<string | null> {
  const [found] = await rows(z.object({ token_sha256: z.string() }), sql`select token_sha256 from devices where id = ${device} and revoked_at is null`);
  return found === undefined ? null : tokenProof(found.token_sha256, nonce);
}

export async function authenticate(sql: Db, token: string): Promise<Device | null> {
  const found = await rows(z.object({ id: z.string(), name: z.string() }),
    sql`update devices set last_seen = now() where token_sha256 = ${sha256(token)} and revoked_at is null returning id, name`);
  return found[0] ?? null;
}

export async function register(sql: Db, wanted: string): Promise<{ device: string; name: string; token: string }> {
  return sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(4208)`;
    await tx`delete from devices where revoked_at is not null and (name = ${wanted} or name like ${`${wanted}-%`})`;
    const taken = new Set((await rows(z.object({ name: z.string() }), tx`select name from devices where name = ${wanted} or name like ${`${wanted}-%`}`)).map(d => d.name));
    let name = wanted;
    for (let n = 2; taken.has(name); n++) name = `${wanted}-${n}`;
    const device = `d-${randomBytes(4).toString("hex")}`, token = randomBytes(32).toString("hex");
    await tx`insert into devices (id, name, token_sha256) values (${device}, ${name}, ${sha256(token)})`;
    return { device, name, token };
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
  return rows(z.object({ id: z.string(), name: z.string(), rev: num, deleted: z.boolean(), stamp: z.string().nullable() }),
    sql`select id, name, rev, deleted_at is not null as deleted, deleted_stamp as stamp from bubbles order by id limit ${LIST_LIMIT}`);
}

async function latestEdit(tx: Tx, id: string): Promise<string | null> {
  const [found] = await rows(z.object({ latest: z.string().nullable() }), tx`select max(stamp) as latest from items where bubble_id = ${id}`);
  return found?.latest ?? null;
}

const markDeleted = async (tx: Tx, id: string, stamp: string): Promise<void> => {
  await tx`update bubbles set deleted_at = now(), deleted_stamp = greatest(deleted_stamp, ${stamp}), rev = rev + 1 where id = ${id}`;
};

export async function deleteBubbleNow(sql: Db, id: string, device: Device): Promise<void> {
  await sql.begin(async tx => {
    await tx`insert into bubbles (id) values (${id}) on conflict (id) do nothing`;
    await tx`select id from bubbles where id = ${id} for update`;
    await markDeleted(tx, id, editStamp(Date.now(), device.id, await latestEdit(tx, id)));
  });
}

const ItemRow = z.object({ key: z.string(), stamp: z.string(), deleted: z.boolean(), hash: z.string(), body: z.string().nullable(), rev: num, size: num });
const ItemMeta = z.object({ key: z.string(), stamp: z.string(), deleted: z.boolean(), hash: z.string(), rev: num, size: num });

const bodySize = (change: Item): number => change.body === null ? 0 : Buffer.byteLength(change.body);

async function store(tx: Tx, bubble: string, device: Device, change: Item, rev: number): Promise<boolean> {
  const stored = await rows(z.object({ key: z.string() }), tx`insert into items (bubble_id, key, stamp, rev, deleted, hash, body, size, device_id)
    values (${bubble}, ${change.key}, ${change.stamp}, ${rev}, ${change.deleted}, ${change.hash}, ${change.body}, ${bodySize(change)}, ${device.id})
    on conflict (bubble_id, key) do update set stamp = excluded.stamp, rev = excluded.rev, deleted = excluded.deleted, hash = excluded.hash,
      body = excluded.body, size = excluded.size, device_id = excluded.device_id, updated_at = now()
    where items.stamp < excluded.stamp returning key`);
  return stored.length > 0;
}

const tooFarAhead = (stamp: string): boolean => stampMs(stamp) > Date.now() + SKEW_MS;
const refused = (change: Item, device: Device, anyDevice: boolean): boolean => tooFarAhead(change.stamp) || bodySize(change) > ITEM_MAX_BYTES || !(anyDevice || change.stamp.endsWith(device.id));

export type Written = { rev: number; name: string; accepted: string[]; rejected: string[] };

export async function writeChanges(tx: Tx, bubble: string, device: Device, head: { name: string; rev: number }, changes: readonly Item[], anyDevice = false): Promise<Written> {
  const out: Written = { rev: head.rev, name: head.name, accepted: [], rejected: [] };
  for (const change of changes) {
    if (refused(change, device, anyDevice)) { out.rejected.push(change.key); continue; }
    if (!await store(tx, bubble, device, change, out.rev + 1)) continue;
    out.rev += 1;
    out.accepted.push(change.key);
    if (change.key === "meta:name" && !change.deleted && change.body !== null) out.name = z.string().catch(out.name).parse(jsonOrNull(change.body));
  }
  return out;
}

async function pageOfChanges(tx: Tx, bubble: string, device: Device, cursor: number, before: number): Promise<{ changes: SyncResponse["changes"]; last: number; more: boolean }> {
  const meta = await rows(ItemMeta, tx`select key, stamp, deleted, hash, rev, size from items
    where bubble_id = ${bubble} and rev > ${cursor} and not (device_id = ${device.id} and rev > ${before}) order by rev limit ${MAX_CHANGES + 1}`);
  const chosen: typeof meta = [];
  let bytes = 0;
  for (const row of meta.slice(0, MAX_CHANGES)) {
    if (chosen.length > 0 && bytes + row.size > BATCH_BYTES) break;
    bytes += row.size;
    chosen.push(row);
  }
  const bodies = chosen.length === 0 ? [] : await rows(z.object({ rev: num, body: z.string().nullable() }), tx`select rev, body from items where bubble_id = ${bubble} and rev in ${tx(chosen.map(row => row.rev))}`);
  const byRev = new Map(bodies.map(row => [row.rev, row.body]));
  const changes = chosen.map(row => ({ key: row.key, stamp: row.stamp, deleted: row.deleted, hash: row.hash, body: byRev.get(row.rev) ?? null }));
  return { changes, last: chosen.at(-1)?.rev ?? cursor, more: chosen.length < meta.length };
}

async function writeDeletion(tx: Tx, bubble: string, device: Device, rev: number, deletion: Item): Promise<SyncResponse> {
  const reply: SyncResponse = { rev, changes: [], accepted: [], rejected: [], more: false, full: false };
  if (refused(deletion, device, false) || bubble === MISC_ID || bubble === USER_SCOPE) return { ...reply, rejected: [deletion.key] };
  if ((await latestEdit(tx, bubble) ?? "") >= deletion.stamp) return reply;
  await markDeleted(tx, bubble, deletion.stamp);
  return { ...reply, rev: rev + 1, accepted: [deletion.key] };
}

export async function syncBubble(sql: Db, bubble: string, device: Device, cursor: number, changes: Item[], restores: string | null = null): Promise<Result<SyncResponse, "gone">> {
  return sql.begin(async tx => {
    await tx`insert into bubbles (id) values (${bubble}) on conflict (id) do nothing`;
    const [head] = await rows(z.object({ name: z.string(), rev: num, purged_rev: num, deleted: z.string().nullable() }),
      tx`select name, rev, purged_rev, case when deleted_at is null then null else coalesce(deleted_stamp, '') end as deleted from bubbles where id = ${bubble} for update`);
    if (head === undefined) return fail<"gone">("gone");
    const deletion = changes.find(change => change.key === BUBBLE_DELETED);
    if (deletion !== undefined) return ok(await writeDeletion(tx, bubble, device, head.rev, deletion));
    if (head.deleted !== null && (restores === null || restores <= head.deleted || tooFarAhead(restores))) return fail<"gone">("gone");
    const written = await writeChanges(tx, bubble, device, head, changes, restores !== null);
    await tx`update bubbles set rev = ${written.rev}, name = ${written.name}, deleted_at = null, deleted_stamp = null where id = ${bubble}`;
    const page = await pageOfChanges(tx, bubble, device, cursor, head.rev);
    const reply = page.more ? page.last : written.rev;
    await tx`insert into cursors (device_id, scope, rev) values (${device.id}, ${bubble}, ${reply})
      on conflict (device_id, scope) do update set rev = excluded.rev, synced_at = now()`;
    return ok({ rev: reply, changes: page.changes, accepted: written.accepted, rejected: written.rejected, more: page.more, full: cursor > 0 && cursor < head.purged_rev });
  });
}

export async function listPlugins(sql: Db): Promise<{ name: string; hash: string; stamp: string; size: number; from: string }[]> {
  return rows(z.object({ name: z.string(), hash: z.string(), stamp: z.string(), size: num, from: z.string() }),
    sql`select p.name, p.hash, p.stamp, coalesce(v.size, 0) as size, coalesce(d.name, p.device_id) as "from" from plugins p
      left join plugin_versions v on v.name = p.name and v.hash = p.hash left join devices d on d.id = p.device_id order by p.name limit ${LIST_LIMIT}`);
}

export async function listPluginDeletions(sql: Db): Promise<PluginDeletion[]> {
  return rows(z.object({ name: z.string(), hash: z.string(), stamp: z.string(), from: z.string() }),
    sql`select p.name, p.hash, p.stamp, coalesce(d.name, p.device_id) as "from" from plugin_deletions p left join devices d on d.id = p.device_id order by p.name limit ${LIST_LIMIT}`);
}

export async function pluginFiles(sql: Db, name: string, hash: string): Promise<BundleFile[] | null> {
  const [found] = await rows(z.object({ files: z.array(BundleFile) }), sql`select files from plugin_versions where name = ${name} and hash = ${hash}`);
  return found?.files ?? null;
}

export async function findBlob(sql: Db, sha256: string): Promise<{ size: number; object: string } | null> {
  const [found] = await rows(z.object({ size: num, object: z.string() }), sql`select size, object from blobs where sha256 = ${sha256}`);
  return found ?? null;
}

export async function addBlob(sql: Db, sha256: string, object: string, size: number): Promise<boolean> {
  const added = await rows(z.object({ sha256: z.string() }), sql`insert into blobs (sha256, object, size) values (${sha256}, ${object}, ${size}) on conflict (sha256) do nothing returning sha256`);
  return added.length > 0;
}

export type Put = { result: "stored" | "older" | "missing"; missing: string[] };

const STAMP_REFUSED = "stamp refused (clock ahead or not this device's)";
const badStamp = (stamp: string, device: Device): boolean => tooFarAhead(stamp) || !stamp.endsWith(device.id);
const Stamped = z.object({ stamp: z.string() });
const lockPlugins = async (tx: Tx): Promise<void> => { await tx`select pg_advisory_xact_lock(4209)`; };

async function superseded(tx: Tx, name: string, stamp: string, revives: string | null): Promise<boolean> {
  const [live] = await rows(Stamped, tx`select stamp from plugins where name = ${name}`);
  if (live !== undefined && live.stamp >= stamp) return true;
  const [deletion] = await rows(Stamped, tx`select stamp from plugin_deletions where name = ${name}`);
  return deletion !== undefined && (deletion.stamp !== revives || deletion.stamp >= stamp);
}

export async function deletePlugin(sql: Db, device: Device, name: string, stamp: string): Promise<Result<"deleted" | "older", string>> {
  if (badStamp(stamp, device)) return fail(STAMP_REFUSED);
  return sql.begin(async (tx): Promise<Result<"deleted" | "older", string>> => {
    await lockPlugins(tx);
    const [live] = await rows(z.object({ hash: z.string(), stamp: z.string() }), tx`select hash, stamp from plugins where name = ${name}`);
    if (live === undefined) return ok("deleted");
    if (live.stamp >= stamp) return ok("older");
    await tx`insert into plugin_deletions (name, hash, stamp, device_id) values (${name}, ${live.hash}, ${stamp}, ${device.id})
      on conflict (name) do update set hash = excluded.hash, stamp = excluded.stamp, device_id = excluded.device_id, deleted_at = now()`;
    await tx`delete from plugins where name = ${name}`;
    await tx`update plugin_versions set replaced_at = now() where name = ${name} and replaced_at is null`;
    return ok("deleted");
  });
}

export async function putPlugin(sql: Db, device: Device, name: string, hash: string, stamp: string, files: BundleFile[], max: number, revives: string | null = null): Promise<Result<Put, string>> {
  if (badStamp(stamp, device)) return fail(STAMP_REFUSED);
  if (bundleHash(files) !== hash) return fail("the file list does not match the hash");
  const wrong = bundleProblem(files, max);
  if (wrong !== null) return fail(`${name}: ${wrong} (PLUGIN_MAX_BYTES)`);
  const size = files.reduce((sum, file) => sum + file.size, 0), wanted = [...new Set(files.map(file => file.sha256))];
  return sql.begin(async (tx): Promise<Result<Put, string>> => {
    await lockPlugins(tx);
    if (await superseded(tx, name, stamp, revives)) return ok({ result: "older", missing: [] });
    const held = await rows(z.object({ sha256: z.string(), size: num }), tx`update blobs set unused_since = null where sha256 in ${tx(wanted)} returning sha256, size`);
    const stored = new Map(held.map(b => [b.sha256, b.size])), missing = wanted.filter(sha => !stored.has(sha));
    if (missing.length > 0) return ok({ result: "missing", missing });
    if (files.some(file => stored.get(file.sha256) !== file.size)) return fail("a file's size does not match the stored content");
    await tx`insert into plugin_versions (name, hash, size, device_id, stamp, files) values (${name}, ${hash}, ${size}, ${device.id}, ${stamp}, ${files}::jsonb)
      on conflict (name, hash) do nothing`;
    await tx`insert into plugins (name, hash, stamp, device_id) values (${name}, ${hash}, ${stamp}, ${device.id})
      on conflict (name) do update set hash = excluded.hash, stamp = excluded.stamp, device_id = excluded.device_id`;
    await tx`delete from plugin_deletions where name = ${name}`;
    await tx`update plugin_versions set replaced_at = now() where name = ${name} and hash <> ${hash} and replaced_at is null`;
    await tx`update plugin_versions set replaced_at = null where name = ${name} and hash = ${hash}`;
    return ok({ result: "stored", missing: [] });
  });
}

const Purged = ItemRow.extend({ bubble_id: z.string() });
const SnapshotVersion = z.object({ name: z.string(), hash: z.string(), size: num, device_id: z.string(), stamp: z.string(), files: z.array(BundleFile) });


export type Cleaned = { snapshot: number; items: number; bubbles: number; versions: number; blobs: number };

async function takeSnapshot(tx: Tx, payload: object): Promise<number> {
  const [row] = await rows(z.object({ id: num }), tx`insert into snapshots (reason, payload) values ('cleanup', ${payload}::jsonb) returning id`);
  return row?.id ?? 0;
}

export async function cleanup(sql: Db, blobs: BlobStore): Promise<Cleaned> {
  const days = `${TOMBSTONE_DAYS} days`, keep = `${SNAPSHOT_DAYS + 1} days`;
  const done = await sql.begin(async tx => {
    await lockPlugins(tx);
    const items = await rows(Purged, tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items
      where deleted and updated_at < now() - ${days}::interval and bubble_id in (select id from bubbles where deleted_at is null)`);
    const bubbles = await rows(z.object({ id: z.string(), name: z.string() }), tx`select id, name from bubbles b where deleted_at < now() - ${days}::interval
      and exists (select 1 from items i where i.bubble_id = b.id) order by id for update of b`);
    const bubbleItems = bubbles.length === 0 ? [] : await rows(Purged, tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items where bubble_id in ${tx(bubbles.map(b => b.id))}`);
    const versions = await rows(SnapshotVersion, tx`select name, hash, size, device_id, stamp, files from plugin_versions where replaced_at < now() - ${days}::interval`);
    for (const version of versions) await tx`delete from plugin_versions where name = ${version.name} and hash = ${version.hash}`;
    await tx`update blobs set unused_since = null where unused_since is not null and exists (select 1 from plugin_versions v, jsonb_array_elements(v.files) f where f->>'sha256' = blobs.sha256)`;
    const unused = (await rows(z.object({ sha256: z.string() }), tx`update blobs set unused_since = now() where unused_since is null and created_at < now() - interval '1 day'
      and not exists (select 1 from plugin_versions v, jsonb_array_elements(v.files) f where f->>'sha256' = blobs.sha256) returning sha256`)).map(b => b.sha256);
    const snapshot = items.length + bubbles.length + versions.length + unused.length > 0 ? await takeSnapshot(tx, { items, bubbles, bubbleItems, versions, unusedBlobs: unused }) : 0;
    for (const item of items) {
      await tx`update bubbles set purged_rev = greatest(purged_rev, ${item.rev}) where id = ${item.bubble_id}`;
      await tx`delete from items where bubble_id = ${item.bubble_id} and key = ${item.key} and rev = ${item.rev}`;
    }
    if (bubbles.length > 0) {
      await tx`delete from items where bubble_id in ${tx(bubbles.map(b => b.id))}`;
      await tx`update bubbles set purged_rev = rev where id in ${tx(bubbles.map(b => b.id))}`;
    }
    const expired = await rows(z.object({ object: z.string() }), tx`delete from blobs where unused_since < now() - ${keep}::interval and not exists
      (select 1 from plugin_versions v, jsonb_array_elements(v.files) f where f->>'sha256' = blobs.sha256) returning object`);
    await tx`delete from snapshots where taken_at < now() - ${`${SNAPSHOT_DAYS} days`}::interval`;
    return { snapshot, items: items.length, bubbles: bubbles.length, versions: versions.length, expired: expired.map(b => b.object) };
  });
  for (const object of done.expired) await blobs.remove(object).catch(() => undefined);
  return { snapshot: done.snapshot, items: done.items, bubbles: done.bubbles, versions: done.versions, blobs: done.expired.length };
}

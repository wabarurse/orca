import type { SQL, TransactionSQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { BATCH_BYTES, SKEW_MS, TOMBSTONE_DAYS, stampMs, wins, type BubbleRow, type Item, type SyncResponse } from "../src/core/sync/items";

export type Db = SQL;
export type Device = { id: string; name: string };
type Tx = SQL | TransactionSQL;

const ITEM_MAX = 9 * 1024 * 1024, SNAPSHOT_DAYS = 14;
const num = z.coerce.number();
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function jsonOrNull(text: string): unknown {
  try { const parsed: unknown = JSON.parse(text); return parsed; } catch { return null; }
}

async function rows<T>(schema: z.ZodType<T>, query: Promise<unknown>): Promise<T[]> {
  return z.array(schema).parse(await query);
}

const MIGRATIONS = [
  `create table devices (id text primary key, name text not null unique, token_sha256 text not null unique, created_at timestamptz not null default now(), last_seen timestamptz, revoked_at timestamptz);
   create table pairings (code_sha256 text primary key, device_name text not null, expires_at timestamptz not null);
   create table bubbles (id text primary key, name text not null default '', rev bigint not null default 0, purged_rev bigint not null default 0, created_at timestamptz not null default now(), deleted_at timestamptz);
   create table items (bubble_id text not null references bubbles(id) on delete cascade, key text not null, stamp text not null, rev bigint not null, deleted boolean not null, hash text not null, body text, size integer not null, device_id text not null, updated_at timestamptz not null default now(), primary key (bubble_id, key));
   create index items_rev on items (bubble_id, rev);
   create table plugins (name text primary key, hash text not null, stamp text not null, device_id text not null);
   create table plugin_blobs (name text not null, hash text not null, tarball bytea not null, size integer not null, created_at timestamptz not null default now(), replaced_at timestamptz, primary key (name, hash));
   create table cursors (device_id text not null, scope text not null, rev bigint not null, synced_at timestamptz not null default now(), primary key (device_id, scope));
   create table snapshots (id bigserial primary key, taken_at timestamptz not null default now(), reason text not null, payload jsonb not null);`,
];

export async function migrate(sql: Db): Promise<void> {
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(4207)`;
    await tx`create table if not exists schema_migrations (version integer primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await rows(z.object({ version: num }), tx`select version from schema_migrations`)).map(r => r.version));
    for (const [n, text] of MIGRATIONS.entries()) {
      if (done.has(n + 1)) continue;
      await tx.unsafe(text);
      await tx`insert into schema_migrations (version) values (${n + 1})`;
    }
  });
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

export async function listPlugins(sql: Db): Promise<{ name: string; hash: string; stamp: string; from: string }[]> {
  return rows(z.object({ name: z.string(), hash: z.string(), stamp: z.string(), from: z.string() }),
    sql`select p.name, p.hash, p.stamp, coalesce(d.name, p.device_id) as "from" from plugins p left join devices d on d.id = p.device_id order by p.name`);
}

export async function putPlugin(sql: Db, device: Device, name: string, hash: string, stamp: string, tarball: Uint8Array): Promise<"stored" | "older" | "rejected"> {
  if (stampMs(stamp) > Date.now() + SKEW_MS || !stamp.endsWith(device.id)) return "rejected";
  return sql.begin(async tx => {
    await tx`insert into plugin_blobs (name, hash, tarball, size) values (${name}, ${hash}, ${tarball}, ${tarball.byteLength}) on conflict (name, hash) do nothing`;
    const [current] = await rows(z.object({ hash: z.string(), stamp: z.string() }), tx`select hash, stamp from plugins where name = ${name} for update`);
    if (!wins({ stamp }, current ?? null)) return "older";
    if (current !== undefined && current.hash !== hash) await tx`update plugin_blobs set replaced_at = now() where name = ${name} and hash = ${current.hash}`;
    await tx`update plugin_blobs set replaced_at = null where name = ${name} and hash = ${hash}`;
    await tx`insert into plugins (name, hash, stamp, device_id) values (${name}, ${hash}, ${stamp}, ${device.id})
      on conflict (name) do update set hash = excluded.hash, stamp = excluded.stamp, device_id = excluded.device_id`;
    return "stored";
  });
}

export async function pluginTarball(sql: Db, name: string, hash: string): Promise<Uint8Array | null> {
  const [found] = await rows(z.object({ tarball: z.instanceof(Uint8Array) }), sql`select tarball from plugin_blobs where name = ${name} and hash = ${hash}`);
  return found?.tarball ?? null;
}

export async function cleanup(sql: Db): Promise<{ snapshot: number; items: number; bubbles: number; blobs: number }> {
  const days = `${TOMBSTONE_DAYS} days`;
  return sql.begin(async tx => {
    const items = await rows(ItemRow.extend({ bubble_id: z.string() }), tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items
      where deleted and updated_at < now() - ${days}::interval and bubble_id in (select id from bubbles where deleted_at is null)`);
    const bubbles = await rows(z.object({ id: z.string(), name: z.string() }), tx`select id, name from bubbles where deleted_at < now() - ${days}::interval`);
    const bubbleItems = bubbles.length === 0 ? [] : await rows(ItemRow.extend({ bubble_id: z.string() }),
      tx`select bubble_id, key, stamp, deleted, hash, body, rev, size from items where bubble_id in ${tx(bubbles.map(b => b.id))}`);
    const blobs = await rows(z.object({ name: z.string(), hash: z.string(), tarball: z.instanceof(Uint8Array) }),
      tx`select name, hash, tarball from plugin_blobs where replaced_at < now() - ${days}::interval`);
    if (items.length + bubbles.length + blobs.length === 0) {
      await tx`delete from snapshots where taken_at < now() - ${`${SNAPSHOT_DAYS} days`}::interval`;
      return { snapshot: 0, items: 0, bubbles: 0, blobs: 0 };
    }
    const payload = JSON.stringify({ items, bubbles, bubbleItems, blobs: blobs.map(b => ({ name: b.name, hash: b.hash, tarball: Buffer.from(b.tarball).toString("base64") })) });
    const [snapshot] = await rows(z.object({ id: num }), tx`insert into snapshots (reason, payload) values ('cleanup', ${payload}::jsonb) returning id`);
    for (const item of items) {
      await tx`update bubbles set purged_rev = greatest(purged_rev, ${item.rev}) where id = ${item.bubble_id}`;
      await tx`delete from items where bubble_id = ${item.bubble_id} and key = ${item.key} and rev = ${item.rev}`;
    }
    if (bubbles.length > 0) await tx`delete from bubbles where id in ${tx(bubbles.map(b => b.id))}`;
    for (const blob of blobs) await tx`delete from plugin_blobs where name = ${blob.name} and hash = ${blob.hash}`;
    await tx`delete from snapshots where taken_at < now() - ${`${SNAPSHOT_DAYS} days`}::interval`;
    await tx`delete from pairings where expires_at < now()`;
    return { snapshot: snapshot?.id ?? 0, items: items.length, bubbles: bubbles.length, blobs: blobs.length };
  });
}

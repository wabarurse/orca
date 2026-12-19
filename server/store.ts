import { z } from "zod";
import { fail, ok, type Result } from "../src/config/result";
import { editStamp, hashText, MISC_ID, MISC_NAME, SCOPE, SERVER_DEVICE, type Item } from "../src/core/sync/items";
import { rows, writeChanges, type Db, type Tx } from "./db";

export type Stored = { key: string; stamp: string; rev: number; deleted: boolean; body: string | null };
export type Bubble = { id: string; name: string };
export type Change = { key: string; body: string | null; hash: string | null };

const SERVER = { id: SERVER_DEVICE, name: "mcp" };
const StoredRow = z.object({ key: z.string(), stamp: z.string(), rev: z.coerce.number(), deleted: z.boolean(), body: z.string().nullable() });
const BubbleName = z.object({ id: z.string(), name: z.string() });

export async function serverBubbles(sql: Db): Promise<Bubble[]> {
  const found = await rows(BubbleName, sql`select id, name from bubbles where deleted_at is null order by name, id`);
  const others = found.filter(b => b.id !== MISC_ID);
  return [{ id: MISC_ID, name: MISC_NAME }, ...others];
}

export async function resolveBubble(sql: Db, given: string | null): Promise<Result<Bubble, string>> {
  const wanted = (given ?? "").trim();
  if (wanted === "" || wanted === MISC_ID || wanted.toLowerCase() === MISC_NAME) return ok({ id: MISC_ID, name: MISC_NAME });
  const all = await serverBubbles(sql);
  if (SCOPE.test(wanted)) {
    const byId = all.find(b => b.id === wanted);
    return byId === undefined ? fail(`no bubble ${wanted}; the bubbles tool lists them`) : ok(byId);
  }
  const named = all.filter(b => b.name.toLowerCase() === wanted.toLowerCase());
  const [first] = named;
  if (named.length > 1) return fail(`${named.length} bubbles are named ${wanted}; pass its id: ${named.map(b => b.id).join(", ")}`);
  return first === undefined ? fail(`no bubble ${wanted}; the bubbles tool lists them`) : ok(first);
}

export async function readItems(sql: Db | Tx, bubble: string, prefix: string): Promise<Stored[]> {
  return rows(StoredRow, sql`select key, stamp, rev, deleted, body from items where bubble_id = ${bubble} and left(key, ${prefix.length}) = ${prefix} order by key`);
}

export async function readItem(sql: Db, bubble: string, key: string): Promise<Stored | null> {
  const [found] = await rows(StoredRow, sql`select key, stamp, rev, deleted, body from items where bubble_id = ${bubble} and key = ${key} and not deleted`);
  return found ?? null;
}

export type PageRow = { id: string; title: string; summary: string; createdAt: string; bytes: number };

export async function pageRows(sql: Db, bubble: string): Promise<PageRow[]> {
  const found = await rows(z.object({ key: z.string(), title: z.string().nullable(), summary: z.string().nullable(), created: z.string().nullable(), bytes: z.coerce.number().nullable() }),
    sql`select key, (body::jsonb)->>'title' as title, (body::jsonb)->>'summary' as summary, (body::jsonb)->>'createdAt' as created,
      octet_length((body::jsonb)->>'content') as bytes from items where bubble_id = ${bubble} and left(key, 5) = 'page:' and not deleted`);
  return found.map(row => ({ id: row.key.slice(5), title: row.title ?? "", summary: row.summary ?? "", createdAt: row.created ?? "", bytes: row.bytes ?? 0 }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const nameItem = (now: number): Item => {
  const body = JSON.stringify(MISC_NAME);
  return { key: "meta:name", stamp: editStamp(now, SERVER_DEVICE, null), deleted: false, hash: hashText(body), body };
};

function stamped(planned: readonly Change[], current: readonly Stored[], now: number): Item[] {
  const byKey = new Map(current.map(item => [item.key, item]));
  return planned.map(change => ({
    key: change.key, stamp: editStamp(now, SERVER_DEVICE, byKey.get(change.key)?.stamp ?? null), deleted: change.body === null,
    hash: change.body === null ? "" : change.hash ?? hashText(change.body), body: change.body,
  }));
}

export async function writeItems(sql: Db, bubble: Bubble, prefix: string, plan: (current: readonly Stored[]) => Result<Change[], string>): Promise<Result<number, string>> {
  return sql.begin(async (tx): Promise<Result<number, string>> => {
    if (bubble.id === MISC_ID) await tx`insert into bubbles (id, name) values (${MISC_ID}, ${MISC_NAME}) on conflict (id) do nothing`;
    const [head] = await rows(z.object({ name: z.string(), rev: z.coerce.number(), deleted: z.boolean() }),
      tx`select name, rev, deleted_at is not null as deleted from bubbles where id = ${bubble.id} for update`);
    if (head === undefined || head.deleted) return fail(`${bubble.name} was deleted`);
    const current = await readItems(tx, bubble.id, prefix);
    const planned = plan(current);
    if (!planned.ok) return planned;
    const now = Date.now(), changes = stamped(planned.data, current, now);
    if (bubble.id === MISC_ID && (await readItems(tx, MISC_ID, "meta:name")).length === 0) changes.push(nameItem(now));
    const written = await writeChanges(tx, bubble.id, SERVER, head, changes);
    if (written.rejected.length > 0) throw new Error(`refused ${written.rejected.join(", ")}`);
    await tx`update bubbles set rev = ${written.rev}, name = ${written.name} where id = ${bubble.id}`;
    return ok(written.rev);
  }).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
}

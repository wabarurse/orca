import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runBubbleSync, runSync } from "../src/cli/sync";
import { loadConfig, ok, parseJson, paths, saveConfig } from "../src/config";
import { beginBubbleDelete } from "../src/core/bubble-delete";
import { adoptBubble, createBubble, ensureBubble, joinBubble, memoryNodes, mergeBubbles, miscBubble, readBubble, setBubblePlugin } from "../src/core/bubbles";
import { writeNode } from "../src/core/bubbles/nodes";
import { createConversation, markDeleting } from "../src/core/conversations";
import { pluginHash } from "../src/core/plugins/loader";
import { autoSync } from "../src/core/sync/auto";
import { recordBubbleDeletion } from "../src/core/sync/bubble-deletions";
import { pendingBubbleDeletions, readSettings, setup } from "../src/core/sync/client";
import { BubbleRow, bundleHash, MISC_ID, PluginDeletion, PluginRow, PutPluginReply } from "../src/core/sync/items";
import type { BlobStore } from "./blobs";
import { migrate } from "./db";
import { handler } from "./main";

const SIX = ["tasks", "images", "tmux", "questions", "coding-rules", "claude-artifacts"];
const stored = new Map<string, Uint8Array>();
const blobs: BlobStore = {
  put: async (sha256, body) => { const bytes = await new Response(body).bytes(); stored.set(sha256, bytes); return ok({ object: sha256, size: bytes.byteLength }); },
  stream: object => new Blob([new Uint8Array(stored.get(object) ?? new Uint8Array())]).stream(),
  remove: async object => { stored.delete(object); },
};

let pg: PGlite, socket: PGLiteSocketServer, sql: SQL, server: ReturnType<typeof Bun.serve>, url = "";
let mode: "current" | "old" | "down" = "current";
const previous = process.env.ORCA_HOME, homes: string[] = [];

const NEW_ROUTES = /^(?:GET \/v1\/plugins\/deleted|DELETE \/v1\/plugins\/[^/]+)$/;

beforeAll(async () => {
  pg = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pg, port: 0, host: "127.0.0.1" });
  await socket.start();
  sql = new SQL({ url: `postgres://postgres@127.0.0.1:${Number(socket.getServerConn().split(":").at(-1))}/postgres`, max: 1 });
  await migrate(sql);
  let handle = handler(sql, blobs, 1024 * 1024), served = 0;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    if (mode === "down") return new Response("gateway", { status: 502 });
    if (mode === "old" && NEW_ROUTES.test(`${req.method} ${new URL(req.url).pathname}`)) return Response.json({ error: "no such route" }, { status: 404 });
    if (served++ % 200 === 0) handle = handler(sql, blobs, 1024 * 1024);
    return handle(req, `100.64.0.${homes.length}`);
  } });
  url = `http://127.0.0.1:${server.port}`;
});

beforeEach(async () => {
  mode = "current";
  await sql`truncate plugins, plugin_versions, plugin_deletions, items, bubbles, blobs cascade`;
  stored.clear();
});

afterAll(async () => {
  await server.stop(true);
  await sql.close();
  await socket.stop();
  await pg.close();
  if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
  for (const home of homes) await rm(home, { recursive: true, force: true });
});

type Ran = { code: number; text: string; asked: string[] };
type Device = {
  use: () => void; sync: (answer: boolean, ...args: string[]) => Promise<Ran>; quiet: (...args: string[]) => Promise<Ran>; auto: () => Promise<string>;
  install: (name: string, code: string) => Promise<void>; edit: (name: string, code: string, at: Date) => Promise<void>; uninstall: (name: string, at?: Date) => Promise<void>; bubble: (...args: string[]) => Promise<Ran>;
};

async function approve(name: string): Promise<void> {
  const { approved } = await loadConfig();
  await saveConfig({ approved: [...approved.filter(pin => !pin.startsWith(`${name}@`)), `${name}@${await pluginHash(join(paths.plugins, name))}`] });
}

async function writePlugin(name: string, code: string): Promise<void> {
  const dir = join(paths.plugins, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0", description: name }));
  await writeFile(join(dir, "notes.txt"), code);
}

async function device(name: string): Promise<Device> {
  const home = await mkdtemp(join(tmpdir(), `orca-deletions-${name}-`));
  homes.push(home);
  const use = (): void => { process.env.ORCA_HOME = home; };
  use();
  const registered = await setup(url, name, false);
  if (!registered.ok) throw new Error(registered.error.message);
  const run = async (command: (out: (text: string) => void, ask: (question: string) => Promise<boolean>) => Promise<number>, answer: boolean): Promise<Ran> => {
    use();
    const asked: string[] = [];
    let text = "";
    const code = await command(part => { text += part; }, async question => { asked.push(question); return answer; });
    return { code, text, asked };
  };
  return {
    use,
    sync: (answer, ...args) => run((out, ask) => runSync(args, out, out, ask, true, null), answer),
    quiet: (...args) => run((out, ask) => runSync(args, out, out, ask, false, null), false),
    bubble: (...args) => run(out => runBubbleSync(["remove", ...args], out, out, async () => ok("")), false),
    auto: async () => {
      use();
      const chat = await createConversation(home, "auto");
      let text = "";
      await autoSync(chat.id, part => { text += part; })();
      return text;
    },
    install: async (plugin, code) => { use(); await writePlugin(plugin, code); await approve(plugin); },
    edit: async (plugin, code, at) => {
      use();
      const file = join(paths.plugins, plugin, "notes.txt");
      await writeFile(file, code);
      for (const path of [file, join(paths.plugins, plugin, "plugin.json")]) await utimes(path, at, at);
      await approve(plugin);
    },
    uninstall: async (plugin, at) => { use(); await rm(join(paths.plugins, plugin), { recursive: true }); if (at !== undefined) await utimes(paths.plugins, at, at); },
  };
}

const live = async (): Promise<string[]> => z.array(z.object({ name: z.string() })).parse(await sql`select name from plugins order by name`).map(row => row.name);
const bubblesOn = async (): Promise<string[]> => z.array(z.object({ id: z.string() })).parse(await sql`select id from bubbles where deleted_at is null and id not in ('user', ${MISC_ID}) order by id`).map(row => row.id);
const entriesOn = async (id: string): Promise<number> => z.array(z.object({ n: z.coerce.number() })).parse(await sql`select count(*) as n from items where bubble_id = ${id} and key like 'mem:%' and not deleted`)[0]?.n ?? 0;
const installed = async (): Promise<string[]> => (await readdir(paths.plugins)).filter(name => !name.startsWith(".")).sort();
const plugin = (name: string): Promise<string> => Bun.file(join(paths.plugins, name, "notes.txt")).text();
const minutes = (n: number): Date => new Date(Date.now() + n * 60_000);

async function shared(...names: string[]): Promise<{ mac: Device; vm: Device }> {
  const mac = await device("mac");
  for (const name of names) await mac.install(name, `${name} v1`);
  expect((await mac.sync(true)).code).toBe(0);
  const vm = await device("vm");
  expect((await vm.sync(true)).code).toBe(0);
  expect(await installed()).toEqual([...names].sort());
  return { mac, vm };
}

describe("a deleted plugin is deleted on the server and asked about on other devices", () => {
  test("six plugins gone since an older orca wrote plugins.json leave the server after one yes, a new device never gets them, and a device that has them removes them after a yes", async () => {
    const { mac, vm } = await shared(...SIX, "rex");
    mac.use();
    const file = join(paths.root, "sync", "plugins.json"), raw = parseJson(await Bun.file(file).text());
    const old = z.record(z.string(), z.object({ hash: z.string(), stamp: z.string() })).parse(raw.ok ? raw.data : null);
    await writeFile(file, JSON.stringify(old));
    await saveConfig({ plugins: ["rex", "tasks"], runner: "tmux" });
    await adoptBubble("bubble-0000aaaa", "work");
    await setBubblePlugin("bubble-0000aaaa", ["tasks", "rex"], "on");
    for (const name of SIX) await mac.uninstall(name);

    const no = await mac.sync(false);
    expect(no.asked).toEqual(["Delete all 6 on the sync server too?"]);
    expect(await live()).toEqual([...SIX, "rex"].sort());
    expect(await mac.auto()).toContain("waiting for orca sync to ask before deleting them everywhere");
    expect((await mac.quiet()).code).toBe(3);
    expect(await live()).toHaveLength(7);

    const yes = await mac.sync(true);
    expect(yes.code).toBe(0);
    expect(await live()).toEqual(["rex"]);
    const config = await loadConfig();
    expect([config.plugins, config.runner, config.approved.length]).toEqual([["rex"], "plain", 1]);
    expect((await readBubble("bubble-0000aaaa"))?.plugins).toEqual({ on: ["rex"], off: [] });
    expect((await mac.sync(true)).asked).toEqual([]);

    const fresh = await device("fresh");
    await fresh.sync(true);
    expect(await installed()).toEqual(["rex"]);

    vm.use();
    const data = join(paths.bubbleData("bubble-0000aaaa"), "tasks");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "board.json"), "{}");
    const pending = await vm.quiet();
    expect([pending.code, await installed()]).toEqual([3, [...SIX, "rex"].sort()]);
    expect(await vm.auto()).toContain("waiting for orca sync to ask before removing them here");
    expect(await installed()).toHaveLength(7);
    const removed = await vm.sync(true);
    expect([removed.code, removed.asked.length, await installed()]).toEqual([0, 1, ["rex"]]);
    expect(removed.asked[0]).toContain("Remove ");
    expect((await loadConfig()).approved.map(pin => pin.split("@")[0])).toEqual(["rex"]);
    expect(existsSync(join(data, "board.json"))).toBe(true);
    expect((await vm.sync(true)).asked).toEqual([]);
    expect(await live()).toEqual(["rex"]);
  }, 30_000);

  test("--yes removes without asking; one or two missing plugins are deleted by a plain sync", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    const sent = await mac.quiet();
    expect([sent.code, sent.asked, await live()]).toEqual([0, [], ["rex"]]);
    expect(sent.text).toContain("plugins deleted on the server: tasks");
    expect((await vm.quiet("--yes")).code).toBe(0);
    expect(await installed()).toEqual(["rex"]);
  });

  test("a declined removal keeps the plugin here, uploads nothing even after an edit and is not asked again; sync plugins on shares it again", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.sync(true);
    const no = await vm.sync(false);
    expect([no.code, no.asked.length]).toEqual([0, 1]);
    expect(no.text).toContain("Kept tasks on this device only");
    await vm.edit("tasks", "my own", minutes(1));
    for (let n = 0; n < 2; n++) expect((await vm.sync(true)).asked).toEqual([]);
    expect([await live(), await plugin("tasks")]).toEqual([["rex"], "my own"]);

    await vm.sync(true, "plugins", "on", "tasks");
    await vm.sync(true);
    expect(await live()).toEqual(["rex", "tasks"]);
    await mac.sync(true);
    expect(await plugin("tasks")).toBe("my own");
  });

  test("a plugin reinstalled after its deletion comes back on every device, also when it is the same version", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.sync(true);
    await vm.sync(true);
    await mac.install("tasks", "tasks v1");
    await mac.sync(true);
    expect(await live()).toEqual(["rex", "tasks"]);
    const back = await vm.sync(true);
    expect(back.text).toContain("installed tasks");
    expect(await installed()).toEqual(["rex", "tasks"]);
    await vm.uninstall("tasks");
    await vm.sync(true);
    expect(await live()).toEqual(["rex"]);
  });

  test("a copy edited before the deletion is named as changed and backed up; one edited after it wins and comes back", async () => {
    const { mac, vm } = await shared("tasks", "rex", "images");
    await vm.edit("tasks", "older edit", minutes(-60));
    await vm.edit("images", "newer edit", minutes(60));
    await mac.uninstall("tasks");
    await mac.uninstall("images");
    await mac.sync(true);
    expect(await live()).toEqual(["rex"]);
    const asked = await vm.sync(true);
    expect(asked.text).toContain("changed here since its last sync");
    expect(asked.asked).toHaveLength(1);
    expect(await installed()).toEqual(["images", "rex"]);
    const [backup = ""] = await readdir(join(paths.root, "sync", "backups", "plugins"));
    expect(await Bun.file(join(paths.root, "sync", "backups", "plugins", backup, "notes.txt")).text()).toBe("older edit");
    expect(await live()).toEqual(["images", "rex"]);
    await mac.sync(true);
    expect(await plugin("images")).toBe("newer edit");
  });

  test("a change another device synced after the deletion beats it, an earlier one does not", async () => {
    const { mac, vm } = await shared("tasks", "images", "rex");
    await mac.uninstall("tasks", minutes(-60));
    await vm.edit("tasks", "v2", new Date());
    await vm.sync(true);
    const won = await mac.sync(true);
    expect(won.text).toMatch(/vm\S* changed it later/);
    expect(await plugin("tasks")).toBe("v2");
    await vm.edit("images", "v2", new Date());
    await vm.sync(true);
    await mac.uninstall("images", minutes(1));
    await Bun.sleep(5);
    await mac.sync(true);
    expect(await live()).toEqual(["rex", "tasks"]);
  });
});

describe("what never counts as a plugin deletion", () => {
  const cases: { name: string; change: (mac: Device) => Promise<void>; says: string | null }[] = [
    { name: "a missing plugins folder", says: "is missing or unreadable", change: async () => { await rename(paths.plugins, `${paths.plugins}-away`); } },
    { name: "a plugins folder that is not readable as a folder", says: "is missing or unreadable", change: async () => { await rename(paths.plugins, `${paths.plugins}-away`); await writeFile(paths.plugins, ""); } },
    { name: "an empty plugins folder in a restored home", says: "Kept on the server", change: async () => { await rm(paths.plugins, { recursive: true }); await mkdir(paths.plugins); } },
    { name: "a fresh home without sync state", says: null, change: async () => { await rm(join(paths.root, "sync"), { recursive: true }); await rm(join(paths.plugins, "tasks"), { recursive: true }); } },
    { name: "a plugin with sync turned off before its folder went", says: null, change: async mac => { await mac.sync(false, "plugins", "off", "tasks"); await mac.uninstall("tasks"); } },
    { name: "a plugin that is being replaced by an install", says: null, change: async () => { await mkdir(join(paths.plugins, ".install-x")); await rename(join(paths.plugins, "tasks"), join(paths.plugins, ".install-x", "tasks")); } },
    { name: "a link to a folder that is away", says: null, change: async mac => { await mac.uninstall("tasks"); await symlink("/nonexistent/tasks", join(paths.plugins, "tasks")); } },
    { name: "a plugin folder emptied of files", says: null, change: async () => { for (const file of ["plugin.json", "notes.txt"]) await rm(join(paths.plugins, "tasks", file)); } },
  ];
  for (const c of cases) test(c.name, async () => {
    const { mac } = await shared("tasks", "rex");
    mac.use();
    await c.change(mac);
    const ran = await mac.sync(false);
    if (c.says !== null) expect(ran.text).toContain(c.says);
    await mac.auto();
    await mac.auto();
    expect(await live()).toEqual(["rex", "tasks"]);
  });

  test("a pulled plugin the user declined, or whose install failed, is offered again and stays on the server", async () => {
    const mac = await device("mac");
    await mac.install("tasks", "v1");
    await mac.install("rex", "v1");
    await mac.sync(true);
    const vm = await device("vm");
    await vm.install("own", "v1");
    expect((await vm.sync(false)).code).toBe(1);
    await rm(join(paths.root, "sync", "plugins"), { recursive: true, force: true });
    expect((await vm.sync(false)).asked).toHaveLength(1);
    expect(await live()).toEqual(["own", "rex", "tasks"]);
  });

  test("sync turned back on for a plugin removed meanwhile offers it again instead of deleting it", async () => {
    const { mac } = await shared("tasks", "rex");
    await mac.sync(false, "plugins", "off", "tasks");
    await mac.uninstall("tasks");
    await mac.sync(true);
    await mac.sync(true, "plugins", "on", "tasks");
    await mac.sync(true);
    expect([await live(), await installed()]).toEqual([["rex", "tasks"], ["rex", "tasks"]]);
  });

  test("auto-sync sends a single deletion only when an earlier sync had already seen it missing", async () => {
    const { mac } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.auto();
    expect(await live()).toEqual(["rex", "tasks"]);
    expect(await mac.auto()).toContain("plugins deleted on the server: tasks");
    expect(await live()).toEqual(["rex"]);
  });
});

describe("old and new versions together", () => {
  const asOldClient = async (home: Device, method: string, path: string, body: unknown): Promise<unknown> => {
    home.use();
    const token = (await readSettings())?.token ?? "";
    const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body === null ? null : JSON.stringify(body) });
    return res.json();
  };

  test("an old server: a new client says it needs updating, syncs the rest, and the deletion goes through after the update", async () => {
    const { mac } = await shared("tasks", "rex");
    mode = "old";
    await mac.uninstall("tasks");
    await mac.install("rex", "rex v2");
    const old = await mac.sync(true);
    expect(old.code).toBe(0);
    expect(old.text).toContain("the sync server is too old to delete plugins (tasks): redeploy it");
    expect(old.text).toContain("plugins uploaded: rex");
    expect([await live(), await installed()]).toEqual([["rex", "tasks"], ["rex"]]);
    mode = "current";
    await mac.sync(true);
    expect(await live()).toEqual(["rex"]);
  });

  test("an old client never sees a deleted plugin and its upload cannot bring one back; its copy is asked about once it is updated", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.sync(true);
    const rows = z.array(PluginRow).parse(await asOldClient(vm, "GET", "/v1/plugins", null));
    expect(rows.map(row => row.name)).toEqual(["rex"]);
    const [deletion] = z.array(PluginDeletion).parse(await asOldClient(vm, "GET", "/v1/plugins/deleted", null));
    const settings = await readSettings(), stamp = `${Date.now() + 1000}:000000:${settings?.device ?? ""}`;
    const sha256 = createHash("sha256").update("x").digest("hex"), files = [{ path: "a.txt", sha256, size: 1, mode: 0o644 }];
    const put = PutPluginReply.parse(await asOldClient(vm, "PUT", `/v1/plugins/tasks/${bundleHash(files)}`, { stamp, files }));
    expect([deletion?.name, put.result, await live()]).toEqual(["tasks", "older", ["rex"]]);
    expect((await vm.sync(true)).asked).toHaveLength(1);
    expect(await installed()).toEqual(["rex"]);
  });
});

async function talk(id: string, node: string, fact: string): Promise<void> {
  expect((await writeNode(id, { node: `decisions/${node}`, title: "x", summary: "x", keywords: [], add: [{ text: fact, sources: [] }], retire: [], revision: null }, "worker")).ok).toBe(true);
}

async function sharedBubble(): Promise<{ mac: Device; vm: Device; id: string }> {
  const mac = await device("mac"), id = `bubble-${crypto.randomUUID().slice(0, 8)}`;
  await adoptBubble(id, "work");
  await talk(id, "x", "a fact");
  await mac.sync(true);
  const vm = await device("vm");
  await vm.sync(true);
  expect((await readBubble(id))?.name).toBe("work");
  return { mac, vm, id };
}

async function deleteOnPage(id: string): Promise<string | null> {
  const begun = await beginBubbleDelete(id, []);
  if (!begun.ok || begun.data.kind !== "started") throw new Error("not started");
  const done = await begun.data.finish();
  return done.ok ? done.data.warning : done.error;
}

describe("a deleted bubble is deleted everywhere, whichever way it was deleted", () => {
  const ways: { name: string; remove: (mac: Device, id: string) => Promise<unknown>; onServer: boolean }[] = [
    { name: "d on the page", remove: (mac, id) => { mac.use(); return deleteOnPage(id); }, onServer: false },
    { name: "orca bubble remove", remove: (mac, id) => mac.bubble(id), onServer: false },
    { name: "orca bubble remove --everywhere", remove: (mac, id) => mac.bubble(id, "--everywhere"), onServer: false },
    { name: "orca bubble remove --here", remove: (mac, id) => mac.bubble(id, "--here"), onServer: true },
  ];
  for (const way of ways) for (const offline of [false, true]) test(`${way.name}${offline ? ", made while the server is down" : ""}`, async () => {
    const { mac, vm, id } = await sharedBubble();
    if (offline) mode = "down";
    await way.remove(mac, id);
    expect(await readBubble(id)).toBeNull();
    if (offline) { expect((await mac.sync(true)).code).toBe(1); mode = "current"; }
    await mac.sync(true);
    expect(await bubblesOn()).toEqual(way.onServer ? [id] : []);
    expect(await pendingBubbleDeletions()).toEqual({});
    expect(await readBubble(id)).toBeNull();
    vm.use();
    await mkdir(join(paths.bubbleData(id), "notes"), { recursive: true });
    await writeFile(join(paths.bubbleData(id), "notes", "n.json"), "{}");
    await vm.sync(true);
    expect(await readBubble(id) === null).toBe(!way.onServer);
    expect(existsSync(join(paths.bubbleData(id), "notes", "n.json"))).toBe(true);
    if (way.onServer) expect(await entriesOn(id)).toBe(2);
  });

  test("a deletion that stopped before the folder went is finished by the next sync, or dropped when a chat joined meanwhile", async () => {
    const { mac, id } = await sharedBubble();
    mac.use();
    const chat = await createConversation(paths.root, "busy");
    await joinBubble(chat.id, id);
    await recordBubbleDeletion(id, "work");
    expect((await mac.sync(true)).text).toContain("was not deleted");
    expect([await bubblesOn(), (await readBubble(id))?.name]).toEqual([[id], "work"]);
    await markDeleting(chat.id);
    await rm(join(paths.root, "conversations", chat.id), { recursive: true });
    await recordBubbleDeletion(id, "work");
    expect(await mac.auto()).toContain("work: deleted");
    expect([await bubblesOn(), await readBubble(id)]).toEqual([[], null]);
  });

  test("a device whose chats use the bubble keeps it, says why, never sends it back, and drops it after its last chat", async () => {
    const { mac, vm, id } = await sharedBubble();
    vm.use();
    const chat = await createConversation(paths.root, "mine");
    await joinBubble(chat.id, id);
    await mac.bubble(id);
    const told = await vm.sync(true);
    expect(told.text).toContain("deleted on another device, but chats here still use it");
    expect(told.text).toContain(chat.id);
    await talk(id, "y", "written after the deletion");
    let log = "";
    const auto = autoSync(chat.id, text => { log += text; });
    await auto();
    expect(log).toContain("chats here still use it");
    await vm.sync(true);
    expect([await bubblesOn(), (await memoryNodes(id)).length]).toEqual([[], 2]);
    await rm(join(paths.root, "conversations", chat.id), { recursive: true });
    await vm.sync(true);
    expect(await readBubble(id)).toBeNull();
  });

  test("a bubble with sync off is removed here only; misc is refused by every way", async () => {
    const { mac, id } = await sharedBubble();
    mac.use();
    await mac.sync(true, "off", id);
    await mac.bubble(id);
    await mac.sync(true);
    expect(await bubblesOn()).toEqual([id]);
    await miscBubble();
    for (const flags of [[], ["--here"], ["--everywhere"]]) expect((await mac.bubble(MISC_ID, ...flags)).code).toBe(1);
    expect((await beginBubbleDelete(MISC_ID, [])).ok).toBe(false);
    expect((await readBubble(MISC_ID))?.name).toBe("misc");
  });

  test("moving a chat and merging a bubble delete nothing on the server", async () => {
    const { mac, vm, id } = await sharedBubble();
    mac.use();
    const chat = await createConversation(paths.root, "mover");
    await joinBubble(chat.id, id);
    const target = await createBubble(chat.id, "target");
    if (!target.ok) throw new Error(target.error);
    await mac.sync(true);
    expect((await mergeBubbles(id, target.data.id, { dryRun: false, force: false, now: new Date().toISOString() })).ok).toBe(true);
    await mac.sync(true);
    expect(await bubblesOn()).toEqual([id, target.data.id].sort());
    expect([await entriesOn(id), await entriesOn(target.data.id)]).toEqual([2, 2]);
    await vm.sync(true);
    expect((await memoryNodes(target.data.id)).length).toBe(1);
  });

  test("a bubble folder that vanished under a chat is pulled again, not emptied on the server", async () => {
    const { mac, id } = await sharedBubble();
    mac.use();
    const chat = await createConversation(paths.root, "still here");
    await joinBubble(chat.id, id);
    await rm(paths.bubble(id), { recursive: true });
    expect((await ensureBubble(chat.id)).ok).toBe(true);
    await mac.sync(true);
    expect([await entriesOn(id), (await memoryNodes(id)).length]).toEqual([2, 1]);
    await rm(paths.bubble(MISC_ID), { recursive: true });
    await mac.sync(true);
    const rows = z.array(BubbleRow).parse(await (await fetch(`${url}/v1/bubbles`, { headers: { authorization: `Bearer ${(await readSettings())?.token ?? ""}` } })).json());
    expect(rows.every(row => !row.deleted)).toBe(true);
  });

  test("a deletion still waiting for the server is cancelled by sync on", async () => {
    const { mac, id } = await sharedBubble();
    mode = "down";
    await mac.bubble(id);
    expect(Object.keys(await pendingBubbleDeletions())).toEqual([id]);
    mode = "current";
    await mac.sync(true, "on", id);
    expect(await pendingBubbleDeletions()).toEqual({});
    await mac.sync(true);
    expect([await bubblesOn(), (await readBubble(id))?.name]).toEqual([[id], "work"]);
  });
});

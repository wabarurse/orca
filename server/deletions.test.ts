import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runBubbleSync, runSync } from "../src/cli/sync";
import { loadConfig, ok, parseJson, paths, saveConfig } from "../src/config";
import { beginBubbleDelete } from "../src/core/bubble-delete";
import { adoptBubble, createBubble, ensureBubble, joinBubble, memoryNodes, mergeBubbles, miscBubble, readBubble, setBubblePlugin } from "../src/core/bubbles";
import { writeNode } from "../src/core/bubbles/nodes";
import { applyPlan, scanStorage } from "../src/core/clean";
import { createConversation } from "../src/core/conversations";
import { enabledNames } from "../src/core/plugins/enable";
import { pluginHash } from "../src/core/plugins/loader";
import { autoSync } from "../src/core/sync/auto";
import { readManifest, readSettings, recordedRemovals, setup } from "../src/core/sync/client";
import { BubbleRow, bundleHash, MISC_ID, PluginDeletion, PluginRow, PutPluginReply } from "../src/core/sync/items";
import type { BlobStore } from "./blobs";
import { cleanup, listBubbles, migrate, register, syncBubble } from "./db";
import { handler } from "./main";

const SIX = ["tasks", "images", "tmux", "questions", "coding-rules", "claude-artifacts"];
const stored = new Map<string, Uint8Array>();
const blobs: BlobStore = {
  put: async (sha256, body) => { const bytes = await new Response(body).bytes(); stored.set(sha256, bytes); return ok({ object: sha256, size: bytes.byteLength }); },
  stream: object => new Blob([new Uint8Array(stored.get(object) ?? new Uint8Array())]).stream(),
  remove: async object => { stored.delete(object); },
};

let pg: PGlite, socket: PGLiteSocketServer, sql: SQL, server: ReturnType<typeof Bun.serve>, url = "";
let mode: "current" | "old" | "proxy" | "down" = "current";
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
    const added = NEW_ROUTES.test(`${req.method} ${new URL(req.url).pathname}`);
    if (mode === "old" && added) return Response.json({ error: "no such route" }, { status: 404 });
    if (mode === "old" && new URL(req.url).pathname === "/v1/bubbles") {
      const rows = z.array(BubbleRow).parse(await (await handle(req, "100.64.0.9")).json());
      return Response.json(rows.map(({ id, name, rev, deleted }) => ({ id, name, rev, deleted })));
    }
    if (mode === "proxy" && added) return new Response("<h1>not found</h1>", { status: 404 });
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
  install: (name: string, code: string) => Promise<void>; edit: (name: string, code: string, at: Date) => Promise<void>; uninstall: (name: string) => Promise<void>; bubble: (...args: string[]) => Promise<Ran>;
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
      await rm(paths.conversation(chat.id), { recursive: true });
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
    uninstall: async plugin => { use(); await rm(join(paths.plugins, plugin), { recursive: true }); },
  };
}

const live = async (): Promise<string[]> => z.array(z.object({ name: z.string() })).parse(await sql`select name from plugins order by name`).map(row => row.name);
const bubblesOn = async (): Promise<string[]> => z.array(z.object({ id: z.string() })).parse(await sql`select id from bubbles where deleted_at is null and id not in ('user', ${MISC_ID}) order by id`).map(row => row.id);
const entriesOn = async (id: string): Promise<number> => z.array(z.object({ n: z.coerce.number() })).parse(await sql`select count(*) as n from items where bubble_id = ${id} and key like 'mem:%' and not deleted`)[0]?.n ?? 0;
const installed = async (): Promise<string[]> => (await readdir(paths.plugins)).filter(name => !name.startsWith(".")).sort();
const plugin = (name: string): Promise<string> => Bun.file(join(paths.plugins, name, "notes.txt")).text();
const minutes = (n: number): Date => new Date(Date.now() + n * 60_000);
const pluginCopies = async (): Promise<string[]> => Promise.all((await readdir(join(paths.root, "sync", "backups", "plugins")).catch((): string[] => [])).map(name => Bun.file(join(paths.root, "sync", "backups", "plugins", name, "notes.txt")).text()));

async function anHourAgo(): Promise<void> {
  const file = join(paths.root, "sync", "missing.json"), raw = parseJson(await Bun.file(file).text());
  const seen = z.record(z.string(), z.number()).parse(raw.ok ? raw.data : null);
  await writeFile(file, JSON.stringify(Object.fromEntries(Object.entries(seen).map(([name, at]) => [name, at - 3_600_000]))));
}

async function blockBackups(kind: "plugins" | "bubbles"): Promise<() => Promise<void>> {
  const folder = join(paths.root, "sync", "backups", kind), away = `${folder}-away`;
  await mkdir(folder, { recursive: true });
  await rename(folder, away);
  await writeFile(folder, "in the way");
  return async () => { await rm(folder); await rename(away, folder); };
}

async function shared(...names: string[]): Promise<{ mac: Device; vm: Device }> {
  const mac = await device("mac");
  for (const name of names) await mac.install(name, `${name} v1`);
  expect((await mac.sync(true)).code).toBe(0);
  const vm = await device("vm");
  expect((await vm.sync(true)).code).toBe(0);
  expect(await installed()).toEqual([...names].sort());
  return { mac, vm };
}

describe("a plugin deleted on one device goes from the server and the other devices, without a question", () => {
  test("six plugins gone since an older orca wrote plugins.json: the next sync deletes them, a new device never gets them, another device keeps a copy and its plugin data", async () => {
    const { mac, vm } = await shared(...SIX, "rex");
    mac.use();
    const file = join(paths.root, "sync", "plugins.json"), raw = parseJson(await Bun.file(file).text());
    const old = z.record(z.string(), z.object({ hash: z.string(), stamp: z.string() })).parse(raw.ok ? raw.data : null);
    await writeFile(file, JSON.stringify(old));
    await saveConfig({ plugins: ["rex", "tasks"], runner: "tmux" });
    for (const name of SIX) await mac.uninstall(name);

    const sent = await mac.quiet();
    expect([sent.code, sent.asked, await live()]).toEqual([0, [], ["rex"]]);
    for (const name of SIX) expect(/plugins deleted on the server: (.*)/.exec(sent.text)?.[1]).toContain(name);
    expect(sent.text).toContain("tmux was the runner here; agents now start with the plain runner");
    const config = await loadConfig();
    expect([config.runner, config.approved.length]).toEqual(["plain", 1]);
    expect((await mac.quiet()).text).not.toContain("deleted");

    const fresh = await device("fresh");
    await fresh.sync(true);
    expect(await installed()).toEqual(["rex"]);

    vm.use();
    const data = join(paths.bubbleData("bubble-0000aaaa"), "tasks");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "board.json"), "{}");
    const applied = await vm.quiet();
    expect([applied.code, applied.asked, await installed()]).toEqual([0, [], ["rex"]]);
    expect(applied.text.split(join(paths.root, "sync", "backups", "plugins")).length).toBe(2);
    expect((await pluginCopies()).sort()).toEqual(SIX.map(name => `${name} v1`).sort());
    expect((await loadConfig()).approved.map(pin => pin.split("@")[0])).toEqual(["rex"]);
    expect(existsSync(join(data, "board.json"))).toBe(true);
    await vm.quiet();
    expect(await live()).toEqual(["rex"]);
  }, 30_000);

  test("installing code from another device still asks, and --yes still approves it", async () => {
    const mac = await device("mac");
    await mac.install("tasks", "v1");
    await mac.sync(true);
    const vm = await device("vm");
    expect((await vm.quiet()).code).toBe(3);
    expect((await vm.sync(false)).asked).toHaveLength(1);
    expect((await vm.quiet("--yes")).code).toBe(0);
    expect(await installed()).toEqual(["tasks"]);
  });

  test("a reinstall comes back on every device with its switches as they were, also as the same version", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    mac.use();
    await adoptBubble("bubble-0000bbbb", "work");
    await setBubblePlugin("bubble-0000bbbb", ["tasks", "rex"], "on");
    await mac.sync(true);
    await vm.sync(true);
    await mac.uninstall("tasks");
    expect((await mac.sync(true)).text).not.toContain("switched on but not installed");
    await vm.sync(true);
    expect(await installed()).toEqual(["rex"]);
    await mac.install("tasks", "tasks v1");
    await mac.sync(true);
    expect(await live()).toEqual(["rex", "tasks"]);
    expect((await vm.sync(true)).text).toContain("installed tasks");
    for (const home of [mac, vm]) {
      home.use();
      expect([await installed(), [...(await readBubble("bubble-0000bbbb"))?.plugins.on ?? []].sort()]).toEqual([["rex", "tasks"], ["rex", "tasks"]]);
    }
  });

  test("the later write wins: an edit after the deletion brings the plugin back, one before it goes to the copy", async () => {
    const { mac, vm } = await shared("tasks", "rex", "images");
    await mac.uninstall("tasks");
    await mac.uninstall("images");
    await mac.sync(true);
    await vm.edit("tasks", "older edit", minutes(-60));
    await vm.edit("images", "newer edit", minutes(60));
    const applied = await vm.sync(true);
    expect([applied.asked, await installed(), await pluginCopies(), await live()]).toEqual([[], ["images", "rex"], ["older edit"], ["images", "rex"]]);
    await mac.sync(true);
    expect(await plugin("images")).toBe("newer edit");
  });

  test("a change another device synced after this one last saw the plugin beats its deletion, even if the plugins folder changed later; one it had seen does not", async () => {
    const { mac, vm } = await shared("tasks", "images", "rex");
    await mac.uninstall("tasks");
    await Bun.sleep(5);
    await vm.edit("tasks", "v2", new Date());
    await vm.edit("images", "v2", new Date());
    await vm.sync(true);
    await Bun.sleep(5);
    await mac.install("own", "v1");
    const won = await mac.sync(false);
    expect(won.text).toContain("tasks was deleted here, but it changed on another device after that, so it stays");
    expect(await live()).toEqual(["images", "own", "rex", "tasks"]);
    await mac.uninstall("images");
    await mac.sync(false);
    expect(await live()).toEqual(["own", "rex", "tasks"]);
  });

  test("a copy that cannot be saved keeps the plugin; a plugin this device never synced is left alone", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.sync(true);
    vm.use();
    const unblock = await blockBackups("plugins");
    expect((await vm.sync(true)).text).toContain("its copy could not be saved");
    expect(await installed()).toEqual(["rex", "tasks"]);
    await unblock();
    await vm.sync(true);
    expect(await installed()).toEqual(["rex"]);
    const own = await device("own");
    await own.install("tasks", "tasks v1");
    await own.sync(true);
    expect([await installed(), await live()]).toEqual([["rex", "tasks"], ["rex"]]);
  });

  test("a running chat loses a plugin deleted elsewhere the way a disabled one goes, with its switch kept for a reinstall", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    vm.use();
    await saveConfig({ plugins: ["rex", "tasks"] });
    const chat = await createConversation(paths.root, "running");
    expect(await enabledNames(chat.id)).toEqual(["rex", "tasks"]);
    await mac.uninstall("tasks");
    await mac.sync(true);
    await vm.sync(true);
    expect([await enabledNames(chat.id), (await loadConfig()).plugins]).toEqual([["rex"], ["rex", "tasks"]]);
    await vm.install("tasks", "tasks v1");
    expect(await enabledNames(chat.id)).toEqual(["rex", "tasks"]);
  });

  test("a device registered again can still delete a plugin it synced before", async () => {
    const { mac } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await rm(join(paths.root, "sync.json"));
    expect((await setup(url, "mac-again", false)).ok).toBe(true);
    await mac.sync(true);
    expect(await live()).toEqual(["rex"]);
  });

  test("auto-sync sends a missing plugin only after an hour, applies deletions with one line each, and leaves it to a manual sync when every plugin is gone", async () => {
    const { mac, vm } = await shared("tasks", "images", "rex");
    await mac.uninstall("tasks");
    await mac.auto();
    await mac.auto();
    expect(await live()).toEqual(["images", "rex", "tasks"]);
    await anHourAgo();
    expect(await mac.auto()).toContain("plugin tasks: deleted on the server");
    expect(await live()).toEqual(["images", "rex"]);
    const log = await vm.auto();
    expect(log.split("\n").filter(line => line.includes("tasks"))).toHaveLength(1);
    expect(await installed()).toEqual(["images", "rex"]);
    await mac.uninstall("images");
    await mac.uninstall("rex");
    await mac.auto();
    await anHourAgo();
    await mac.auto();
    expect(await live()).toEqual(["images", "rex"]);
    await mac.quiet();
    expect(await live()).toEqual([]);
  });
});

describe("what never counts as a plugin deletion", () => {
  const cases: { name: string; change: (mac: Device) => Promise<void> }[] = [
    { name: "a missing plugins folder", change: async () => { await rename(paths.plugins, `${paths.plugins}-away`); } },
    { name: "a plugins folder that is not readable as a folder", change: async () => { await rename(paths.plugins, `${paths.plugins}-away`); await writeFile(paths.plugins, ""); } },
    { name: "a fresh home without sync state", change: async () => { await rm(join(paths.root, "sync"), { recursive: true }); await rm(join(paths.plugins, "tasks"), { recursive: true }); } },
    { name: "a plugin with sync turned off before its folder went", change: async mac => { await mac.sync(false, "plugins", "off", "tasks"); await mac.uninstall("tasks"); } },
    { name: "a plugin that is being replaced by an install", change: async () => { await mkdir(join(paths.plugins, ".install-x")); await rename(join(paths.plugins, "tasks"), join(paths.plugins, ".install-x", "tasks")); } },
    { name: "a link to a folder that is away", change: async mac => { await mac.uninstall("tasks"); await symlink("/nonexistent/tasks", join(paths.plugins, "tasks")); } },
    { name: "a plugin folder emptied of files", change: async () => { for (const file of ["plugin.json", "notes.txt"]) await rm(join(paths.plugins, "tasks", file)); } },
  ];
  for (const c of cases) test(c.name, async () => {
    const { mac } = await shared("tasks", "rex");
    mac.use();
    await c.change(mac);
    await mac.sync(false);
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

async function backups(id: string): Promise<string[]> {
  const root = join(paths.root, "sync", "backups", "bubbles"), current = process.env.ORCA_HOME, facts: string[] = [];
  const copies = (await readdir(root).catch((): string[] => [])).filter(name => name.startsWith(id)).map(name => join(root, name));
  for (const copy of copies) {
    const home = await mkdtemp(join(tmpdir(), "orca-restored-"));
    homes.push(home);
    await mkdir(join(home, "bubbles"));
    await cp(copy, join(home, "bubbles", id), { recursive: true });
    process.env.ORCA_HOME = home;
    facts.push(...(await memoryNodes(id)).flatMap(node => node.entries.map(entry => entry.text)));
  }
  if (current !== undefined) process.env.ORCA_HOME = current;
  return facts.sort();
}

async function deleteOnPage(id: string): Promise<string | null> {
  const begun = await beginBubbleDelete(id, []);
  if (!begun.ok || begun.data.kind !== "started") throw new Error("not started");
  const done = await begun.data.finish();
  return done.ok ? done.data.warning : done.error;
}

describe("a bubble deleted here goes from the server and the other devices with the next sync", () => {
  const ways: { name: string; remove: (mac: Device, id: string) => Promise<unknown>; stays: boolean }[] = [
    { name: "d on the page", remove: (mac, id) => { mac.use(); return deleteOnPage(id); }, stays: false },
    { name: "orca bubble remove", remove: (mac, id) => mac.bubble(id), stays: false },
    { name: "a folder deleted by hand", remove: (mac, id) => { mac.use(); return rm(paths.bubble(id), { recursive: true }); }, stays: false },
    { name: "orca bubble remove --here", remove: (mac, id) => mac.bubble(id, "--here"), stays: true },
  ];
  for (const way of ways) test(way.name, async () => {
    const { mac, vm, id } = await sharedBubble();
    mode = "down";
    await way.remove(mac, id);
    expect([await readBubble(id), (await mac.sync(true)).code]).toEqual([null, 1]);
    mode = "current";
    expect(await bubblesOn()).toEqual([id]);
    const sent = await mac.sync(true);
    expect([sent.asked, await bubblesOn(), await recordedRemovals(), await readBubble(id)]).toEqual([[], way.stays ? [id] : [], {}, null]);
    if (!way.stays) expect(sent.text).toMatch(/work +deleted on the server/);
    if (way.name !== "a folder deleted by hand") expect(await backups(id)).toEqual(["a fact"]);
    vm.use();
    await mkdir(join(paths.bubbleData(id), "notes"), { recursive: true });
    await writeFile(join(paths.bubbleData(id), "notes", "n.json"), "{}");
    await vm.sync(true);
    expect([await readBubble(id) === null, await backups(id)]).toEqual(way.stays ? [false, []] : [true, ["a fact"]]);
    expect(existsSync(join(paths.bubbleData(id), "notes", "n.json"))).toBe(true);
    await vm.sync(true);
    await mac.sync(true);
    expect(await bubblesOn()).toEqual(way.stays ? [id] : []);
  });

  test("auto-sync sends a removal right away, a folder that is just gone only after an hour, and never when every synced bubble is gone", async () => {
    const { mac, id } = await sharedBubble();
    const others = ["bubble-0000dd01", "bubble-0000dd02"];
    mac.use();
    for (const other of others) await adoptBubble(other, `n${other}`);
    await mac.sync(true);
    await mac.bubble(id);
    expect(await mac.auto()).toContain("bubble work: deleted on the server");
    expect(await bubblesOn()).toEqual(others);
    await rm(paths.bubble(others[0] ?? ""), { recursive: true });
    await mac.auto();
    expect(await bubblesOn()).toEqual(others);
    await rm(paths.bubble(others[1] ?? ""), { recursive: true });
    await mac.auto();
    await anHourAgo();
    await mac.auto();
    expect(await bubblesOn()).toEqual(others);
    await adoptBubble(others[1] ?? "", "back");
    await mac.auto();
    expect(await bubblesOn()).toEqual([others[1] ?? ""]);
  });

  test("a deletion that stopped before the folder went is finished by the next sync, or dropped when a chat joined meanwhile", async () => {
    const { mac, id } = await sharedBubble();
    const record = (): Promise<void> => writeFile(join(paths.root, "sync", "bubble-deletions.json"), JSON.stringify({ [id]: { name: "work", stamp: `${Date.now()}:000000:d-00000000` } }));
    mac.use();
    const chat = await createConversation(paths.root, "busy");
    await joinBubble(chat.id, id);
    await record();
    expect((await mac.sync(true)).text).toContain("was not deleted");
    expect([await bubblesOn(), (await readBubble(id))?.name]).toEqual([[id], "work"]);
    await rm(paths.conversation(chat.id), { recursive: true });
    await record();
    await mac.sync(true);
    expect([await bubblesOn(), await readBubble(id), await backups(id)]).toEqual([[], null, ["a fact"]]);
  });

  for (const purge of [false, true]) test(`a device whose chats use the bubble keeps it without sending it back; a later edit there brings it back whole on every device${purge ? ", also after the server purged its items" : ""}`, async () => {
    const { mac, vm, id } = await sharedBubble();
    vm.use();
    const chat = await createConversation(paths.root, "mine");
    await joinBubble(chat.id, id);
    await mac.bubble(id);
    await mac.sync(true);
    const told = await vm.sync(true);
    expect(told.text).toContain("deleted on another device, but chats here still use it");
    expect(told.text).toContain("brings it back everywhere");
    expect(told.text.split("chats here still use it").length).toBe(2);
    for (let n = 0; n < 2; n++) await vm.sync(true);
    expect([await bubblesOn(), (await readBubble(id))?.name]).toEqual([[], "work"]);
    if (purge) await sql`delete from items where bubble_id = ${id}`;
    await talk(id, "y", "written after the deletion");
    const revived = await vm.sync(true);
    expect([revived.text.includes("it is back everywhere"), await bubblesOn(), await entriesOn(id)]).toEqual([true, [id], 4]);
    expect((await readManifest(id)).pending).toEqual({});
    await mac.sync(true);
    expect((await memoryNodes(id)).flatMap(node => node.entries.map(entry => entry.text)).sort()).toEqual(["a fact", "written after the deletion"]);
    expect((await readBubble(id))?.name).toBe("work");
    for (const home of [vm, mac]) expect((await home.sync(true)).text).toMatch(/work +unchanged/);
  });

  test("a removal cut off right after bubble.json moved neither revives the bubble nor loses what is left", async () => {
    const { mac, vm, id } = await sharedBubble();
    await mac.bubble(id);
    await mac.sync(true);
    vm.use();
    await rm(join(paths.bubble(id), "bubble.json"));
    const left = await readdir(paths.bubble(id));
    await vm.sync(true);
    await vm.sync(true);
    expect([await bubblesOn(), await readdir(paths.bubble(id)), left.length > 0]).toEqual([[], left, true]);
  });

  test("a device away while a deleted bubble was purged and revived drops what the revived copy no longer has", async () => {
    const { mac, vm, id } = await sharedBubble();
    vm.use();
    await joinBubble((await createConversation(paths.root, "mine")).id, id);
    const away = await device("away");
    await away.sync(true);
    await joinBubble((await createConversation(paths.root, "theirs")).id, id);
    await talk(id, "z", "only seen by the away device");
    await away.sync(true);
    await mac.sync(true);
    await mac.bubble(id);
    await mac.sync(true);
    await sql`update bubbles set deleted_at = now() - interval '40 days' where id = ${id}`;
    expect((await cleanup(sql, blobs)).bubbles).toBe(1);
    vm.use();
    await talk(id, "y", "written after the deletion");
    await vm.sync(true);
    expect([await bubblesOn(), (await cleanup(sql, blobs)).bubbles, await entriesOn(id)]).toEqual([[id], 0, 4]);
    await away.sync(true);
    for (const home of [vm, away]) {
      home.use();
      expect((await memoryNodes(id)).map(node => node.id).sort()).toEqual(["decisions/x", "decisions/y"]);
    }
  });

  test("the later write wins: an edit elsewhere after the removal brings the bubble back, one before it does not", async () => {
    const { mac, vm, id } = await sharedBubble();
    vm.use();
    await talk(id, "before", "edited before the removal");
    await Bun.sleep(5);
    await mac.bubble(id);
    await vm.sync(true);
    await mac.sync(true);
    expect(await bubblesOn()).toEqual([]);
    await vm.sync(true);
    expect([await readBubble(id), await backups(id)]).toEqual([null, ["a fact", "edited before the removal"]]);

    const second = await sharedBubble();
    await second.mac.bubble(second.id);
    await Bun.sleep(5);
    second.vm.use();
    await talk(second.id, "after", "edited after the removal");
    await second.vm.sync(true);
    const lost = await second.mac.sync(true);
    expect(lost.text).toContain("so it is back");
    expect([await bubblesOn(), (await memoryNodes(second.id)).length]).toEqual([[second.id], 2]);
  });

  test("a copy that cannot be saved stops every removal", async () => {
    const { mac, vm, id } = await sharedBubble();
    mac.use();
    const unblock = await blockBackups("bubbles");
    expect((await mac.bubble(id)).code).toBe(1);
    expect(await deleteOnPage(id)).toContain("its copy could not be saved");
    await mac.sync(true);
    expect([await bubblesOn(), (await memoryNodes(id)).length]).toEqual([[id], 1]);
    await unblock();
    await rm(join(paths.bubble(id), "deleting"), { force: true });
    await mac.bubble(id);
    await mac.sync(true);
    vm.use();
    await blockBackups("bubbles");
    const refused = await vm.sync(true);
    expect([refused.code, (await memoryNodes(id)).length]).toEqual([1, 1]);
  });

  test("a bubble with sync off is removed here only; misc is refused by every way and by the server", async () => {
    const { mac, id } = await sharedBubble();
    mac.use();
    await mac.sync(true, "off", id);
    expect((await mac.bubble(id)).text).not.toContain("next sync");
    await mac.sync(true);
    expect(await bubblesOn()).toEqual([id]);
    await miscBubble();
    for (const flags of [[], ["--here"]]) expect((await mac.bubble(MISC_ID, ...flags)).code).toBe(1);
    expect((await mac.bubble(id, "--everywhere")).code).toBe(2);
    expect((await beginBubbleDelete(MISC_ID, [])).ok).toBe(false);
    await rm(paths.bubble(MISC_ID), { recursive: true });
    await mac.sync(true);
    expect((await readBubble(MISC_ID))?.name).toBe("misc");
    const kept = z.array(z.object({ deleted: z.boolean() })).parse(await sql`select deleted_at is not null as deleted from bubbles where id = ${MISC_ID}`);
    expect(kept).toEqual([{ deleted: false }]);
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

  test("a folder that is gone while a chat uses the bubble, or damaged, is pulled again; a bubbles folder that is gone deletes nothing", async () => {
    const { mac, id } = await sharedBubble();
    mac.use();
    const chat = await createConversation(paths.root, "still here");
    await joinBubble(chat.id, id);
    await rm(paths.bubble(id), { recursive: true });
    await mac.sync(true);
    expect([await entriesOn(id), (await memoryNodes(id)).length]).toEqual([2, 1]);
    await rm(paths.bubble(id), { recursive: true });
    expect((await ensureBubble(chat.id)).ok).toBe(true);
    await mac.sync(true);
    expect([await entriesOn(id), (await memoryNodes(id)).length]).toEqual([2, 1]);
    await rm(paths.conversation(chat.id), { recursive: true });
    await writeFile(join(paths.bubble(id), "bubble.json"), "{");
    await mac.sync(true);
    expect([(await readBubble(id))?.name, await bubblesOn()]).toEqual(["work", [id]]);
  });

  test("a deletion still waiting for the server is cancelled by sync on", async () => {
    const { mac, id } = await sharedBubble();
    await mac.bubble(id);
    expect(Object.keys(await recordedRemovals())).toEqual([id]);
    await mac.sync(true, "on", id);
    await mac.sync(true);
    expect([await bubblesOn(), (await readBubble(id))?.name]).toEqual([[id], "work"]);
  });

  test("orca clean removes saved copies of deleted bubbles and plugins after 30 days, not before", async () => {
    await device("clean");
    const root = join(paths.root, "sync", "backups"), day = 86_400_000;
    const name = (what: string, days: number): string => `${what}-${new Date(Date.now() - days * day).toISOString().replaceAll(":", "-")}`;
    const old = [join("bubbles", name("bubble-0000cccc", 31)), join("plugins", name("tasks", 31))], fresh = [join("bubbles", name("bubble-0000cccc", 29)), join("plugins", "mine")];
    for (const path of [...old, ...fresh]) await mkdir(join(root, path), { recursive: true });
    await applyPlan(await scanStorage());
    expect([...old, ...fresh].map(path => existsSync(join(root, path)))).toEqual([false, false, true, true]);
  });
});

describe("old and new versions together", () => {
  test("a bubble deleted before the migration stays deleted for edits from before it, and only a later edit revives it", async () => {
    const folder = join(import.meta.dir, "migrations"), older = await mkdtemp(join(tmpdir(), "orca-migrations-"));
    homes.push(older);
    for (const file of (await readdir(folder)).filter(name => name < "0008")) await cp(join(folder, file), join(older, file));
    const db = await PGlite.create(), port = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1" });
    await port.start();
    const old = new SQL({ url: `postgres://postgres@127.0.0.1:${Number(port.getServerConn().split(":").at(-1))}/postgres`, max: 1 });
    try {
      await migrate(old, older);
      const { device: id, name } = await register(old, "laptop"), bubble = "bubble-0000abcd";
      await old`insert into bubbles (id, name, rev, deleted_at) values (${bubble}, 'gone', 4, now() - interval '9 days'), ('bubble-0000abce', 'live', 4, null)`;
      const before = Date.now() - 60_000;
      expect(await migrate(old)).toEqual(["0008_deletions.sql"]);
      const rows = z.array(BubbleRow).parse(await listBubbles(old));
      expect(rows.map(row => typeof row.stamp)).toEqual(["string", "object"]);
      const edit = async (ms: number): Promise<boolean> => {
        const stamp = `${String(ms)}:000000:${id}`;
        return (await syncBubble(old, bubble, { id, name }, 0, [{ key: "meta:name", stamp, deleted: false, hash: "h", body: '"gone"' }], stamp)).ok;
      };
      expect([await edit(before), await edit(Date.now() + 1000)]).toEqual([false, true]);
      expect((await listBubbles(old)).every(row => !row.deleted)).toBe(true);
    } finally { await old.close(); await port.stop(); await db.close(); }
  });

  const asOldClient = async (home: Device, method: string, path: string, body: unknown): Promise<Response> => {
    home.use();
    const token = (await readSettings())?.token ?? "";
    return fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body === null ? null : JSON.stringify(body) });
  };

  test("an old server: deletions wait and say so, everything else syncs, and they go through after the update; a proxy's 404 is not an old server", async () => {
    const { mac } = await shared("tasks", "rex");
    mac.use();
    await adoptBubble("bubble-0000eeee", "work");
    await mac.sync(true);
    await mac.uninstall("tasks");
    await mac.install("rex", "rex v2");
    await mac.bubble("bubble-0000eeee");
    mode = "old";
    const old = await mac.sync(true);
    expect(old.code).toBe(0);
    for (const line of ["the sync server is too old to delete plugins (tasks): redeploy it", "the sync server is too old to delete bubbles (work): redeploy it", "plugins uploaded: rex"]) expect(old.text).toContain(line);
    expect([await live(), await installed(), await bubblesOn(), await readBubble("bubble-0000eeee")]).toEqual([["rex", "tasks"], ["rex"], ["bubble-0000eeee"], null]);
    mode = "proxy";
    const proxied = await mac.sync(true);
    expect([proxied.text.includes("too old to delete plugins"), proxied.text.includes("could not be synced")]).toEqual([false, true]);
    mode = "current";
    await mac.sync(true);
    expect([await live(), await bubblesOn()]).toEqual([["rex"], []]);
  });

  test("an old client never sees a deleted plugin and its upload cannot bring one back", async () => {
    const { mac, vm } = await shared("tasks", "rex");
    await mac.uninstall("tasks");
    await mac.sync(true);
    const rows = z.array(PluginRow).parse(await (await asOldClient(vm, "GET", "/v1/plugins", null)).json());
    const [deletion] = z.array(PluginDeletion).parse(await (await asOldClient(vm, "GET", "/v1/plugins/deleted", null)).json());
    const stamp = `${Date.now() + 1000}:000000:${(await readSettings())?.device ?? ""}`;
    const sha256 = createHash("sha256").update("x").digest("hex"), files = [{ path: "a.txt", sha256, size: 1, mode: 0o644 }];
    const put = PutPluginReply.parse(await (await asOldClient(vm, "PUT", `/v1/plugins/tasks/${bundleHash(files)}`, { stamp, files })).json());
    expect([rows.map(row => row.name), deletion?.name, put.result, await live()]).toEqual([["rex"], "tasks", "older", ["rex"]]);
    await vm.sync(true);
    expect(await installed()).toEqual(["rex"]);
  });

  test("an old client's push to a deleted bubble gets 410 and changes nothing; its own delete still works and can be beaten by a later edit", async () => {
    const { mac, vm, id } = await sharedBubble();
    await mac.bubble(id);
    await mac.sync(true);
    vm.use();
    const stamp = `${Date.now() + 1000}:000000:${(await readSettings())?.device ?? ""}`;
    const push = await asOldClient(vm, "POST", `/v1/bubbles/${id}/sync`, { cursor: 0, changes: [{ key: "meta:name", stamp, deleted: false, hash: "x", body: '"zombie"' }] });
    expect([push.status, await bubblesOn()]).toEqual([410, []]);
    const other = await sharedBubble();
    expect((await asOldClient(other.mac, "DELETE", `/v1/bubbles/${other.id}`, null)).status).toBe(200);
    expect(await bubblesOn()).toEqual([]);
    await Bun.sleep(5);
    other.vm.use();
    await talk(other.id, "later", "still wanted");
    await other.vm.sync(true);
    expect([await bubblesOn(), await entriesOn(other.id)]).toEqual([[other.id], 4]);
  });
});

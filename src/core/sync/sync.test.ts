import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../../config";
import { installPending } from "../../cli/sync";
import { tempHome } from "../../test/home";
import { adoptBubble, behavior, dropPage, memoryNodes, readBubble, setBubblePlugin, storeSyncedPage } from "../bubbles";
import { setBehavior } from "../bubbles/behavior";
import { writeNode } from "../bubbles/nodes";
import { putPage } from "../bubbles/notebook";
import { pluginHash } from "../plugins/loader";
import { idleEnough } from "./auto";
import { readManifest, silent, syncOne, type ScopeResult } from "./client";
import { REQUEST_MAX_BYTES, SyncRequest, bundleProblem, hashText, observe, tick, wins, type BundleFile, type Item } from "./items";
import { applyItems, localItems, type LocalItem } from "./local";
import { saveManifest, stampPending, type Manifest } from "./manifest";
import { bundleFiles, type PendingPlugin } from "./plugins";
import { cloneRepos, reposProblem, urlProblem } from "./repos";
import type { Settings } from "./transport";

describe("hybrid clock and later write wins", () => {
  const cases: { name: string; clock: { ms: number; counter: number }; now: number; want: string }[] = [
    { name: "wall clock ahead of the clock", clock: { ms: 1000, counter: 4 }, now: 2000, want: "0000000002000:000000:d-0000000a" },
    { name: "wall clock behind a stamp already seen", clock: { ms: 5000, counter: 2 }, now: 2000, want: "0000000005000:000003:d-0000000a" },
    { name: "same millisecond", clock: { ms: 2000, counter: 0 }, now: 2000, want: "0000000002000:000001:d-0000000a" },
  ];
  for (const c of cases) test(c.name, () => { expect(tick(c.clock, "d-0000000a", c.now).stamp).toBe(c.want); });

  test("a write made after seeing another device's stamp wins over it, even when the local wall clock is behind", () => {
    const remote = "0000000009000:000000:d-000000ff";
    const clock = observe({ ms: 1000, counter: 0 }, remote);
    const local = tick(clock, "d-0000000a", 1000).stamp;
    expect(wins({ stamp: local }, { stamp: remote })).toBe(true);
    expect(wins({ stamp: remote }, { stamp: local })).toBe(false);
  });

  test("equal times are decided by the device id, and anything beats nothing", () => {
    expect(wins({ stamp: "0000000001000:000000:d-000000ff" }, { stamp: "0000000001000:000000:d-0000000a" })).toBe(true);
    expect(wins({ stamp: "0000000001000:000000:d-0000000a" }, null)).toBe(true);
  });
});

describe("a bubble flattened into items and applied on another device", () => {
  tempHome("sync-items");

  test("memory, pages, behavior, switches and the name arrive unchanged, and a tombstone removes an item", async () => {
    const from = "bubble-0000aaaa", into = "bubble-0000bbbb";
    expect((await adoptBubble(from, "shared")).ok).toBe(true);
    expect((await writeNode(from, { node: "decisions/db", title: "DB", summary: "Postgres", keywords: ["db"], add: [{ text: "use postgres", sources: [] }], retire: [], revision: null }, "orchestrator")).ok).toBe(true);
    expect((await putPage(from, { title: "notes", summary: "some notes", content: "line one\nline two" }, "worker")).ok).toBe(true);
    expect((await setBehavior({ kind: "bubble", bubble: from }, { key: "short", text: "keep replies short", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" })).ok).toBe(true);
    expect((await setBubblePlugin(from, "rex", "on")).ok).toBe(true);

    const local = await localItems(from);
    const items: Item[] = await Promise.all(local.map(async (item, n) => ({ key: item.key, stamp: `0000000001000:${String(n).padStart(6, "0")}:d-0000000a`, deleted: false, hash: item.hash, body: await item.body() })));
    expect((await applyItems(into, items)).warnings).toEqual([]);

    const hashes = async (bubble: string): Promise<string[]> => (await localItems(bubble)).map(item => `${item.key}=${item.hash}`).sort();
    expect(await hashes(into)).toEqual(await hashes(from));
    expect((await readBubble(into))?.name).toBe("shared");

    const entry = local.find(item => item.key.includes("#e:"))?.key ?? "";
    await applyItems(into, [{ key: entry, stamp: "0000000002000:000000:d-0000000a", deleted: true, hash: "", body: null }]);
    expect((await memoryNodes(into)).find(node => node.id === "decisions/db")?.entries).toEqual([]);
  });
});

const DEVICE = "d-0000000a", OTHER = "d-000000ff";
const COMMIT = "a".repeat(40);
const settings: Settings = { server: "", serverId: null, device: DEVICE, name: "test", token: "t", off: [], pluginsOff: [] };
const line = (text: string): string => JSON.stringify({ text, confidence: "explicit", source: "user", quote: "", at: "2026-12-01" });
const stampAt = (ms: number, device = OTHER): string => `${String(ms).padStart(13, "0")}:000000:${device}`;
const item = (key: string, ms: number, body: string | null): Item => ({ key, stamp: stampAt(ms), deleted: body === null, hash: hashText(body), body });
const manifest = (cursor: number, items: Manifest["items"]): Manifest => ({ cursor, items, pending: {}, syncedAt: 0, checkedAt: 0 });
const localItem = (key: string, hash: string, editedMs: number | null): LocalItem => ({ key, hash, editedMs, body: () => Promise.resolve("{}") });

type Stored = { item: Item; rev: number };
type Fake = { url: string; stop: () => void; put: (scope: string, item: Item) => void; pushed: Item[]; sizes: number[]; page: { size: number }; rev: (scope: string) => number };

function fakeServer(): Fake {
  const scopes = new Map<string, Map<string, Stored>>(), pushed: Item[] = [], sizes: number[] = [], page = { size: 1000 };
  const table = (scope: string): Map<string, Stored> => {
    const found = scopes.get(scope) ?? new Map<string, Stored>();
    scopes.set(scope, found);
    return found;
  };
  const top = (scope: string): number => Math.max(0, ...[...table(scope).values()].map(row => row.rev));
  const put = (scope: string, next: Item): void => { table(scope).set(next.key, { item: next, rev: top(scope) + 1 }); };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    const scope = new URL(req.url).pathname.split("/")[3] ?? "";
    const text = await req.text();
    sizes.push(Buffer.byteLength(text));
    const input = SyncRequest.parse(JSON.parse(text));
    const accepted: string[] = [];
    for (const change of input.changes) {
      pushed.push(change);
      const old = table(scope).get(change.key);
      if (old === undefined || change.stamp > old.item.stamp) { put(scope, change); accepted.push(change.key); }
    }
    const rows = [...table(scope).values()].filter(row => row.rev > input.cursor && !accepted.includes(row.item.key)).sort((a, b) => a.rev - b.rev);
    const shown = rows.slice(0, page.size), more = shown.length < rows.length;
    return Response.json({ rev: more ? shown.at(-1)?.rev ?? top(scope) : top(scope), changes: shown.map(row => row.item), accepted, rejected: [], more, full: false });
  } });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => { void server.stop(true); }, put, pushed, sizes, page, rev: top };
}

const rowOf = (id: string, rev: number): { id: string; name: string; rev: number; deleted: boolean } => ({ id, name: "shared", rev, deleted: false });
const sync = async (fake: Fake, scope: string, rev: number): Promise<ScopeResult> => syncOne({ ...settings, server: fake.url }, scope, [rowOf(scope, rev)], 5000, silent);

describe("synced data is checked before it touches the disk", () => {
  tempHome("sync-safety");

  test("a page id that is not a generated page id is dropped without any file work", async () => {
    const scope = "bubble-0000cccc";
    await adoptBubble(scope, "pages");
    await writeFile(join(paths.root, "victim.txt"), "keep me");
    const evil = item("page:../../../escape", 1000, JSON.stringify({ title: "t", summary: "s", author: "a", createdAt: "2026-01-01", content: "pwned" }));
    const applied = await applyItems(scope, [evil]);
    expect(applied.skipped).toEqual([evil.key]);
    expect(applied.failed).toEqual([]);
    expect(existsSync(join(paths.root, "escape.txt"))).toBe(false);
    expect((await storeSyncedPage(scope, { id: "../../../escape", title: "t", summary: "s", author: "a", createdAt: "x", content: "pwned" })).ok).toBe(false);
    expect((await dropPage(scope, "../../../victim")).ok).toBe(false);
    expect(await Bun.file(join(paths.root, "victim.txt")).text()).toBe("keep me");
  });

  test("a body that cannot be read is never taken for a deletion", async () => {
    const scope = "bubble-0000dddd";
    await adoptBubble(scope, "bad bodies");
    await setBehavior({ kind: "bubble", bubble: scope }, { key: "short", text: "keep replies short", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" });
    const broken: Item = { key: "beh:short", stamp: stampAt(2000), deleted: false, hash: "x", body: "{not json" };
    const applied = await applyItems(scope, [broken]);
    expect(applied.skipped).toEqual(["beh:short"]);
    expect((await behavior({ kind: "bubble", bubble: scope })).map(row => row.key)).toEqual(["short"]);
  });

  test("a page's hash covers its content, not only its size", async () => {
    const scope = "bubble-0000eeee";
    await adoptBubble(scope, "hashes");
    const page = await putPage(scope, { title: "t", summary: "s", content: "aaaa" }, "worker");
    if (!page.ok) throw new Error(page.error);
    const first = (await localItems(scope)).find(i => i.key === `page:${page.data.id}`)?.hash;
    const file = join(paths.bubbles, scope, "notebook", `${page.data.id}.txt`);
    await writeFile(file, "bbbb");
    await utimes(file, new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect((await localItems(scope)).find(i => i.key === `page:${page.data.id}`)?.hash).not.toBe(first);
  });

  test("legacy user behavior keys are neither applied nor deleted", async () => {
    const fake = fakeServer();
    try {
      fake.put("user", item("beh:filler", 900, line("seen already")));
      fake.put("user", item("file:system-prompt.md", 1500, JSON.stringify("be brief")));
      fake.put("user", item("beh:old", 1000, line("from before")));
      await saveManifest("user", manifest(1, { "beh:old": { hash: hashText(line("from before")), stamp: stampAt(1000), deleted: false } }));
      const done = await sync(fake, "user", 3);
      expect(done.error).toBeNull();
      expect(fake.pushed.filter(change => change.key.startsWith("beh:"))).toEqual([]);
      expect(existsSync(join(paths.root, "behavior.json"))).toBe(false);
      expect(await Bun.file(paths.systemPrompt).text()).toBe("be brief");
      expect(Object.keys((await readManifest("user")).items)).toEqual(["file:system-prompt.md"]);
    } finally { fake.stop(); }
  });
});

describe("later write wins by edit time", () => {
  tempHome("sync-stamps");

  test("an item is stamped when it was edited, and keeps that stamp until it syncs", () => {
    const known = manifest(3, { "mem:decisions/x#head": { hash: "h0", stamp: stampAt(500, DEVICE), deleted: false } });
    const local = [localItem("mem:decisions/x#head", "h1", 1000)];
    const first = stampPending(known, "bubble-0000aaaa", local, DEVICE, 9_000_000);
    const later = stampPending(first, "bubble-0000aaaa", local, DEVICE, 9_500_000);
    expect(first.pending["mem:decisions/x#head"]?.stamp).toBe(stampAt(1000, DEVICE));
    expect(later.pending["mem:decisions/x#head"]?.stamp).toBe(stampAt(1000, DEVICE));
    expect(wins({ stamp: stampAt(2000) }, first.pending["mem:decisions/x#head"] ?? null)).toBe(true);
  });

  test("an edit older than the last known stamp still sorts after it, and a deletion is stamped when first seen", () => {
    const known = manifest(3, { "plug:rex": { hash: "h0", stamp: stampAt(5000, DEVICE), deleted: false }, "beh:gone": { hash: "h", stamp: stampAt(100, DEVICE), deleted: false } });
    const out = stampPending(known, "bubble-0000aaaa", [localItem("plug:rex", "h1", 1000)], DEVICE, 7000);
    expect((out.pending["plug:rex"]?.stamp ?? "") > stampAt(5000, DEVICE)).toBe(true);
    expect(out.pending["beh:gone"]).toEqual({ hash: "", deleted: true, stamp: stampAt(7000, DEVICE) });
  });

  test("an offline edit that is older than a newer edit on another device loses and is not counted as pushed", async () => {
    const scope = "bubble-0000ffff", fake = fakeServer();
    try {
      await adoptBubble(scope, "shared");
      await setBehavior({ kind: "bubble", bubble: scope }, { key: "short", text: "old local", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" });
      const old = new Date(2020, 1, 1);
      await utimes(join(paths.bubbles, scope, "behavior.json"), old, old);
      await saveManifest(scope, manifest(1, { "beh:short": { hash: "h0", stamp: stampAt(1000), deleted: false } }));
      fake.put(scope, item("meta:name", 1000, JSON.stringify("shared")));
      fake.put(scope, item("beh:short", Date.now(), line("newer elsewhere")));
      const done = await sync(fake, scope, 2);
      expect(done.error).toBeNull();
      expect(done.pushed["behavior line"]).toBeUndefined();
      expect((await behavior({ kind: "bubble", bubble: scope })).map(row => row.text)).toEqual(["newer elsewhere"]);
    } finally { fake.stop(); }
  });

  test("auto-sync never starts while the bubble is busy, not even right after the daemon starts", () => {
    const now = 10 * 60_000;
    expect(idleEnough({ busy: true, lastMs: 0 }, now, true)).toBe(false);
    expect(idleEnough({ busy: false, lastMs: now - 1000 }, now, true)).toBe(true);
    expect(idleEnough({ busy: false, lastMs: now - 1000 }, now, false)).toBe(false);
    expect(idleEnough({ busy: false, lastMs: 0 }, now, false)).toBe(true);
  });
});

describe("first sync, failed applies and removals", () => {
  tempHome("sync-first");

  test("a first sync keeps a copy of the local value the server replaces and says so", async () => {
    const scope = "bubble-0000a1a1", fake = fakeServer();
    try {
      await adoptBubble(scope, "shared");
      await setBehavior({ kind: "bubble", bubble: scope }, { key: "short", text: "my local wording", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" });
      fake.put(scope, item("beh:short", 5000, line("the server wording")));
      const done = await sync(fake, scope, 1);
      expect(done.error).toBeNull();
      expect((await behavior({ kind: "bubble", bubble: scope })).map(row => row.text)).toEqual(["the server wording"]);
      const backups = await readdir(join(paths.root, "sync", "backups"));
      expect(backups.length).toBe(1);
      expect(await Bun.file(join(paths.root, "sync", "backups", backups[0] ?? "")).text()).toContain("my local wording");
      expect(done.warnings.some(w => w.includes("first sync"))).toBe(true);
    } finally { fake.stop(); }
  });

  test("an apply that fails does not advance the cursor, and the next sync retries it", async () => {
    const scope = "bubble-0000b2b2", fake = fakeServer(), id = "page-aaaaaaaa";
    try {
      await adoptBubble(scope, "shared");
      await mkdir(join(paths.bubbles, scope, "notebook", `${id}.txt`), { recursive: true });
      await saveManifest(scope, manifest(5, {}));
      for (let n = 0; n < 5; n++) fake.put(scope, item(`beh:k${n}`, 5000 + n, line(`line ${n}`)));
      fake.put(scope, item(`page:${id}`, 5000, JSON.stringify({ title: "t", summary: "s", author: "a", createdAt: "2026-01-01", content: "hello" })));
      const failed = await sync(fake, scope, 6);
      expect(failed.outcome).toBe("failed");
      expect((await readManifest(scope)).cursor).toBe(5);
      await rm(join(paths.bubbles, scope, "notebook", `${id}.txt`), { recursive: true });
      const again = await sync(fake, scope, 6);
      expect(again.error).toBeNull();
      expect((await readManifest(scope)).cursor).toBeGreaterThan(5);
      expect((await localItems(scope)).some(i => i.key === `page:${id}`)).toBe(true);
    } finally { fake.stop(); }
  });

  test("memory edited in the chat while a sync applies other memory is kept", async () => {
    const scope = "bubble-0000c3c3", source = "bubble-0000c4c4";
    await adoptBubble(scope, "shared");
    await adoptBubble(source, "source");
    for (let n = 0; n < 6; n++) await writeNode(source, { node: `decisions/remote-${n}`, title: `R${n}`, summary: "remote", keywords: [], add: [{ text: `remote fact ${n}`, sources: [] }], retire: [], revision: null }, "orchestrator");
    const incoming: Item[] = await Promise.all((await localItems(source)).filter(i => i.key.startsWith("mem:")).map(async i => ({ key: i.key, stamp: stampAt(3000), deleted: false, hash: i.hash, body: await i.body() })));
    const edits = Array.from({ length: 12 }, (_, n) => writeNode(scope, { node: `decisions/local-${n}`, title: `L${n}`, summary: "local", keywords: [], add: [{ text: `local fact ${n}`, sources: [] }], retire: [], revision: null }, "worker"));
    const applied = applyItems(scope, incoming);
    expect((await Promise.all(edits)).every(done => done.ok)).toBe(true);
    expect((await applied).failed).toEqual([]);
    const ids = (await memoryNodes(scope)).map(node => node.id);
    for (let n = 0; n < 6; n++) expect(ids).toContain(`decisions/remote-${n}`);
    for (let n = 0; n < 12; n++) expect(ids).toContain(`decisions/local-${n}`);
  });

  test("a memory entry that arrives a page before its node's head never makes a placeholder head that is pushed", async () => {
    const scope = "bubble-0000e6e6", source = "bubble-0000e7e7", fake = fakeServer();
    try {
      await adoptBubble(scope, "shared");
      await adoptBubble(source, "source");
      await writeNode(source, { node: "decisions/x", title: "Real title", summary: "Real summary", keywords: [], add: [{ text: "a fact", sources: [] }], retire: [], revision: null }, "orchestrator");
      const from = (await localItems(source)).filter(i => i.key.startsWith("mem:decisions/x#"));
      const entry = from.find(i => i.key.includes("#e:")), head = from.find(i => i.key.endsWith("#head"));
      if (entry === undefined || head === undefined) throw new Error("source items missing");
      fake.page.size = 1;
      fake.put(scope, item("meta:name", 1000, JSON.stringify("shared")));
      fake.put(scope, { key: entry.key, stamp: stampAt(3000), deleted: false, hash: entry.hash, body: await entry.body() });
      fake.put(scope, { key: head.key, stamp: stampAt(3000), deleted: false, hash: head.hash, body: await head.body() });
      await saveManifest(scope, manifest(1, {}));
      const done = await sync(fake, scope, 3);
      expect(done.error).toBeNull();
      expect(fake.pushed.filter(change => change.key.endsWith("#head"))).toEqual([]);
      const node = (await memoryNodes(scope)).find(n => n.id === "decisions/x");
      expect([node?.title, node?.summary, node?.entries.length]).toEqual(["Real title", "Real summary", 1]);
    } finally { fake.stop(); }
  });

  test("batches are sized by the UTF-8 bytes sent, so non-ASCII pages never exceed the request limit", async () => {
    const scope = "bubble-0000e8e8", fake = fakeServer();
    try {
      await adoptBubble(scope, "shared");
      for (let n = 0; n < 5; n++) expect((await putPage(scope, { title: `p${n}`, summary: "wide", content: `${"日".repeat(1_600_000)}${n}` }, "worker")).ok).toBe(true);
      const done = await sync(fake, scope, 0);
      expect(done.error).toBeNull();
      expect(done.pushed.page).toBe(5);
      expect(fake.sizes.length).toBeGreaterThan(1);
      expect(fake.sizes.every(size => size <= REQUEST_MAX_BYTES)).toBe(true);
    } finally { fake.stop(); }
  });

  test("a bubble deleted elsewhere is removed here but its plugin data stays", async () => {
    const scope = "bubble-0000d5d5";
    await adoptBubble(scope, "going");
    const data = join(paths.bubbleData(scope), "myplugin");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "state.json"), "{\"keep\":true}");
    const done = await syncOne({ ...settings, server: "http://127.0.0.1:1" }, scope, [{ id: scope, name: "going", rev: 4, deleted: true }], 1000, silent);
    expect(done.outcome).toBe("removed");
    expect(await readBubble(scope)).toBeNull();
    expect(await Bun.file(join(data, "state.json")).text()).toBe("{\"keep\":true}");
    expect(done.warnings.some(w => w.includes(data.replace(/\/myplugin$/, "")))).toBe(true);
  });
});

describe("plugin bundles and pinned repositories", () => {
  tempHome("sync-plugins");
  const repo = (path: string, url = "https://example.com/a/b.git") => ({ url, commit: COMMIT, path });
  const file = (path: string): BundleFile => ({ path, sha256: "b".repeat(64), size: 1, mode: 0o644 });

  test("overlapping, nested, .git and non-https/ssh repositories are refused", () => {
    expect(reposProblem([repo("vendor/a"), repo("vendor/a/b")], [])).toContain("overlaps");
    expect(reposProblem([repo("vendor"), repo("Vendor")], [])).toContain("overlaps");
    expect(reposProblem([repo("lib/.git")], [])).not.toBeNull();
    expect(reposProblem([repo("lib")], ["lib/index.ts"])).toContain("overlaps");
    expect(reposProblem([repo("lib")], ["other/index.ts"])).toBeNull();
    for (const url of ["file:///etc", "http://example.com/x.git", "ext::sh -c id", "git://example.com/x.git", "https://user:pw@example.com/x.git", "-oProxyCommand=id"]) expect(urlProblem(url)).not.toBeNull();
    expect(urlProblem("git@github.com:owner/repo.git")).toBeNull();
    expect(bundleProblem([file(".git/config")], 100)).not.toBeNull();
    expect(bundleProblem([file("a/.GIT/x")], 100)).not.toBeNull();
    expect(bundleProblem([file("a"), file("a/b")], 100)).not.toBeNull();
    expect(bundleProblem([file("a"), file("b")], 100)).toBeNull();
  });

  test("cloneRepos refuses a bad layout before it runs git", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orca-clone-"));
    const done = await cloneRepos(folder, [repo("vendor/a"), repo("vendor/a/b")], [], "p", silent);
    expect(done.ok).toBe(false);
    expect(existsSync(join(folder, "vendor"))).toBe(false);
  });

  test("a symlink in a plugin is neither followed by the hash nor put in the bundle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-plugin-")), outside = join(await mkdtemp(join(tmpdir(), "orca-outside-")), "secret.txt");
    await writeFile(join(dir, "main.ts"), "export {}");
    await writeFile(outside, "one");
    await symlink(outside, join(dir, "link"));
    const before = await pluginHash(dir);
    await writeFile(outside, "two");
    expect(await pluginHash(dir)).toBe(before);
    expect((await bundleFiles(dir)).files.map(f => f.path)).toEqual(["main.ts"]);
  });

  test("nothing is cloned before the plugin and its pinned repositories are confirmed", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orca-staged-")), bin = await mkdtemp(join(tmpdir(), "orca-bin-")), marker = join(bin, "git-ran");
    await writeFile(join(folder, "plugin.json"), JSON.stringify({ name: "demo", description: "d" }));
    await writeFile(join(bin, "git"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    const pending: PendingPlugin = { name: "demo", hash: "0123456789abcdef", stamp: stampAt(1), from: "laptop", isNew: true, folder, size: 1, repos: [repo("vendor/lib", "https://example.com/owner/lib.git")], files: ["plugin.json"] };
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ""}`;
    const text: string[] = [];
    try {
      expect(await installPending([pending], false, t => { text.push(t); }, () => Promise.resolve(true), false, silent)).toBe(3);
      expect(await installPending([pending], false, t => { text.push(t); }, () => Promise.resolve(false), true, silent)).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(text.join("")).toContain("https://example.com/owner/lib.git @ " + COMMIT);
      expect(text.join("")).toContain("demo@0123456789abcdef");
      expect(await installPending([pending], true, () => undefined, () => Promise.resolve(true), false, silent)).toBe(1);
      expect(existsSync(marker)).toBe(true);
    } finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; }
  });
});

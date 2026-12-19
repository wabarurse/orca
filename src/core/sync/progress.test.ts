import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { syncView, type Screen } from "../../cli/sync-progress";
import { tempHome } from "../../test/home";
import { adoptBubble } from "../bubbles";
import { setBehavior } from "../bubbles/behavior";
import { tryStorageLock } from "../lock";
import { syncAll, type SyncEvent } from "./client";
import { SyncRequest, bundleHash, type BundleFile } from "./items";
import { request, stallWatch, syncLock, type Settings } from "./transport";

const DEVICE = "d-0000000a";
const settingsFor = (server: string): Settings => ({ server, serverId: null, device: DEVICE, name: "laptop", token: "t", off: [], pluginsOff: [] });
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

type Fake = { url: string; stop: () => void };

function fakeServer(delayMs: number): Fake {
  const content = "export const x = 1;\n".repeat(200);
  const files: BundleFile[] = [{ path: "main.ts", sha256: sha(content), size: Buffer.byteLength(content), mode: 0o644 }, { path: "plugin.json", sha256: sha("{}"), size: 2, mode: 0o644 }];
  const hash = bundleHash(files), blobs = new Map([[sha(content), content], [sha("{}"), "{}"]]);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    await Bun.sleep(delayMs);
    const path = new URL(req.url).pathname, parts = path.split("/");
    if (path === "/v1/bubbles") return Response.json([]);
    if (path === "/v1/plugins") return Response.json([{ name: "demo", hash, stamp: "0000000001000:000000:d-000000ff", size: content.length + 2, from: "desktop" }]);
    if (path.startsWith("/v1/plugins/")) return Response.json({ files });
    if (path.startsWith("/v1/blobs/")) return new Response(blobs.get(parts[3] ?? "") ?? "");
    const input = SyncRequest.parse(await req.json());
    return Response.json({ rev: input.changes.length, changes: [], accepted: input.changes.map(c => c.key), rejected: [], more: false, full: false });
  } });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => { void server.stop(true); } };
}

const of = <K extends SyncEvent["kind"]>(events: readonly SyncEvent[], kind: K): Extract<SyncEvent, { kind: K }>[] =>
  events.filter((e): e is Extract<SyncEvent, { kind: K }> => e.kind === kind);
const scopeOf = (e: SyncEvent): string | null => e.kind === "scope.done" ? e.result.scope : "scope" in e ? e.scope : null;

describe("sync progress events", () => {
  tempHome("sync-progress");

  test("a sync reports the server, each scope with its plan and result, and plugin downloads with files and bytes", async () => {
    const fake = fakeServer(0), events: SyncEvent[] = [];
    try {
      const scope = "bubble-0000abcd";
      await adoptBubble(scope, "shared");
      await setBehavior({ kind: "bubble", bubble: scope }, { key: "short", text: "keep replies short", confidence: "explicit", source: "user", quote: "", at: "2026-12-01" });
      const report = await syncAll(settingsFor(fake.url), 5000, e => { events.push(e); }, 1000);
      expect(report.ok).toBe(true);
      expect(events[0]).toEqual({ kind: "connect", server: fake.url, device: "laptop" });
      expect(events.filter(e => scopeOf(e) === scope).map(e => e.kind)).toEqual(["scope.start", "scope.plan", "scope.batch", "scope.done"]);
      expect(of(events, "scope.plan").find(e => e.scope === scope)?.push).toBeGreaterThan(0);
      expect(of(events, "scope.done").find(e => e.result.scope === scope)?.result.outcome).toBe("synced");
      const [start] = of(events, "plugin.start"), bytes = start?.bytes ?? -1;
      expect(start).toMatchObject({ name: "demo", direction: "down", files: 2 });
      expect(of(events, "plugin.done")).toEqual([{ kind: "plugin.done", name: "demo", direction: "down", files: 2, bytes, error: null }]);
      const counted = of(events, "plugin.bytes").map(e => e.bytes);
      expect(counted.at(-1)).toBe(bytes);
      expect(counted).toEqual([...counted].sort((a, b) => a - b));
    } finally { fake.stop(); }
  });

  test("a server that does not answer fails with what was being done and the time waited", async () => {
    const fake = fakeServer(2000);
    try {
      const report = await syncAll(settingsFor(fake.url), 300, () => undefined, 1000);
      expect(report.ok ? "" : report.error.message).toBe(`listing bubbles on ${fake.url}: timed out after 0.3s`);
      const watch = stallWatch(200);
      const stalled = await request(null, fake.url, "GET", "/v1/blobs/x", null, 5000, false, watch);
      watch.stop();
      expect(stalled.ok ? "" : stalled.error.message).toContain("stalled: no data");
    } finally { fake.stop(); }
  });

  test("a scope another sync holds is waited for, said, and then failed with the owner", async () => {
    const fake = fakeServer(0), events: SyncEvent[] = [];
    const release = await tryStorageLock(syncLock("user"), "c-other");
    try {
      const report = await syncAll(settingsFor(fake.url), 5000, e => { events.push(e); }, 300);
      expect(report.ok).toBe(true);
      expect(events.some(e => e.kind === "wait" && e.text.includes("waiting for another sync") && e.text.includes("c-other"))).toBe(true);
      const user = report.ok ? report.data.scopes.find(r => r.scope === "user") : undefined;
      expect(user?.outcome).toBe("failed");
      expect(user?.error).toContain("another sync");
    } finally { if (release !== null) await release(); fake.stop(); }
  });
});

const screen = (tty: boolean): { screen: Screen; out: string[]; err: string[]; clock: { ms: number } } => {
  const out: string[] = [], err: string[] = [], clock = { ms: 0 };
  return { screen: { out: t => { out.push(t); }, err: t => { err.push(t); }, tty, columns: () => 80, now: () => clock.ms }, out, err, clock };
};
const result = (outcome: "synced" | "unchanged"): Extract<SyncEvent, { kind: "scope.done" }> =>
  ({ kind: "scope.done", result: { scope: "bubble-0000abcd", name: "orca", outcome, pushed: outcome === "synced" ? { "behavior line": 2 } : {}, pulled: {}, warnings: [], error: null } });

describe("sync progress rendering", () => {
  const script = (view: ReturnType<typeof syncView>, clock: { ms: number }): void => {
    view.progress({ kind: "connect", server: "https://sync.example", device: "laptop" });
    view.progress({ kind: "scope.start", scope: "user", name: "user (system prompt)" });
    view.progress({ kind: "scope.plan", scope: "user", name: "user (system prompt)", push: 0, pull: 0 });
    clock.ms = 200;
    view.progress({ kind: "scope.done", result: { ...result("unchanged").result, scope: "user", name: "user (system prompt)" } });
    view.progress({ kind: "scope.start", scope: "bubble-0000abcd", name: "orca" });
    view.progress({ kind: "scope.plan", scope: "bubble-0000abcd", name: "orca", push: 2, pull: 0 });
    view.progress({ kind: "scope.batch", scope: "bubble-0000abcd", name: "orca", pushed: 2, pulled: 0 });
    clock.ms = 700;
    view.progress(result("synced"));
    view.progress({ kind: "plugin.start", name: "demo", hash: "0123456789abcdef", direction: "up", files: 2, bytes: 4096 });
    view.progress({ kind: "plugin.bytes", name: "demo", direction: "up", files: 1, bytes: 2048 });
    clock.ms = 1700;
    view.progress({ kind: "plugin.done", name: "demo", direction: "up", files: 2, bytes: 4096, error: null });
    view.idle();
    clock.ms = 2000;
    view.finish(false);
  };

  test("without a terminal it prints plain lines, results on stdout and progress on stderr", () => {
    const s = screen(false);
    script(syncView(s.screen), s.clock);
    expect(s.out.join("")).toBe("orca                 pushed           ↑ 2 behavior lines  (0.5s)\n");
    expect(s.err.join("")).toBe([
      "syncing with https://sync.example as laptop",
      "user (system prompt) unchanged  (0.2s)",
      "orca: ↑ 2 to push · ↓ 0 new on the server",
      "uploading demo@01234567: 2 files, 4 KiB",
      "uploaded demo: 2 files, 4 KiB  (1.0s)",
      "sync finished in 2.0s",
    ].map(l => `${l}\n`).join(""));
    expect([...s.out, ...s.err].join("")).not.toContain("\x1b");
  });

  test("in a terminal it keeps finished lines and redraws one status line it clears at the end", () => {
    const s = screen(true);
    script(syncView(s.screen), s.clock);
    const err = s.err.join("");
    expect(err).toContain("\r\x1b[2K");
    expect(err).toContain("orca: ↑ 2 pushed · ↓ 0 pulled");
    expect(err).toContain("user (system prompt) unchanged  (0.2s)\n");
    expect(err).not.toContain("orca: ↑ 2 to push · ↓ 0 new on the server\n");
    expect(err.endsWith("\r\x1b[2Ksync finished in 2.0s\n") || err.endsWith("sync finished in 2.0s\n")).toBe(true);
    expect(s.out.join("")).toBe("orca                 pushed           ↑ 2 behavior lines  (0.5s)\n");
  });
});

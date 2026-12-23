import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { metered } from "../api";
import { fakeProvider, text } from "../test/fake-provider";
import { flushTraces, paths, traceEvent } from "../config";
import { tryStorageLock, withStorageLock } from "../config/lock";
import { convertLine, verifyMigrated } from "../config/traces-migrate";
import { runTraces } from "./traces";

const SHAPES = [
  '{"at":"2026-11-21T05:33:06.102Z","kind":"tool","project":"c-1","agent":"orchestrator","tool":"subagent","call":"toolu_01","ok":true,"durationMs":84}',
  '{"at":"2026-11-21T05:32:56.394Z","kind":"model","id":"m-1","provider":"anthropic","account":"anthropic:default","model":"claude-haiku-5-5","project":"c-1","agent":"orchestrator","purpose":"agent","durationMs":870,"usage":{"input":6936,"cachedInput":0,"cacheWriteInput":6932,"output":4},"stop":"end","build":"development","toolCalls":0,"contextTokens":6936,"ok":true}',
  '{"at":"2026-11-24T18:30:35.926Z","kind":"model","id":"m-2","provider":"openai","account":"openai:phoebe","model":"gpt-5.6-terra","project":"c-2","agent":"orchestrator","purpose":"agent","durationMs":2346,"usage":{"input":7818,"cachedInput":0,"cacheWriteInput":0,"output":35,"reasoning":12},"stop":"tool_use","build":"a9d8f39","toolCalls":1,"contextTokens":7818,"ok":true}',
  '{"at":"2026-12-15T15:06:37.921Z","kind":"model","id":"m-3","provider":"ollama","account":"ollama:qwen4","model":"ollama:qwen4:latest","project":"c-3","agent":"orchestrator","purpose":"rolling-summary","durationMs":114493,"usage":{"input":16065,"output":3997,"cachedInput":0},"stop":"end","build":"3e2eeff","toolCalls":0,"contextTokens":16065,"ok":true}',
  '{"at":"2026-11-24T23:39:15.963Z","kind":"retry","provider":"anthropic","event":{"reason":"transport","attempt":2,"nextRetryAt":1795563557010},"project":"c-4","agent":"worker-x","purpose":"agent","requestId":"m-4"}',
  '{"at":"2026-11-24T23:39:29.615Z","kind":"model","id":"m-4","provider":"anthropic","account":"anthropic:phoebe","model":"claude-opus-5-5","project":"c-4","agent":"worker-x","purpose":"agent","durationMs":31608,"build":"01d1b37","ok":false,"errorKind":"exhausted","errorReason":"connection","cancelled":false}',
  '{"at":"2026-11-24T22:45:37.937Z","kind":"model","purpose":"web-search","provider":"anthropic","account":"anthropic:phoebe","model":"claude-opus-5-5","ok":true,"durationMs":11193.835541000008}',
  '{"at":"2026-11-22T03:18:13.492Z","kind":"model","id":"m-5","provider":"anthropic","account":"anthropic:default","model":"claude-opus-5-5","project":"c-5","agent":"orchestrator","purpose":"agent","durationMs":2613,"build":"development","ok":false,"cancelled":true}',
  '{"at":"2026-11-23T21:44:45.975Z","kind":"model","id":"m-6","provider":"anthropic","account":"anthropic:default","model":"claude-opus-5-5","project":"c-6","agent":"orchestrator","purpose":"agent","durationMs":247,"build":"7208c59","ok":false,"errorKind":"permanent","errorReason":"invalid-request","httpStatus":400,"cancelled":false}',
  '{"at":"2026-11-21T18:48:50.908Z","kind":"model","id":"m-7","provider":"anthropic","account":"anthropic:default","model":"claude-opus-5-5","project":"c-7","agent":"orchestrator","purpose":"agent","durationMs":191,"build":"development","ok":false,"errorKind":"permanent","errorReason":"oauth-http","oauthStatus":400,"cancelled":false}',
  '{"at":"2026-12-21T06:37:20.826Z","kind":"model","id":"m-8","provider":"external","account":"external:vast","model":"external:/models/q4.gguf","project":"c-8","agent":"orchestrator","purpose":"agent","durationMs":32620,"usage":{"input":20529,"output":210,"cachedInput":0,"reasoning":77},"stop":"tool_use","build":"x","toolCalls":2,"contextTokens":20529,"ok":true}',
  '{"at":"2026-12-01T00:00:00.000Z","kind":"tool","project":"c-9","tool":"read","durationMs":5,"note":"caf\\u00e9 \\ud83d\\ude00 ü","__proto__":{"kept":true}}',
  '{"at":"2026-12-01T00:00:01.000Z","kind":"model","usage":{"input":1e3,"output":0.5}}',
  'not json at all',
  '["an", "array"]',
  '{"at":"2026-12-01T00:00:02.000Z","kind":"tool","tool":"bash","ok":true,"durationMs":1',
];

const fixture = (copies: number): string => Array.from({ length: copies }, (_, n) => SHAPES.map(line => line.replace('"at":"2026', `"n":${n},"at":"2026`)).join("\n")).join("\n\n") + "\n";

const linesOf = (file: string): string[] => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(line => line.length > 0) : [];
const json = (line: string): unknown => JSON.parse(line);

function migratedOriginals(): unknown[] {
  return linesOf(paths.traces).flatMap(line => {
    const parsed = json(line);
    if (typeof parsed !== "object" || parsed === null || !("v" in parsed) || parsed.v !== 1) return [];
    return [parsed];
  });
}

const cli = async (...args: string[]): Promise<{ code: number; out: string; err: string }> => {
  let out = "", err = "";
  const code = await runTraces(args, text => { out += text; }, text => { err += text; });
  return { code, out, err };
};

const MAIN = resolve(import.meta.dir, "main.ts");
const TRACES = resolve(import.meta.dir, "../config/traces.ts");

describe("usage.jsonl becomes traces.jsonl", () => {
  let home = "", previous: string | undefined;
  beforeEach(() => { previous = process.env.ORCA_HOME; home = mkdtempSync(join(tmpdir(), "orca-traces-")); process.env.ORCA_HOME = home; });
  afterEach(() => {
    if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  test("every historical line shape is kept with all its fields, the new ids are null, and the backup is the original file", async () => {
    const source = fixture(3);
    writeFileSync(paths.legacyUsage, source);
    const dry = await cli("migrate", "--dry-run", "--json");
    expect(dry.code).toBe(0);
    expect(existsSync(paths.traces) || existsSync(paths.backups)).toBe(false);
    expect(readFileSync(paths.legacyUsage, "utf8")).toBe(source);

    await traceEvent({ kind: "agent", traceId: "t", spanId: "s", parentSpanId: null, conversation: "c", agent: "orchestrator", bubble: null,
      role: "orchestrator", status: "done", durationMs: 1, modelCalls: 0, toolCalls: 0 });

    expect(existsSync(paths.legacyUsage)).toBe(false);
    expect(existsSync(paths.legacyUsageStaging)).toBe(false);
    const backups = readdirSync(paths.backups);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(paths.backups, backups[0] ?? ""), "utf8")).toBe(source);
    const sourceLines = source.split("\n").filter(line => line.trim().length > 0);
    const all = linesOf(paths.traces);
    expect(all).toHaveLength(sourceLines.length + 1);
    expect(verifyMigrated(sourceLines, all.slice(0, -1).join("\n") + "\n").ok).toBe(true);
    expect(json(all.at(-1) ?? "")).toMatchObject({ v: 2, kind: "agent", traceId: "t" });
    const first = migratedOriginals()[0];
    expect(first).toEqual({ v: 1, traceId: null, spanId: null, parentSpanId: null, conversation: null, bubble: null, n: 0, at: "2026-11-21T05:33:06.102Z",
      kind: "tool", project: "c-1", agent: "orchestrator", tool: "subagent", call: "toolu_01", ok: true, durationMs: 84 });
    const proto = all.find(line => line.includes('"note"'));
    expect(proto).toContain('"__proto__":{"kept":true}');
    expect(all.filter(line => line.includes('"kind":"unparsed"'))).toHaveLength(9);
    expect(all).toContain(convertLine("not json at all"));
    const report = json(dry.out);
    expect(report).toMatchObject({ dryRun: true, batches: [{ totals: { lines: sourceLines.length, unparsed: 9, kinds: { model: 30, tool: 6, retry: 3, unparsed: 9 } } }] });
  });

  test("a verified migration needs the same lines, kinds and token sums", () => {
    const source = SHAPES.slice(0, 4);
    const good = source.map(convertLine);
    const cases: [string, string[]][] = [
      ["a dropped line", good.slice(1)],
      ["an extra line", [...good, good[0] ?? ""]],
      ["a changed token count", good.map(line => line.replace('"output":4', '"output":5'))],
      ["a lost field", good.map(line => line.replace(',"call":"toolu_01"', ""))],
      ["an invented id", good.map(line => line.replace('"traceId":null', '"traceId":"x"'))],
      ["reordered lines", [good[1] ?? "", good[0] ?? "", ...good.slice(2)]],
    ];
    expect(verifyMigrated(source, good.join("\n") + "\n").ok).toBe(true);
    for (const [label, migrated] of cases) expect(verifyMigrated(source, migrated.join("\n") + "\n").ok, label).toBe(false);
  });

  test("a run that stopped after appending part of a batch is finished by the next one, without doubling a line or another backup", async () => {
    const source = fixture(2), lines = source.split("\n").filter(line => line.trim().length > 0);
    const converted = lines.map(convertLine), half = Math.floor(converted.length / 2);
    writeFileSync(paths.traces, '{"v":2,"kind":"tool","spanId":"before"}\n');
    writeFileSync(paths.legacyUsageStaging, source);
    mkdirSync(paths.backups, { recursive: true });
    const backup = join(paths.backups, "usage.jsonl.earlier");
    mkdirSync(join(home, ".runtime"), { recursive: true });
    writeFileSync(paths.tracesMigrationState, JSON.stringify({ ino: statSync(paths.legacyUsageStaging).ino, offset: statSync(paths.traces).size, backup }));
    appendFileSync(paths.traces, converted.slice(0, half).map(line => line + "\n").join("") + '{"v":2,"kind":"tool","spanId":"during"}\n');
    const resumed = await cli("migrate", "--json");
    expect(resumed.code, resumed.err).toBe(0);
    expect(json(resumed.out)).toMatchObject({ batches: [{ backup, alreadyMerged: false }] });
    const all = linesOf(paths.traces);
    expect(all).toHaveLength(lines.length + 2);
    expect(all.filter(line => line.startsWith('{"v":1')).sort()).toEqual([...converted].sort());
    expect(readdirSync(paths.backups)).toEqual(["usage.jsonl.earlier"]);
    expect(readFileSync(backup, "utf8")).toBe(source);
    expect(existsSync(paths.legacyUsageStaging) || existsSync(paths.tracesMigrationState)).toBe(false);
  });

  test("a stuck traces.lock with no owner never slows a model or tool call down, and nothing written meanwhile is lost", async () => {
    const tool = (spanId: string) => traceEvent({ kind: "tool", traceId: null, spanId, parentSpanId: null, conversation: null, agent: null, bubble: null,
      tool: "read", readOnly: true, ok: true, error: null, durationMs: 1, resultBytes: 0, truncated: false, savedToFile: false });
    const cases: [string, () => void][] = [
      ["an empty lock folder", () => { mkdirSync(paths.tracesLock, { recursive: true }); }],
      ["a partial owner.json", () => { mkdirSync(paths.tracesLock, { recursive: true }); writeFileSync(join(paths.tracesLock, "owner.json"), '{"pid":12'); }],
      ["a leftover takeover folder", () => { mkdirSync(join(paths.tracesLock, "takeover"), { recursive: true }); writeFileSync(join(paths.tracesLock, "owner.json"), JSON.stringify({ pid: 999_999, since: new Date(0).toISOString() })); }],
    ];
    for (const [label, stick] of cases) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(join(home, ".runtime"), { recursive: true });
      stick();
      const started = performance.now();
      await metered(fakeProvider([[text("ok")]])).complete({ model: "test", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 10, onText() {} });
      await tool(`${label}-quiet`);
      expect(performance.now() - started, label).toBeLessThan(200);
      writeFileSync(paths.legacyUsage, fixture(1));
      const pending = performance.now();
      await tool(`${label}-pending`);
      expect(performance.now() - pending, label).toBeLessThan(2_500);
      const old = new Date(Date.now() - 60_000);
      for (const dir of [paths.tracesLock, join(paths.tracesLock, "takeover")]) if (existsSync(dir)) utimesSync(dir, old, old);
      await tool(`${label}-after`);
      const all = linesOf(paths.traces);
      expect(all.filter(line => line.includes(label)), label).toHaveLength(3);
      expect(all.filter(line => line.includes('"kind":"model"') && line.includes('"v":2')), label).toHaveLength(1);
      expect(existsSync(paths.legacyUsage) || existsSync(paths.legacyUsageStaging), label).toBe(false);
      expect(all.filter(line => line.startsWith('{"v":1')), label).toHaveLength(fixture(1).split("\n").filter(line => line.length > 0).length);
    }
  }, 30_000);

  test("killing orca traces migrate at any moment loses and doubles nothing", async () => {
    const source = fixture(1500), lines = source.split("\n").filter(line => line.trim().length > 0);
    const interrupted: string[] = [];
    for (let delay = 40; delay <= 800; delay += 60) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(paths.legacyUsage, source);
      const child = Bun.spawn([process.execPath, MAIN, "traces", "migrate"], { env: { ...process.env, ORCA_HOME: home }, stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(delay);
      child.kill("SIGKILL");
      await child.exited;
      if (existsSync(paths.legacyUsageStaging)) interrupted.push(readdirSync(home).sort().join(","));
      const resumed = await cli("migrate");
      expect(resumed.code, `${delay} ms: ${resumed.err}`).toBe(0);
      expect(existsSync(paths.legacyUsage) || existsSync(paths.legacyUsageStaging)).toBe(false);
      const verified = verifyMigrated(lines, linesOf(paths.traces).join("\n") + "\n");
      expect(verified.ok, `${delay} ms: ${verified.ok ? "" : verified.error}`).toBe(true);
    }
    expect(interrupted.length).toBeGreaterThan(0);
  }, 60_000);

  test("old and new writers appending during the migration all end up in traces.jsonl exactly once", async () => {
    writeFileSync(paths.legacyUsage, fixture(300));
    const before = fixture(300).split("\n").filter(line => line.trim().length > 0).length;
    const env = { ...process.env, ORCA_HOME: home };
    const old = (name: string) => Bun.spawn([process.execPath, "-e", `
      const { appendFileSync } = require("node:fs");
      for (let i = 0; i < 150; i++) { appendFileSync(${JSON.stringify(paths.legacyUsage)}, JSON.stringify({ kind: "tool", tag: "${name}-" + i }) + "\\n"); await Bun.sleep(2); }
    `], { env, stdout: "ignore", stderr: "inherit" });
    const fresh = (name: string) => Bun.spawn([process.execPath, "-e", `
      const { traceEvent, flushTraces } = await import(${JSON.stringify(TRACES)});
      for (let i = 0; i < 60; i++) { void traceEvent({ kind: "tool", traceId: null, spanId: "${name}-" + i, parentSpanId: null, conversation: null, agent: null, bubble: null,
        tool: "read", readOnly: true, ok: true, error: null, durationMs: 1, resultBytes: 0, truncated: false, savedToFile: false }); await Bun.sleep(3); }
      await flushTraces();
    `], { env, stdout: "ignore", stderr: "inherit" });
    const children = [old("old-a"), old("old-b"), fresh("new-a"), fresh("new-b"),
      Bun.spawn([process.execPath, MAIN, "traces", "migrate"], { env, stdout: "ignore", stderr: "inherit" })];
    expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0, 0, 0, 0]);
    await traceEvent({ kind: "tool", traceId: null, spanId: "last", parentSpanId: null, conversation: null, agent: null, bubble: null,
      tool: "read", readOnly: true, ok: true, error: null, durationMs: 1, resultBytes: 0, truncated: false, savedToFile: false });
    await flushTraces();
    expect(existsSync(paths.legacyUsage) || existsSync(paths.legacyUsageStaging)).toBe(false);
    const Row = z.looseObject({ tag: z.string().optional(), spanId: z.string().nullable() });
    const all = linesOf(paths.traces).map(line => Row.parse(json(line)));
    const tags = all.flatMap(row => row.tag !== undefined ? [row.tag] : row.spanId !== null ? [row.spanId] : []);
    const expected = [...["old-a", "old-b"].flatMap(name => Array.from({ length: 150 }, (_, i) => `${name}-${i}`)),
      ...["new-a", "new-b"].flatMap(name => Array.from({ length: 60 }, (_, i) => `${name}-${i}`)), "last"];
    expect(tags.sort()).toEqual(expected.sort());
    expect(all.length).toBe(before + expected.length);
  }, 60_000);

  test("a migration that cannot finish keeps usage.jsonl, says why and stops trying until orca traces migrate is run", async () => {
    const source = fixture(1);
    writeFileSync(paths.legacyUsage, source);
    mkdirSync(paths.traces);
    const failed = await cli("migrate");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("migration failed");
    expect(readFileSync(paths.legacyUsage, "utf8")).toBe(source);
    expect(existsSync(paths.tracesMigrationFailed)).toBe(true);
    expect((await cli("path")).err).toContain("usage.jsonl is not migrated");
    rmSync(paths.traces, { recursive: true });
    await traceEvent({ kind: "retry", traceId: null, spanId: null, parentSpanId: null, conversation: null, agent: null, bubble: null, provider: "anthropic", event: {} });
    expect(readFileSync(paths.legacyUsage, "utf8")).toBe(source);
    expect(linesOf(paths.traces)).toHaveLength(1);
    const fixed = await cli("migrate");
    expect(fixed.code).toBe(0);
    expect(existsSync(paths.legacyUsage)).toBe(false);
    expect(linesOf(paths.traces)).toHaveLength(source.split("\n").filter(line => line.length > 0).length + 1);
  });
});

describe("orca traces batching", () => {
  let home = "", previous: string | undefined;
  beforeEach(() => { previous = process.env.ORCA_HOME; home = mkdtempSync(join(tmpdir(), "orca-batching-")); process.env.ORCA_HOME = home; });
  afterEach(() => {
    if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  const model = (run: string, id: string, minute: number, tools: number, extra: object = {}) =>
    ({ v: 2, kind: "model", at: `2026-12-22T10:${String(minute).padStart(2, "0")}:00.000Z`, model: run === "r2" ? "b" : "a", purpose: "agent", ok: true, toolCalls: tools, spanId: id, parentSpanId: run, ...extra });
  const tool = (parent: string, readOnly: boolean) => ({ v: 2, kind: "tool", at: "2026-12-22T10:00:00.000Z", parentSpanId: parent, readOnly, tool: readOnly ? "read" : "edit" });

  test("counts tool calls per request and read-only batches that follow a read-only batch of the same run", async () => {
    const lines = [
      model("r1", "m2", 2, 1), tool("m2", true), model("r1", "m1", 1, 1), tool("m1", true),
      model("r1", "m3", 3, 1), tool("m3", false),
      model("r1", "m4", 4, 1), tool("m4", true),
      model("r1", "m5", 5, 0),
      model("r1", "m6", 6, 1), tool("m6", true),
      model("r2", "m7", 1, 2), tool("m7", true), tool("m7", true),
      model("r1", "m8", 7, 1, { ok: false }), model("r1", "m9", 8, 1, { purpose: "compaction" }),
      { v: 1, kind: "model", at: "2026-11-01T00:00:00.000Z", model: "a", purpose: "agent", ok: true, toolCalls: 1, id: "old" },
    ];
    writeFileSync(paths.traces, lines.map(line => JSON.stringify(line)).join("\n") + "\nnot json\n");
    const out: string[] = [];
    expect(await runTraces(["batching", "--json"], text => { out.push(text); }, () => {})).toBe(0);
    expect(json(out.join(""))).toEqual([
      { model: "all", requests: 7, toolCalls: 8, perRequest: 1.143, multi: 1, batches: 6, missed: 1, missedRate: 0.167 },
      { model: "a", requests: 6, toolCalls: 6, perRequest: 1, multi: 0, batches: 5, missed: 1, missedRate: 0.2 },
      { model: "b", requests: 1, toolCalls: 2, perRequest: 2, multi: 1, batches: 1, missed: 0, missedRate: 0 },
    ]);
    const table: string[] = [];
    expect(await runTraces(["batching"], text => { table.push(text); }, () => {})).toBe(0);
    expect(table.join("").split("\n")[1]).toBe("all    7         1.14           14%      6        1       17%");
  });
});

describe("a storage lock left without an owner", () => {
  let home = "", previous: string | undefined;
  beforeEach(() => { previous = process.env.ORCA_HOME; home = mkdtempSync(join(tmpdir(), "orca-lock-")); process.env.ORCA_HOME = home; });
  afterEach(() => {
    if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const live = JSON.stringify({ pid: process.pid, since: new Date().toISOString() });
  const cases: [string, (lock: string) => void, boolean][] = [
    ["an empty folder", lock => { mkdirSync(lock); }, true],
    ["an empty owner.json", lock => { mkdirSync(lock); writeFileSync(join(lock, "owner.json"), ""); }, true],
    ["a partial owner.json", lock => { mkdirSync(lock); writeFileSync(join(lock, "owner.json"), '{"pid":4'); }, true],
    ["a dead owner and a leftover takeover", lock => { mkdirSync(join(lock, "takeover"), { recursive: true }); writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: 999_999, since: new Date(0).toISOString() })); }, true],
    ["a live owner", lock => { mkdirSync(lock); writeFileSync(join(lock, "owner.json"), live); }, false],
    ["an owner.json it cannot read", lock => { mkdirSync(lock); writeFileSync(join(lock, "owner.json"), live); chmodSync(join(lock, "owner.json"), 0); }, false],
  ];
  for (const [label, leave, freed] of cases) {
    test(`${label}: ${freed ? "is taken over once it is a few seconds old" : "stays held however old"}`, async () => {
      const lock = join(home, "record.json.lock");
      leave(lock);
      expect(await tryStorageLock(lock, null)).toBeNull();
      const old = new Date(Date.now() - 60_000);
      for (const dir of [lock, join(lock, "takeover")]) if (existsSync(dir)) utimesSync(dir, old, old);
      let release = await tryStorageLock(lock, null);
      for (let attempt = 0; attempt < 3 && release === null; attempt++) release = await tryStorageLock(lock, null);
      expect(release !== null).toBe(freed);
      await release?.();
      if (freed) expect(await withStorageLock(lock, async () => "written")).toBe("written");
    });
  }
});

describe("taking over a stale storage lock", () => {
  const LOCK_MODULE = resolve(import.meta.dir, "../config/lock.ts");
  test("with a leftover takeover folder, 16 processes at once never hold it together and none of them fails", async () => {
    for (let trial = 0; trial < 3; trial++) {
      const dir = mkdtempSync(join(tmpdir(), "orca-lock-race-")), lock = join(dir, "shared.lock");
      try {
        mkdirSync(join(lock, "takeover"), { recursive: true });
        writeFileSync(join(lock, "owner.json"), trial === 1 ? "" : JSON.stringify({ pid: 999_999, since: new Date(0).toISOString() }));
        const old = new Date(Date.now() - 60_000);
        for (const folder of [join(lock, "takeover"), lock]) utimesSync(folder, old, old);
        const start = Date.now() + 400;
        const racers = Array.from({ length: 16 }, () => Bun.spawn([process.execPath, "-e", `
          const { tryStorageLock } = await import(${JSON.stringify(LOCK_MODULE)});
          while (Date.now() < ${start}) await Bun.sleep(1);
          for (const deadline = Date.now() + 8000; Date.now() < deadline;) {
            const release = await tryStorageLock(${JSON.stringify(lock)}, null);
            if (release !== null) {
              const from = Date.now();
              await Bun.sleep(150);
              const to = Date.now();
              await release();
              console.log(JSON.stringify([from, to]));
              process.exit(0);
            }
            await Bun.sleep(5);
          }
          console.log("timeout");
        `], { stdout: "pipe", stderr: "pipe" }));
        const results = await Promise.all(racers.map(async racer => ({ code: await racer.exited, out: (await new Response(racer.stdout).text()).trim(), err: (await new Response(racer.stderr).text()).trim() })));
        expect(results.filter(result => result.code !== 0 || result.err.length > 0)).toEqual([]);
        const held = results.map(result => z.tuple([z.number(), z.number()]).parse(json(result.out))).sort((a, b) => a[0] - b[0]);
        expect(held).toHaveLength(16);
        for (let i = 1; i < held.length; i++) expect(held[i]?.[0] ?? 0, `trial ${trial}`).toBeGreaterThanOrEqual(held[i - 1]?.[1] ?? 0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  }, 60_000);
});

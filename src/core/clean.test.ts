import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths, saveConfig } from "../config";
import { tempHome } from "../test/home";
import { applyPlan, planRows, scanStorage } from "./clean";
import { createConversation } from "./conversations";
import { PluginHost } from "./host/server";
import { definePlugin, noHooks, registerBuiltins } from "./plugins";

const home = tempHome("clean-scan");
const DAY = 86_400_000;
const git = (cwd: string, ...args: string[]): void => { Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd }); };
const plugin = (name: string, retention: boolean) => definePlugin({
  name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], provides: [], uses: [], emits: [], on: [], ui: null, background: null,
  retention: retention ? [{ tab: "things", archiveAfterDays: 7, purgeAfterDays: 14, settled: async () => [{ id: "old", at: new Date(Date.now() - 8 * DAY).toISOString() }], locate: async () => null, purge: async () => {} }] : [],
});
const builtin = (name: string, retention: boolean) => ({ name, dir: mkdtempSync(join(tmpdir(), `orca-${name}-`)), index: async () => ({ default: plugin(name, retention) }), ui: null, background: null });

describe("orca clean scans without starting plugin hosts", () => {
  const spawned = join(tmpdir(), `orca-spawned-${String(process.pid)}`);
  const recorder = join(tmpdir(), `orca-recorder-${String(process.pid)}.ts`);
  const before = { host: process.env.ORCA_HOST, self: process.env.ORCA_SELF };
  writeFileSync(recorder, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(spawned)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  afterAll(() => {
    if (before.host === undefined) delete process.env.ORCA_HOST; else process.env.ORCA_HOST = before.host;
    if (before.self === undefined) delete process.env.ORCA_SELF; else process.env.ORCA_SELF = before.self;
    rmSync(recorder, { force: true });
    rmSync(spawned, { force: true });
    registerBuiltins([]);
  });
  const spawns = (): number => existsSync(spawned) ? readFileSync(spawned, "utf8").split("\n").filter(line => line.length > 0).length : 0;

  test("many chats with a retention plugin start no `orca host`; a chat whose plugins keep nothing starts no host at all", async () => {
    process.env.ORCA_HOST = "process";
    process.env.ORCA_SELF = JSON.stringify([process.execPath, recorder]);
    registerBuiltins([builtin("keeper", true), builtin("plain", false)]);
    await saveConfig({ plugins: ["keeper"] });
    const chats = [];
    for (let n = 0; n < 25; n++) chats.push(await createConversation(home.path(), `chat ${String(n)}`));

    const loads = spyOn(PluginHost.prototype, "load");
    const first = await scanStorage();
    expect(spawns()).toBe(0);
    expect(loads).toHaveBeenCalledTimes(chats.length);
    expect(first.items.filter(entry => entry.action === "archive")).toHaveLength(chats.length);
    expect(planRows(first, false).map(row => row.disposition)).toContain("would archive: keeper things old, settled over 7 days ago");
    expect(chats.flatMap(chat => readdirSync(paths.conversation(chat.id)).filter(name => name === "host"))).toEqual([]);

    await saveConfig({ plugins: ["plain"] });
    loads.mockClear();
    const second = await scanStorage();
    expect(spawns()).toBe(0);
    expect(loads.mock.calls.length).toBeLessThanOrEqual(1);
    expect(second.items).toEqual([]);
    loads.mockRestore();

    await saveConfig({ plugins: ["keeper"] });
    const applied = await applyPlan(first);
    expect(applied.filter(row => row.disposition.startsWith("archived: ")).length).toBe(chats.length);
    expect(spawns()).toBe(0);
    await saveConfig({ plugins: [] });
  });

  test("a thousand-chat style scan with nothing to keep is bounded by cheap file checks, not by chats", async () => {
    registerBuiltins([builtin("plain", false)]);
    await saveConfig({ plugins: ["plain"] });
    for (let n = 0; n < 200; n++) await createConversation(home.path(), `bulk ${String(n)}`);
    const started = performance.now();
    const plan = await scanStorage();
    expect(performance.now() - started).toBeLessThan(5000);
    expect(spawns()).toBe(0);
    expect(plan.items.filter(entry => entry.action === "archive" || entry.action === "purge")).toEqual([]);
    await saveConfig({ plugins: [] });
  });
});

describe("orca clean applies a plan to worktrees", () => {
  test("a worktree edited or moved on after the preview is kept; an untouched one is removed and its repository pruned", async () => {
    const repo = join(home.path(), "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main"); writeFileSync(join(repo, "a"), "a"); git(repo, "add", "a"); git(repo, "commit", "-qm", "a");
    const gone = "c-00000042";
    mkdirSync(paths.worktrees(gone), { recursive: true });
    const trees = Object.fromEntries(["same", "dirty", "moved"].map(name => [name, join(paths.worktrees(gone), name)]));
    for (const [name, tree] of Object.entries(trees)) git(repo, "worktree", "add", "-q", "-b", name, tree);
    const plan = await scanStorage();
    expect(plan.items.filter(entry => entry.action === "worktree")).toHaveLength(3);

    writeFileSync(join(trees.dirty ?? "", "draft"), "unsaved");
    writeFileSync(join(trees.moved ?? "", "b"), "b"); git(trees.moved ?? "", "add", "b"); git(trees.moved ?? "", "commit", "-qm", "b");
    const results = await applyPlan(plan);
    const said = (name: string): string => results.find(row => row.path.endsWith(`/${name}`))?.disposition ?? "";
    expect(said("same")).toStartWith("removed: worktree same");
    expect(said("dirty")).toContain("kept: changed since preview, kept; it has uncommitted changes now");
    expect(said("moved")).toContain("kept: changed since preview, kept");
    expect(existsSync(trees.same ?? "")).toBe(false);
    expect(existsSync(trees.dirty ?? "") && existsSync(trees.moved ?? "")).toBe(true);
    expect(existsSync(paths.worktrees(gone))).toBe(true);
  });
});

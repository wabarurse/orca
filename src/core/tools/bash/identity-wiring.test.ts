import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProvider } from "../../../test/fake-provider";
import { tempHome } from "../../../test/home";
import { saveConfig } from "../../../config";
import { createConversation } from "../../conversations";
import { registerBuiltins } from "../../plugins/loader";
import { noLinks } from "../../plugins/testing";
import { defineBackground, definePlugin, noHooks, type Launch, type Runner } from "../../plugins/types";
import { launch } from "../../runner/runtime";
import { newRun } from "../../runner/runs";
import type { ToolContext } from "../registry";
import { bash } from "./bash";

const NOREPLY = "4242+octo@users.noreply.github.com";
const KEYS = ["PATH", "HOME", "EMAIL", "GH_HOST", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"];

describe("the agents' environment gets git's EMAIL fallback", () => {
  const home = tempHome("identity-wiring");
  const saved = new Map<string, string | undefined>();
  let root = "";
  let repo = "";

  beforeAll(() => {
    for (const key of KEYS) saved.set(key, process.env[key]);
    root = mkdtempSync(join(tmpdir(), "orca-wiring-"));
    repo = join(root, "repo");
    mkdirSync(join(root, "bin"));
    mkdirSync(repo);
    writeFileSync(join(root, "bin", "gh"), `#!/bin/sh\necho '{"login":"octo","id":4242}'\n`);
    chmodSync(join(root, "bin", "gh"), 0o755);
    writeFileSync(join(root, "global"), "[user]\n\tname = Tester\n");
    writeFileSync(join(root, "system"), "");
    process.env.PATH = `${join(root, "bin")}:${saved.get("PATH") ?? ""}`;
    process.env.HOME = root;
    process.env.GIT_CONFIG_GLOBAL = join(root, "global");
    process.env.GIT_CONFIG_SYSTEM = join(root, "system");
    for (const key of ["EMAIL", "GH_HOST", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo, env: process.env });
  });

  afterAll(() => {
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });

  test("the bash tool commits as the gh account without git config", async () => {
    const ctx: ToolContext = { conversation: "c-00000000", agent: "worker", role: "worker", branch: null, cwd: repo, data: home.path(), trusted: false, pluginSkills: [], guard: [],
      callId: "call", signal: new AbortController().signal, model: "fake-model", provider: fakeProvider([]), settings: null,
      runtime: { spawn: async () => { throw new Error("no spawn"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false }, links: noLinks };
    const shown = await bash.run({ command: "git commit --allow-empty -q -m x && git log -1 --format='%ae %ce'" }, ctx);
    expect(shown).toBe(`${NOREPLY} ${NOREPLY}`);
  });

  test("a launched agent's env carries EMAIL and no GIT_AUTHOR or GIT_COMMITTER variable", async () => {
    const seen: Launch[] = [];
    const runner: Runner = { name: "capture", start: async launched => { seen.push(launched); return { handle: "h", pid: null }; }, alive: async () => [], stop: async () => undefined, attach: async () => ({ ok: false, error: "fake" }) };
    registerBuiltins([{ name: "capture", dir: join(root, "capture"), index: async () => ({ default: definePlugin({ name: "capture", description: "capture", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
      ui: null, background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner, stop: null, remove: null }) }) }]);
    try {
      await saveConfig({ plugins: ["capture"], runner: "capture" });
      const chat = await createConversation(home.path(), "wiring");
      const record = newRun({ conversation: chat.id, agent: "worker-a", role: "worker", bundle: "worker", branch: "a", runner: "capture" });
      const result = await launch(record, repo, []);
      expect(result.ok).toBe(true);
      expect(seen[0]?.env.EMAIL).toBe(NOREPLY);
      expect(Object.keys(seen[0]?.env ?? {}).filter(key => key.startsWith("GIT_AUTHOR") || key.startsWith("GIT_COMMITTER") || key.startsWith("GIT_CONFIG_KEY"))).toEqual([]);
    } finally {
      registerBuiltins([]);
    }
  });
});

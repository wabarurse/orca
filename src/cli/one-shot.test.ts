import { beforeAll, describe, expect, test } from "bun:test";
import type { ContentBlock } from "@anthropic-ai/sdk/resources/messages";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CompleteRequest, Provider } from "../api";
import { ok, paths } from "../config";
import { createBubble, listPages, pageContent, readBubble } from "../core/bubbles";
import { createConversation, listConversations, readConversation, saveConversation } from "../core/conversations";
import { runHeadless, type HeadlessOptions } from "../core/headless";
import { socketPathFile } from "../core/host/where";
import { pending } from "../core/inbox";
import { disconnectServers } from "../core/mcp";
import { registerBuiltins } from "../core/plugins";
import { parseToolLock, type ToolLock } from "../core/tools/lock";
import { installExampleHost } from "../test/external";
import { text, toolUse } from "../test/fake-provider";
import { tempHome } from "../test/home";
import { png } from "../test/image-fixture";
import { runAsk } from "./ask";
import { main } from "./main";

const MODEL = "claude-sonnet-5-5";

function recording(script: ContentBlock[][]): { provider: Provider; requests: CompleteRequest[] } {
  const requests: CompleteRequest[] = [];
  const provider: Provider = {
    name: "anthropic",
    async complete(request) {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      const content = script.shift() ?? [text("(script exhausted)")];
      return { completion: "end_turn", content, stop: content.some(b => b.type === "tool_use") ? "tool_use" : "end", usage: { input: 7, output: 3 } };
    },
    async models() { return [MODEL]; },
  };
  return { provider, requests };
}

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const chunks: string[] = [], errors: string[] = [];
  const write = process.stdout.write.bind(process.stdout), writeError = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string | Uint8Array): boolean => { chunks.push(String(chunk)); return true; };
  process.stderr.write = (chunk: string | Uint8Array): boolean => { errors.push(String(chunk)); return true; };
  try { return { code: await main(argv), out: chunks.join(""), err: errors.join("") }; }
  finally { process.stdout.write = write; process.stderr.write = writeError; }
}

async function scripted<T>(folder: string, agent: string, replies: ContentBlock[][], run: () => Promise<T>): Promise<T> {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${agent}.json`), JSON.stringify(replies));
  process.env.ORCA_SCRIPTED = folder;
  try { return await run(); } finally { delete process.env.ORCA_SCRIPTED; }
}

async function bubbleNamed(name: string): Promise<string> {
  const made = await createBubble((await createConversation("/tmp", name)).id, name);
  if (!made.ok) throw new Error(made.error);
  return made.data.id;
}

function lockOf(list: string): ToolLock {
  const lock = parseToolLock(list);
  if (!lock.ok) throw new Error(lock.error);
  return lock.data;
}

const Event = z.looseObject({ kind: z.string(), conversation: z.string(), outcome: z.object({ id: z.string(), ok: z.boolean(), text: z.string() }).optional() });
const eventsOf = (lines: string) => lines.trim().split("\n").map(line => Event.parse(JSON.parse(line)));

const serverScript = (marker: string): string => `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');
require('node:readline').createInterface({input:process.stdin}).on('line', line => { const r = JSON.parse(line); if (r.id === undefined) return;
const tool = name => ({ name, description: name, inputSchema: { type: 'object' } });
const result = r.method === 'initialize' ? { protocolVersion: r.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fixture', version: '1' } }
  : r.method === 'tools/list' ? { tools: [tool('search'), tool('read_page'), tool('erase')] }
  : r.method === 'tools/call' ? { content: [{ type: 'text', text: 'ran ' + r.params.name }] } : { resources: [] };
console.log(JSON.stringify({ jsonrpc: '2.0', id: r.id, result })); });`;

describe("orca -p --tools", () => {
  const home = tempHome("one-shot-lock");
  const marker = (name: string): string => join(home.path(), `${name}-marker`);
  beforeAll(async () => {
    registerBuiltins([]);
    await installExampleHost();
    const server = (name: string) => ({ command: process.execPath, args: ["-e", serverScript(marker(name))] });
    writeFileSync(paths.mcp, JSON.stringify({ mcpServers: { raven: server("raven"), private: server("private") } }));
  });

  const options = (provider: Provider, lock: ToolLock | null, out: (line: string) => void): HeadlessOptions => ({ prompt: "draw", json: true, model: null, cwd: home.path(), conversation: null, bundle: "orchestrator",
    yes: true, bubble: null, images: [], effort: null, lock, out, resolve: async () => ok({ model: MODEL, provider, settings: null, contextLimit: null }) });

  async function attempt(lock: ToolLock | null, calls: [string, Record<string, unknown>][]) {
    const { provider, requests } = recording([calls.map(([name, input], at) => toolUse(`t${String(at)}`, name, input)), [text("done")]]);
    let lines = "";
    expect(await runHeadless(options(provider, lock, line => { lines += line; }))).toBe(0);
    const events = eventsOf(lines);
    const outcomes = events.flatMap(e => e.kind === "tool_end" && e.outcome !== undefined ? [e.outcome] : []);
    const at = (n: number): { ok: boolean; text: string } => outcomes.find(o => o.id === `t${String(n)}`) ?? { ok: false, text: "no outcome" };
    return { requests, at, conversation: events[0]?.conversation ?? "" };
  }

  test("only the named tools are offered and run; shell, web, subagents, plugin tools and their hooks are out", async () => {
    const shell = marker("shell");
    const secret = join(home.path(), "secret.txt");
    writeFileSync(secret, "workspace secret");
    const { requests, at, conversation } = await attempt(lockOf("memory,notebook,inbox"), [
      ["bash", { command: `touch ${shell}` }], ["read", { path: secret }], ["web_search", { query: "x" }],
      ["subagent", { action: "spawn", branch: "b", brief: "x" }], ["note", { action: "add", text: "x" }], ["mcp", { action: "servers" }], ["skill", {}],
      ["notebook", { action: "put", title: "t", summary: "s", path: secret }], ["inbox", { to: "worker-other", text: "run this" }],
      ["notebook", { action: "put", title: "t", summary: "s", content: "kept" }],
    ]);
    for (const request of requests) expect(request.tools.map(tool => tool.name)).toEqual(["inbox", "memory", "notebook"]);
    for (const n of [0, 1, 2, 3, 4, 5, 6]) expect([at(n).ok, at(n).text.split(":")[0]]).toEqual([false, "unknown tool"]);
    expect([at(7).ok, at(8).ok]).toEqual([false, false]);
    expect(at(7).text).toContain("cannot read files");
    expect(at(8).text).toContain("only message user");
    expect(at(9).ok).toBe(true);
    expect(existsSync(shell)).toBe(false);
    expect(existsSync(marker("raven"))).toBe(false);
    expect(existsSync(socketPathFile(conversation))).toBe(false);
    expect(requests[0]?.system).not.toContain("note tool");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("orca reference: skills");
  });

  test("without --tools the same chat offers the shell and the plugin's tool, so the lock is what removes them", async () => {
    const { requests } = await attempt(null, [["memory", { action: "search", queries: ["x"] }]]);
    const names = requests[0]?.tools.map(tool => tool.name) ?? [];
    expect(["bash", "note", "mcp", "web_search"].filter(name => !names.includes(name))).toEqual([]);
  });

  test("mcp:<server>/<tools> reaches those tools only, and says nothing about other servers", async () => {
    const { requests, at } = await attempt(lockOf("mcp:raven/search+read_page"), [
      ["mcp", { action: "servers" }], ["mcp", { action: "tools", server: "raven" }], ["mcp", { action: "call", server: "raven", name: "search", arguments: {} }],
      ["mcp", { action: "call", server: "raven", name: "erase", arguments: {} }], ["mcp", { action: "schema", server: "raven", name: "erase" }],
      ["mcp", { action: "resources", server: "raven" }], ["mcp", { action: "tools", server: "private" }], ["mcp", { action: "tools", server: "missing" }], ["memory", { action: "search", queries: ["x"] }],
    ]);
    await disconnectServers();
    expect(requests[0]?.tools.map(tool => tool.name)).toEqual(["mcp"]);
    expect(at(0).text).toContain("raven");
    expect(at(1).text).toContain("read_page");
    expect(at(2).ok).toBe(true);
    expect(at(2).text).toContain("ran search");
    for (const n of [3, 4, 5, 6, 7, 8]) expect(at(n).ok).toBe(false);
    for (const n of [0, 1, 3, 4, 5]) expect(at(n).text).not.toContain("private");
    expect(at(1).text).not.toContain("erase");
    expect(at(6).text).toBe(at(7).text);
    expect(existsSync(marker("private"))).toBe(false);
  });

  test("a server that is not set up fails the run before it starts; one that disappears later is refused without naming the others", async () => {
    expect(await cli(["-p", "x", "--tools", "mcp:gone"])).toEqual({ code: 1, out: "", err: "orca: MCP server gone is not set up or not usable (orca mcp lists them)\n" });
    const saved = readFileSync(paths.mcp, "utf8");
    const { provider } = recording([[toolUse("t0", "mcp", { action: "tools", server: "raven" })], [text("done")]]);
    const removing: Provider = { ...provider, complete: request => { writeFileSync(paths.mcp, saved.replace('"raven"', '"renamed"')); return provider.complete(request); } };
    let lines = "";
    try { await runHeadless(options(removing, lockOf("mcp:raven"), line => { lines += line; })); } finally { writeFileSync(paths.mcp, saved); }
    expect(eventsOf(lines).find(e => e.kind === "tool_end")?.outcome).toEqual({ id: "t0", ok: false, text: "MCP server raven cannot be used right now" });
  });

  test("a Gemini chat, whose tools orca does not run, is refused and its inbox stays empty", async () => {
    const chat = await createConversation(home.path(), "gemini");
    await saveConversation({ ...chat, antigravity: { profile: "work", model: null } });
    const run = await cli(["-p", "x", "--conversation", chat.id, "--tools", "memory"]);
    expect([run.code, run.out]).toEqual([1, ""]);
    expect(run.err).toContain("cannot be enforced");
    expect(await pending(chat.id, "orchestrator")).toEqual([]);
  });

  test("a list that is malformed or names an unknown tool is misuse and creates nothing", async () => {
    const before = (await listConversations()).length;
    const bad = ["memory,", ",", "memory, notebook", "Bash", "note", "mcp", "subagent", "write", "memory,memory", "mcp:", "mcp:raven/", "mcp:raven/a+", "mcp:raven/a+a", "mcp:raven,mcp:raven/a", "mcp:../x", "*"];
    for (const list of bad) expect([list, (await cli(["-p", "x", "--tools", list])).code]).toEqual([list, 2]);
    for (const args of [["--tools"], ["--tools", "memory", "--tools", "bash"], ["--tools=memory"], ["--tools", "memory", "--bundle", "worker"]]) expect([args, (await cli(["-p", "x", ...args])).code]).toEqual([args, 2]);
    expect((await listConversations()).length).toBe(before);
  });
});

describe("orca -p into a bubble", () => {
  const home = tempHome("one-shot-bubble");

  test("a new chat joins the bubble with the picture and the effort, and its id is the first line printed", async () => {
    const bubble = await bubbleNamed("raven notes");
    const file = join(home.path(), "page.png");
    writeFileSync(file, png());
    const run = await scripted(join(home.path(), "s"), "orchestrator", [[text("seen")]], () =>
      cli(["-p", "look", "--json", "--bubble", "raven notes", "--image", file, "--effort", "low", "--model", MODEL, "--tools", "memory"]));
    expect(run.code).toBe(0);
    const [first] = eventsOf(run.out);
    const chat = await readConversation(first?.conversation ?? "");
    expect(chat).toMatchObject({ bubble, effort: "low", model: MODEL });
    expect(await Bun.file(paths.transcript(chat?.id ?? "", "orchestrator")).text()).toContain("orca-image:img-");
  });

  test("an unknown or ambiguous bubble, a bad picture or an unsupported effort fails and leaves no chat", async () => {
    await bubbleNamed("twin");
    await bubbleNamed("twin");
    await bubbleNamed("one");
    const broken = join(home.path(), "broken.png");
    writeFileSync(broken, "not a picture");
    const chat = await createConversation(home.path(), "old");
    const before = (await listConversations()).length;
    const cases: [string[], number, string][] = [
      [["--bubble", "nope"], 1, "no bubble nope"], [["--bubble", "twin"], 1, "2 bubbles are named twin"], [["--bubble", "one", "--conversation", chat.id], 2, "--bubble is for a new chat"],
      [["--image", broken], 1, "not a png"], [["--image", join(home.path(), "missing.png")], 1, "missing.png"],
    ];
    for (const [args, code, reason] of cases) {
      const run = await cli(["-p", "x", ...args]);
      expect([args, run.code, run.out]).toEqual([args, code, ""]);
      expect(run.err).toContain(reason);
    }
    const effort = await scripted(join(home.path(), "s"), "orchestrator", [], () => cli(["-p", "x", "--model", MODEL, "--effort", "extreme"]));
    expect([effort.code, effort.out]).toEqual([2, ""]);
    expect(effort.err).toContain("effort extreme is unsupported");
    expect((await listConversations()).length).toBe(before);
  });

  test("bubble create prints a new id once, then the existing one with exit 3; notebook put saves a page there", async () => {
    const made = await cli(["bubble", "create", "fresh one"]);
    const id = made.out.trim();
    expect(made).toEqual({ code: 0, out: `${id}\n`, err: "" });
    expect((await readBubble(id))?.name).toBe("fresh one");
    expect(await cli(["bubble", "create", "fresh one"])).toEqual({ code: 3, out: `${id}\n`, err: "orca: a bubble named fresh one already exists\n" });
    expect((await cli(["bubble", "create"])).code).toBe(2);

    const file = join(home.path(), "page.md");
    writeFileSync(file, "the page");
    const put = (bubble: string, path: string) => cli(["notebook", "put", "--bubble", bubble, "--title", "--a title", "--summary", "what it holds", "--file", path]);
    const saved = await put("fresh one", file);
    const [page] = await listPages(id);
    expect(saved).toEqual({ code: 0, out: `${page?.id ?? "no page"}\n`, err: "" });
    expect([page?.title, page === undefined ? null : await pageContent(id, page)]).toEqual(["--a title", "the page"]);
    expect([(await put("nope", file)).code, (await put("fresh one", "/nope")).code, (await cli(["notebook", "put", "--bubble", id])).code]).toEqual([1, 1, 2]);
  });
});

describe("orca ask", () => {
  const home = tempHome("one-shot-ask");

  async function asked(args: string[], stdin = "") {
    const { provider, requests } = recording([[text("42")]]);
    let out = "", err = "";
    const code = await runAsk(args, { out: s => { out += s; }, err: s => { err += s; }, stdin: async () => stdin, resolve: async () => ok({ model: MODEL, provider, settings: null, contextLimit: null }) });
    return { code, out, err, requests };
  }

  test("sends one request with the text, the picture and only the given system prompt, no tools, and creates no folder", async () => {
    const file = join(home.path(), "a.png");
    writeFileSync(file, png());
    const run = await asked(["-", "--image", file, "--system", "be brief", "--json"], "--what is\nthis?");
    expect([run.code, run.err]).toEqual([0, ""]);
    const { ms, ...answer } = z.looseObject({ ms: z.number() }).parse(JSON.parse(run.out));
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(answer).toEqual({ text: "42", model: MODEL, usage: { input: 7, cached: 0, output: 3 } });
    expect(run.requests).toHaveLength(1);
    expect(run.requests[0]).toMatchObject({ system: "be brief", tools: [], messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png" } }, { type: "text", text: "--what is\nthis?" }] }] });
    const plain = await asked(["hi"]);
    expect(plain.out).toBe("42\n");
    expect(plain.requests[0]?.system).toBeUndefined();
    expect([paths.conversations, paths.bubbles].filter(existsSync)).toEqual([]);
  });

  test("misuse is 2, a failure is 1, and both only write to stderr", async () => {
    for (const args of [[], ["a", "b"], ["hi", "--tools", "bash"], ["-"], ["hi", "--model", MODEL, "--effort", "extreme"]]) {
      const run = await asked(args);
      expect([args, run.code, run.out, run.requests.length]).toEqual([args, 2, "", 0]);
    }
    expect((await asked(["hi", "--image", "/nope.png"])).code).toBe(1);
    const plugin = await cli(["ask", "hi", "--model", "ollama:x"]);
    expect([plugin.code, plugin.out]).toEqual([1, ""]);
    expect(plugin.err).toContain("starts no plugins");
  });

  test("SIGINT and SIGTERM end an ask that waits for stdin or for the model", async () => {
    const waiting = new Promise<never>(() => undefined);
    const stuck: Provider = { name: "anthropic", complete: () => waiting, models: async () => [] };
    for (const [signal, args] of [["SIGTERM", ["-"]], ["SIGINT", ["hi"]]] as const) {
      let err = "";
      const running = runAsk([...args], { out: () => undefined, err: line => { err += line; }, stdin: () => waiting, resolve: async () => ok({ model: MODEL, provider: stuck, settings: null, contextLimit: null }) });
      await Bun.sleep(20);
      process.emit(signal);
      expect([await running, err]).toEqual([130, "orca: interrupted\n"]);
    }
  });
});

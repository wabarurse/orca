import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { saveClaudeTokens } from "../api/auth/claude";
import { saveCodexTokens } from "../api/auth/codex";
import { writeStored } from "../api/auth";
import { loadConfig, ok, paths, saveConfig } from "../config";
import { command } from "../core/commands";
import { createConversation, readConversation, saveConversation } from "../core/conversations";
import { MODEL_LIST_WAIT_MS } from "../core/settings";
import { missingAccount } from "../core/missing-account";
import { fakeCodexTokens } from "../test/codex";
import { tempHome } from "../test/home";
import { App, enter, type AppDeps } from "./app";
import type { screens } from "./components";
import { openTuiTerminal, type Proc } from "./otui/terminal";

const WELCOME = "welcome to orca. log in to get started.";
const CLAUDE = { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 };

describe("the first start", () => {
  const home = tempHome("first-login");
  const realFetch = globalThis.fetch;
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SSH_CONNECTION;
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function providers(refuse = false, lists: "listed" | "refused" | "silent" = "listed"): void {
    const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) return realFetch(input, init);
      if (url.includes("/oauth/token")) return refuse ? new Response("no", { status: 403 })
        : Response.json({ access_token: url.includes("openai") ? fakeCodexTokens().accessToken : "test-access", refresh_token: "test-refresh", expires_in: 3600, token_type: "Bearer" });
      if (url.includes("/models") && lists === "refused") return new Response("no", { status: 403 });
      if (url.includes("/models") && lists === "silent") return new Promise<Response>(() => undefined);
      if (url.includes("chatgpt.com")) return Response.json({ models: ["gpt-first", "gpt-second"].map((slug, priority) => ({ slug, priority, visibility: "list" })) });
      if (url.includes("api.anthropic.com/v1/models")) return Response.json({ data: [], has_more: false });
      return new Response("not found", { status: 404 });
    };
    globalThis.fetch = Object.assign(fake, { preconnect: () => undefined });
  }

  function freshHome(): string {
    const previous = process.env.ORCA_HOME;
    const root = mkdtempSync(join(home.path(), "h-"));
    process.env.ORCA_HOME = root;
    cleanups.push(() => { process.env.ORCA_HOME = previous; });
    return join(root, "project");
  }

  async function begin(directory: string, conversation: string | null = null, size = { width: 80, height: 24 }) {
    const setup = await createTestRenderer(size);
    setup.renderer.setTerminalTitle = () => undefined;
    const proc: Proc = { on: () => undefined, off: () => undefined, exit: () => undefined, stderr: { write: () => true }, quiet: () => undefined, stop: () => undefined };
    const opened = openTuiTerminal(async () => ({ renderer: setup.renderer, raw: () => true }), { isTTY: true }, { write: () => true, columns: size.width, rows: size.height, isTTY: true }, proc);
    if (!opened.ok) throw new Error(opened.error);
    const terminal = opened.data;
    const drawn: screens.Screen[] = [];
    const paint = terminal.show.bind(terminal);
    terminal.show = screen => { drawn.push(screen); paint(screen); };
    const copied: string[] = [], browsed: string[] = [], started: string[] = [], exits: number[] = [];
    const deps: AppDeps = { terminal, directory, conversation, now: () => Date.now(), clipboard: async () => ({ ok: false, error: "none" }), pasteText: async () => ({ ok: false, error: "none" }),
      ensureDaemon: async id => { started.push(id); return ok(0); }, copy: async text => { copied.push(text); return ok(null); }, openUrl: async url => { browsed.push(url); return ok(null); }, open: async () => {}, stopAgents: async () => [],
      exit: code => { exits.push(code); }, missingAccount: id => missingAccount(id, null), newTab: async () => ({ ok: false, error: "none" }), tab: null };
    const app = new App(deps);
    cleanups.push(() => { app.stop(); });
    const entered = enter(app, deps);
    await terminal.launched;
    const frame = async (): Promise<string> => { await setup.renderOnce(); return setup.captureCharFrame(); };
    const shows = async (wanted: string): Promise<string> => {
      let text = await frame();
      for (let waited = 0; waited < 6000 && !text.includes(wanted); waited += 30) { await Bun.sleep(30); text = await frame(); }
      expect(text).toContain(wanted);
      return text;
    };
    const press = async (key: "RETURN" | "ESCAPE" | "ARROW_DOWN"): Promise<void> => { setup.mockInput.pressKey(key); await Bun.sleep(80); };
    const clickOn = async (text: string): Promise<void> => {
      const lines = (await frame()).split("\n");
      const row = lines.findIndex(line => line.includes(text));
      await setup.mockMouse.click((lines[row] ?? "").indexOf(text) + 2, row);
      await Bun.sleep(80);
    };
    return { app, entered, setup, drawn, copied, browsed, started, exits, frame, shows, press, clickOn };
  }

  async function finishInBrowser(frame: string, denied = false): Promise<void> {
    const link = /http:\/\/localhost:\d+\/login\/[\w-]+/.exec(frame)?.[0] ?? "";
    const redirect = await realFetch(link.replace("localhost", "127.0.0.1"), { redirect: "manual" });
    const query = new URL(redirect.headers.get("location") ?? "").searchParams;
    const callback = new URL((query.get("redirect_uri") ?? "").replace("localhost", "127.0.0.1"));
    callback.search = new URLSearchParams({ state: query.get("state") ?? "", ...(denied ? { error: "access_denied" } : { code: "x" }) }).toString();
    await realFetch(callback);
  }

  const chats = (): string[] => existsSync(paths.conversations) ? readdirSync(paths.conversations) : [];
  const gone = async (): Promise<void> => { for (let waited = 0; waited < 3000 && chats().length > 0; waited += 30) await Bun.sleep(30); expect(chats()).toEqual([]); };
  const google = (): void => {
    const file = join(paths.runtime, "auth", "antigravity-profiles.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ profiles: ["me"], selected: "me" }));
  };
  const chatScreens = (drawn: screens.Screen[]): number => drawn.filter(screen => screen.kind === "page" || screen.header !== null).length;

  test("shows only the login screen, creates nothing, and after chatgpt goes to the bubble picker and a chat on that account's first model", async () => {
    providers();
    const project = freshHome();
    const t = await begin(project);
    const first = await t.shows(WELCOME);
    for (const row of ["log in with claude (anthropic)", "log in with chatgpt (openai)", "other ways to log in", "ctrl+c quits"]) expect(first).toContain(row);
    const edges = first.split("\n").filter(line => line.includes(WELCOME)).map(line => [line.indexOf(WELCOME), line.length - line.trimEnd().length]);
    expect(edges).toEqual([[20, 21]]);
    expect(Math.min(...first.split("\n").filter(line => line.includes("##")).map(line => line.search(/\S/)))).toBe(20);
    expect(first).not.toContain("ctx");
    await t.press("ARROW_DOWN");
    await t.press("RETURN");
    await finishInBrowser(await t.shows("waiting for login…"));
    await t.shows("press enter to continue");
    expect({ chats: chats(), started: t.started, chatScreens: chatScreens(t.drawn) }).toEqual({ chats: [], started: [], chatScreens: 0 });
    await t.press("RETURN");
    await t.entered;
    expect(await t.shows("bubble for this chat")).toContain("openai:default · gpt-first");
    expect((await loadConfig()).model).toBe("gpt-first");
    expect((await readConversation(t.app.conversationId()))?.directory).toBe(project);
  });

  test("a click starts the claude login; esc and a refused login lead back to the choice, which works again and keeps the default model", async () => {
    providers();
    const t = await begin(freshHome());
    await t.shows(WELCOME);
    await t.clickOn("log in with claude");
    await t.shows("waiting for login…");
    await t.press("ESCAPE");
    expect(await t.shows(WELCOME)).not.toContain("cancelled");
    await t.press("RETURN");
    await finishInBrowser(await t.shows("waiting for login…"), true);
    expect(await t.shows("cancelled or denied; try logging in again.")).toContain(WELCOME);
    providers(true);
    await t.press("RETURN");
    await finishInBrowser(await t.shows("waiting for login…"));
    expect(await t.shows("http 403")).toContain(WELCOME);
    providers();
    await t.press("RETURN");
    await finishInBrowser(await t.shows("waiting for login…"));
    await t.shows("press enter to continue");
    await t.press("RETURN");
    expect(await t.shows("bubble for this chat")).toContain("anthropic:default · claude-sonnet-5-5");
  });

  test("over ssh the whole block shows at 80x24, centred, and its command and link copy without the indent; no browser opens", async () => {
    providers();
    process.env.SSH_CONNECTION = "100.70.1.1 50000 100.80.12.7 22";
    for (const [width, height, logo] of [[80, 24, false], [130, 40, true], [40, 24, false]] as const) {
      const t = await begin(freshHome(), null, { width, height });
      await t.press("RETURN");
      const frame = await t.shows("waiting for login…");
      const lines = frame.split("\n").map(line => line.trimEnd());
      const at = (text: string): number => lines.findIndex(line => line.includes(text));
      expect(frame.includes("####")).toBe(logo);
      expect(frame).toContain("esc goes back");
      const command = at("ssh -NL"), link = at("http://localhost");
      for (const part of ["1. on your own", "2. keep it open", "3. log in there"]) expect(at(part)).toBeGreaterThan(0);
      if (width >= 80) {
        const title = lines.findIndex(line => line.trim() === "log in with claude");
        expect([command - title, link - title, at("waiting for login") - title]).toEqual([4, 8, 15]);
        for (const row of [title + 1, command - 1, command + 1, link - 1, link + 1]) expect(lines[row]).toBe("");
        const block = lines.slice(title, at("waiting for login") + 1).filter(line => line.length > 0);
        const left = Math.min(...block.map(line => line.search(/\S/))), right = width - Math.max(...block.map(line => line.length));
        expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
      }
      for (const [row, copy] of [[command, /^ssh -NL 53692:localhost:53692 \S+@100\.80\.12\.7$/], [link, /^http:\/\/localhost:53692\/login\/[\w-]+$/]] as const) {
        const before = t.copied.length;
        await t.setup.mockMouse.drag(0, row, width - 1, row + (width < 80 && row === command ? 1 : 0));
        for (let waited = 0; waited < 2000 && t.copied.length === before; waited += 30) await Bun.sleep(30);
        expect(t.copied.at(-1)?.trimEnd()).toMatch(copy);
      }
      expect(t.browsed).toEqual([]);
      await t.press("ESCAPE");
      await t.shows("log in to get started.");
      t.app.stop();
    }
  });

  test("at the desk the browser opens and the text is the short one", async () => {
    providers();
    const t = await begin(freshHome());
    await t.press("RETURN");
    const frame = await t.shows("waiting for login…");
    expect(frame).toContain("opened your browser, log in there.");
    expect(frame).toContain("####");
    expect(frame).not.toContain("ssh");
    expect(t.browsed).toHaveLength(1);
    await t.press("ESCAPE");
  });

  test("narrow and wide: the logo shrinks and then goes, the choices stay", async () => {
    for (const [width, height, logo] of [[130, 40, true], [40, 24, true], [30, 24, false], [80, 9, false]] as const) {
      const t = await begin(freshHome(), null, { width, height });
      const frame = await t.shows("log in with chatgpt");
      for (const text of ["log in with claude", "other ways to log in", "ctrl+c quits"]) expect(frame).toContain(text);
      expect(frame.includes("####")).toBe(logo);
      t.app.stop();
    }
  });

  test("other ways lists the /login choices, takes a hidden key, and going back or quitting leaves no chat behind", async () => {
    const t = await begin(freshHome());
    await t.shows(WELCOME);
    await t.clickOn("other ways to log in");
    const list = await t.shows("API key");
    for (const text of ["gemini", "claude subscription", "esc goes back"]) expect(list).toContain(text);
    await t.clickOn("anthropic   API key");
    await t.shows("API key for anthropic:default");
    await t.setup.mockInput.typeText("secret-key");
    expect(await t.shows("••••••••••")).not.toContain("secret-key");
    await t.press("ESCAPE");
    await t.shows("other ways to log in");
    await t.press("ESCAPE");
    await t.shows(WELCOME);
    await gone();
    await t.clickOn("other ways to log in");
    await t.shows("API key");
    expect(chats()).toHaveLength(1);
    t.setup.mockInput.pressCtrlC();
    for (let waited = 0; waited < 5000 && t.exits.length === 0; waited += 50) await Bun.sleep(50);
    expect(t.exits).toEqual([0]);
    expect(chats()).toEqual([]);
  });

  test("an api key saved through other ways still leads to the bubble picker", async () => {
    providers();
    const t = await begin(freshHome());
    await t.shows(WELCOME);
    await t.clickOn("other ways to log in");
    await t.shows("API key");
    await t.clickOn("anthropic   API key");
    await t.shows("API key for anthropic:default");
    await t.setup.mockInput.typeText("test-key");
    await t.press("RETURN");
    await t.shows("press enter to continue");
    await t.press("RETURN");
    expect(await t.shows("bubble for this chat")).toContain("anthropic:default · claude-sonnet-5-5");
    expect(chats()).toEqual([t.app.conversationId()]);
  });

  test("a login in another terminal moves the screen on, also while this one waits for the browser", async () => {
    providers();
    for (const waiting of [false, true]) {
      const t = await begin(freshHome());
      await t.shows(WELCOME);
      if (waiting) { await t.press("RETURN"); await t.shows("waiting for login…"); }
      await saveCodexTokens("work", fakeCodexTokens());
      await saveConfig({ openaiAccount: "work" });
      await t.shows("press enter to continue");
      await t.press("RETURN");
      expect(await t.shows("bubble for this chat")).toContain("openai:work · gpt-first");
      t.app.stop();
    }
  }, 15_000);

  for (const [failure, lists] of [["is refused", "refused"], ["never answers", "silent"]] as const) {
    test(`when the model list ${failure}, the chat still opens on a built-in model of the provider that signed in`, async () => {
      const wait = globalThis.setTimeout;
      globalThis.setTimeout = new Proxy(wait, { apply: (target, self, args: unknown[]): unknown => Reflect.apply(target, self, args[1] === MODEL_LIST_WAIT_MS ? [args[0], 50] : args) });
      cleanups.push(() => { globalThis.setTimeout = wait; });
      const cases = [
        { before: "claude-sonnet-5-5", sign: () => saveCodexTokens("default", fakeCodexTokens()), account: "openai:default", model: "gpt-6-astra" },
        { before: "gpt-5.5", sign: () => saveClaudeTokens("default", CLAUDE), account: "anthropic:default", model: "claude-sonnet-5-5" },
      ];
      for (const { before, sign, account, model } of cases) for (const given of [false, true]) {
        providers(false, lists);
        const project = freshHome();
        await saveConfig({ model: before });
        if (given) await saveConversation({ ...await createConversation(project, "given"), model: before });
        const t = await begin(project);
        await t.shows(WELCOME);
        await sign();
        expect((await t.shows("press enter to continue"))).toContain(`start on ${model},`);
        await t.press("RETURN");
        await t.entered;
        expect(await t.shows(`${account} · ${model}`)).not.toContain("not signed in");
        expect((await loadConfig()).model).toBe(model);
        t.app.stop();
      }
    }, 30_000);
  }

  test("what the login command says, like a warning, is shown before the chat opens", async () => {
    const t = await begin(freshHome());
    await t.shows(WELCOME);
    const login = command("login");
    if (login === null) throw new Error("no login command");
    const { run } = login;
    cleanups.push(() => { login.run = run; });
    login.run = async () => { await saveClaudeTokens("default", CLAUDE); return ok("ollama:default saved. its context is small, set OLLAMA_CONTEXT_LENGTH"); };
    await t.press("RETURN");
    await t.shows("press enter to continue");
    await t.shows("set OLLAMA_CONTEXT_LENGTH");
  });

  test("two quick enters on other ways make one chat, and ctrl+c right after esc waits until it is gone", async () => {
    const t = await begin(freshHome());
    await t.shows(WELCOME);
    await t.press("ARROW_DOWN");
    await t.press("ARROW_DOWN");
    t.setup.mockInput.pressKey("RETURN");
    t.setup.mockInput.pressKey("RETURN");
    await t.shows("API key");
    await Bun.sleep(200);
    expect(chats()).toHaveLength(1);
    t.setup.mockInput.pressKey("ESCAPE");
    await t.shows(WELCOME);
    t.setup.mockInput.pressCtrlC();
    for (let waited = 0; waited < 5000 && t.exits.length === 0; waited += 5) await Bun.sleep(5);
    expect(t.exits).toEqual([0]);
    expect(chats()).toEqual([]);
  });

  test("a given chat opens after the login, moved off a model whose provider is not signed in", async () => {
    providers();
    const project = freshHome();
    const wanted = await createConversation(join(project, "a"), "wanted");
    await saveConversation({ ...wanted, model: "claude-opus-5-5" });
    await createConversation(project, "newer");
    const t = await begin(project, wanted.id);
    await t.shows(WELCOME);
    await saveCodexTokens("default", fakeCodexTokens());
    await t.shows("press enter to continue");
    await t.press("RETURN");
    expect(await t.shows("wanted")).toContain("openai:default · gpt-first");
    expect(t.app.conversationId()).toBe(wanted.id);
  });

  test("with only a google account every new chat, and one opened by the login, runs on it; another account keeps the usual model", async () => {
    const project = freshHome();
    const old = await createConversation(project, "old");
    const first = await begin(project);
    await first.shows(WELCOME);
    google();
    await first.shows("press enter to continue");
    await first.press("RETURN");
    expect(await first.shows("old")).toContain("gemini:me · Gemini default");
    expect(first.app.conversationId()).toBe(old.id);
    first.app.stop();
    const later = await begin(join(project, "later"));
    expect(await later.shows("bubble for this chat")).toContain("gemini:me · Gemini default");
    later.app.stop();
    await saveClaudeTokens("default", CLAUDE);
    const both = await begin(join(project, "both"));
    expect(await both.shows("bubble for this chat")).toContain("anthropic:default · claude-sonnet-5-5");
  });

  test("anyone with an account of any kind, even an expired or broken one, goes straight to the chat", async () => {
    const accounts: [string, () => Promise<unknown>][] = [
      ["an expired token", () => saveClaudeTokens("default", { ...CLAUDE, expiresAt: 1 })],
      ["an api key", () => writeStored("openai", "work", { apiKey: "k" }, null)],
      ["ollama", () => writeStored("ollama", "default", { url: "http://localhost:11434" }, null)],
      ["google", async () => { google(); }],
      ["a broken file", async () => { const file = join(paths.runtime, "auth", "anthropic", "default.json"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "{"); }],
    ];
    for (const [name, sign] of accounts) {
      const project = freshHome();
      await sign();
      const t = await begin(project);
      await t.entered;
      expect([name, t.drawn.some(screen => screen.kind === "chat" && screen.header === null)]).toEqual([name, false]);
      t.app.stop();
    }
  });

  test("accounts that cannot be read show the error in the chat, never the login screen", async () => {
    const project = freshHome();
    const folder = join(paths.runtime, "auth", "anthropic");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o000);
    try {
      const t = await begin(project);
      const frame = await t.shows("EACCES");
      expect(frame).toContain("accounts unreadable · claude-sonnet-5-5");
      expect(frame).not.toContain(WELCOME);
      expect(frame).not.toContain("anthropic:default");
    } finally { chmodSync(folder, 0o700); }
  });

  test("the top bar says not signed in whenever the model's account is not, no provider when no plugin serves it, and names it again once it is", async () => {
    const project = freshHome();
    await saveClaudeTokens("default", CLAUDE);
    const t = await begin(project);
    await t.shows("anthropic:default · claude-sonnet-5-5");
    const bar = async (): Promise<string> => { await t.app.refresh(); return (await t.frame()).split("\n").slice(0, 4).join(" "); };
    await saveConfig({ model: "gpt-5.5" });
    expect(await bar()).toContain("not signed in · gpt-5.5");
    await saveConfig({ model: "claude-sonnet-5-5", account: "work" });
    expect(await bar()).toContain("not signed in · claude-sonnet-5-5");
    await saveConfig({ model: "ollama:qwen", account: "" });
    expect(await bar()).toContain("no provider · ollama:qwen");
    await Bun.file(join(paths.runtime, "auth", "anthropic", "default.json")).delete();
    await saveConfig({ model: "claude-sonnet-5-5" });
    const signedOut = await bar();
    expect(signedOut).toContain("not signed in");
    expect(signedOut).not.toMatch(/anthropic|claude|ctx/);
    expect(await t.frame()).toContain("run /login first");
  });
});

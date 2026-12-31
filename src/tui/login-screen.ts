import { DEFAULT_PROFILE } from "../api/auth";
import { errorMessage, fail, ok, type Result } from "../config";
import { command, type CommandContext } from "../core/commands";
import { createConversation, readConversation, type Conversation } from "../core/conversations";
import { removeConversation } from "../core/lifecycle";
import { neverSignedIn } from "../core/missing-account";
import { modelForFirstLogin, type Choice } from "../core/settings";
import type { AppDeps } from "./app";
import { bold, dim, OPENABLE, redactKeyLog, TextInput, visibleLength, whaleRows, wordWrap, type InputClipboard, type Key, type screens } from "./components";
import { pickKey, pickRows, pickStart, type PickState } from "./pick";
import { composerRows, errorText, noticeHeight, signInRows } from "./view";

type LoginDeps = Pick<AppDeps, "terminal" | "directory" | "ensureDaemon" | "stopAgents" | "copy" | "pasteText" | "openUrl">;
type LoginEnd = { kind: "in"; created: boolean } | { kind: "quit" };
type Menu = { kind: "first" | "others"; pick: PickState; values: string[] };
type Question = { prompt: string; input: TextInput; answer: (text: string | null) => void };
type Attempt = { controller: AbortController; text: string; question: Question | null; ended: Promise<void> };
type Stage =
  | { kind: "menu"; menu: Menu }
  | { kind: "attempt"; attempt: Attempt }
  | { kind: "checking" }
  | { kind: "done" };
type Body = { headline: string; notices: screens.ScreenNotice[]; rows: string[]; hint: string; cursor: { row: number; col: number } | null };

const OTHERS = "others";
const FIRST: Choice<string>[] = [
  { value: "anthropic", label: "log in with claude (anthropic)", detail: "", current: false },
  { value: "openai", label: "log in with chatgpt (openai)", detail: "", current: false },
  { value: OTHERS, label: "other ways to log in", detail: "", current: false },
];
const NOTE_ROWS = 8;
const FRAME_ROWS = 3;
const POLL_MS = 500;
const FINISH_MS = 3000;
const QUIT_HINT = "ctrl+c quits";
const BACK_HINT = `esc goes back · ${QUIT_HINT}`;

const menuOf = (kind: Menu["kind"], choices: Choice<string>[]): Menu =>
  ({ kind, values: choices.map(choice => choice.value), pick: pickStart("", choices.map(choice => `${choice.label}  ${choice.detail}`.trimEnd()), undefined) });
const blank = (count: number): string[] => Array.from({ length: Math.max(0, count) }, () => "");
const indent = (rows: string[], cols: number): string => " ".repeat(Math.max(0, Math.floor((cols - Math.max(0, ...rows.map(visibleLength))) / 2)));
const centred = (rows: string[], cols: number): string[] => rows.map(row => `${indent([row], cols)}${row}`);
function centredBlock(text: string, cols: number, room: number): string[] {
  const rows = signInRows(text, cols, room), pad = indent(rows, cols);
  return rows.map(row => row.length > 0 ? pad + row : row);
}
const notice = (key: string, rows: string[], max: number | null): screens.ScreenNotice => ({ key, rows, max });

export class LoginScreen {
  private stage: Stage = { kind: "menu", menu: menuOf("first", FIRST) };
  private note: { text: string; error: boolean } | null = null;
  private created: Conversation | null = null;
  private rowsTop = 0;
  private poll: ReturnType<typeof setInterval> | null = null;
  private opening: Promise<void> | null = null;
  private dropping: Promise<void> = Promise.resolve();
  private loggedIn: string | null = null;
  private polling = false;
  private ended = false;
  private readonly result = Promise.withResolvers<LoginEnd>();

  constructor(private readonly deps: LoginDeps, private readonly existing: Conversation | null) {}

  async run(): Promise<LoginEnd> {
    const { terminal } = this.deps;
    terminal.onKey(key => { this.guard(this.key(key)); });
    terminal.onResize(() => { this.draw(); });
    terminal.onAction(action => { this.guard(this.action(action)); });
    this.draw();
    terminal.open();
    this.poll = setInterval(() => { this.guard(this.lookElsewhere()); }, POLL_MS);
    return this.result.promise;
  }

  private guard(work: Promise<void>): void {
    work.catch((error: unknown) => { this.say(errorMessage(error), true); });
  }

  private say(text: string, error: boolean): void {
    this.note = { text: text.replace(/\s+/g, " ").trim(), error };
    this.draw();
  }

  private show(stage: Stage): void {
    this.stage = stage;
    this.draw();
  }

  private end(result: LoginEnd): void {
    this.ended = true;
    if (this.poll !== null) clearInterval(this.poll);
    this.result.resolve(result);
  }

  private async quit(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.stage.kind === "attempt") {
      this.cancel(this.stage.attempt);
      await Promise.race([this.stage.attempt.ended, Bun.sleep(FINISH_MS)]);
    }
    await Promise.race([this.opening, Bun.sleep(FINISH_MS)]);
    if (await neverSignedIn().catch(() => false)) this.dropCreated();
    await this.dropping;
    this.end({ kind: "quit" });
  }

  private dropCreated(): void {
    const chat = this.created;
    this.created = null;
    if (chat !== null) this.dropping = Promise.all([this.dropping, this.drop(chat)]).then(() => undefined);
  }

  private async drop(chat: Conversation): Promise<void> {
    const removed = await removeConversation(chat.id, () => {});
    if (!removed.ok) this.say(removed.error, true);
  }

  private cancel(attempt: Attempt): void {
    attempt.controller.abort();
    attempt.question?.answer(null);
  }

  private async key(key: Key): Promise<void> {
    if (this.ended) return;
    if (key.ctrl === true && key.name === "c") { await this.quit(); return; }
    this.note = null;
    const { stage } = this;
    switch (stage.kind) {
      case "menu": await this.menuKey(stage.menu, key); break;
      case "attempt":
        if (key.name === "escape") this.cancel(stage.attempt);
        else await stage.attempt.question?.input.key(key);
        break;
      case "checking": break;
      case "done": if (key.name === "enter") this.end({ kind: "in", created: this.created !== null }); break;
    }
    this.draw();
  }

  private async menuKey(menu: Menu, key: Key): Promise<void> {
    const step = pickKey(menu.pick, key);
    if (step.kind === "move") menu.pick = step.state;
    if (step.kind !== "done") return;
    if (step.index === null) {
      if (menu.kind === "first") return;
      this.show({ kind: "menu", menu: menuOf("first", FIRST) });
      this.dropCreated();
      await this.dropping;
    } else await this.choose(menu.values[step.index]);
  }

  private async action(action: screens.ScreenAction): Promise<void> {
    if (this.ended) return;
    if (action.kind === "input" && action.phase === "down" && this.stage.kind === "menu") {
      const index = action.row - this.rowsTop;
      if (index >= 0) await this.choose(this.stage.menu.values[index]);
    } else if (action.kind === "input" && action.phase === "down" && this.stage.kind === "done") this.end({ kind: "in", created: this.created !== null });
    else if (action.kind === "copy") {
      const done = await this.copy(action.text);
      this.say(done.ok ? `copied ${action.text.length} characters` : `copy failed: ${done.error}`, !done.ok);
    } else if (action.kind === "link" && OPENABLE.test(action.url)) {
      const opened = await this.deps.openUrl(action.url);
      this.say(opened.ok ? "opened in your browser" : opened.error, !opened.ok);
    }
  }

  private async copy(text: string): Promise<Result<null>> {
    const done = await this.deps.copy(text);
    return done.ok || this.deps.terminal.copyOsc52?.(text) !== true ? done : ok(null);
  }

  private async choose(value: string | undefined): Promise<void> {
    if (value === undefined) return;
    this.note = null;
    if (value === OTHERS) {
      this.opening ??= this.showOthers().finally(() => { this.opening = null; });
      await this.opening;
      return;
    }
    const [provider = value, ...flags] = value.split(" ");
    await this.attempt([provider, DEFAULT_PROFILE, ...flags]);
  }

  private async showOthers(): Promise<void> {
    if (this.existing === null) this.created ??= await createConversation(this.deps.directory, null);
    const ask = command("login")?.ask ?? null;
    if (ask?.kind !== "pick") return;
    const listed = await ask.choices(this.context(null));
    if (this.stage.kind !== "menu") return;
    if (listed.ok) this.show({ kind: "menu", menu: menuOf("others", listed.data.choices) });
    else this.say(listed.error, true);
  }

  private async attempt(args: string[]): Promise<void> {
    const login = command("login")?.run ?? null;
    if (this.stage.kind !== "menu" || login === null) return;
    const before = this.stage;
    const ended = Promise.withResolvers<void>();
    const attempt: Attempt = { controller: new AbortController(), text: "starting the login…", question: null, ended: ended.promise };
    this.show({ kind: "attempt", attempt });
    const done = await login(args, this.context(attempt)).catch((error: unknown) => fail(errorMessage(error)));
    if (done.ok) this.loggedIn = done.data;
    ended.resolve();
    if (this.ended) return;
    if (!await neverSignedIn()) { await this.signedIn(); return; }
    this.show(before);
    if (!done.ok && !attempt.controller.signal.aborted) this.say(done.error, true);
  }

  private async lookElsewhere(): Promise<void> {
    if (this.polling || this.ended) return;
    this.polling = true;
    try {
      if (await neverSignedIn()) return;
      if (this.stage.kind === "attempt") {
        const { attempt } = this.stage;
        await Promise.race([attempt.ended, Bun.sleep(FINISH_MS)]);
        this.cancel(attempt);
      }
      await this.signedIn();
    } finally { this.polling = false; }
  }

  private async signedIn(): Promise<void> {
    if (this.ended || this.stage.kind === "checking" || this.stage.kind === "done") return;
    if (this.poll !== null) clearInterval(this.poll);
    this.note = null;
    this.show({ kind: "checking" });
    const chat = this.chat();
    const settled = await modelForFirstLogin(chat === null ? null : await readConversation(chat.id)).catch((error: unknown) => fail(errorMessage(error)));
    const text = [this.loggedIn, settled.ok ? settled.data : settled.error].filter(part => part !== null).join(" · ");
    if (text.length > 0) this.note = { text: text.replace(/\s+/g, " ").trim(), error: !settled.ok };
    this.show({ kind: "done" });
  }

  private chat(): Conversation | null { return this.existing ?? this.created; }

  private context(attempt: Attempt | null): CommandContext {
    const { directory, ensureDaemon, stopAgents, terminal } = this.deps;
    return {
      conversation: async () => {
        const chat = this.chat();
        return chat === null ? fail("no chat is open yet") : ok(await readConversation(chat.id) ?? chat);
      },
      directory, ensureDaemon, stopAgents,
      write: text => { if (attempt !== null) { attempt.text = text.trimEnd(); this.draw(); } },
      openBrowser: async url => (await this.deps.openUrl(url)).ok,
      handOver: async argv => ok(await terminal.handOver(argv, directory)),
      secret: prompt => this.ask(attempt, prompt, "", true),
      input: (prompt, initial) => this.ask(attempt, prompt, initial, false),
      signal: attempt?.controller.signal ?? null,
    };
  }

  private async ask(attempt: Attempt | null, prompt: string, initial: string, secret: boolean): Promise<Result<string>> {
    if (attempt === null || attempt.controller.signal.aborted) return fail("cancelled; nothing was saved.");
    const answered = Promise.withResolvers<string | null>();
    const clipboard: InputClipboard = { copy: text => this.copy(text), paste: () => this.deps.pasteText() };
    const input = new TextInput({ multiline: false, clipboard, secret, onSubmit: text => { answered.resolve(text); }, onNote: (text, error) => { this.say(text, error); } }, initial);
    attempt.question = { prompt, input, answer: answered.resolve };
    if (secret) redactKeyLog(true);
    this.draw();
    const typed = await answered.promise;
    if (secret) redactKeyLog(false);
    attempt.question = null;
    this.draw();
    return typed === null ? fail("cancelled; nothing was saved.") : ok(typed);
  }

  private body(cols: number, rows: number, noteRows: number): Body {
    const { stage } = this;
    switch (stage.kind) {
      case "menu": {
        const { kind, pick } = stage.menu;
        const pad = indent(pick.options.map(option => `  ${option}`), cols);
        const listed = pickRows(pick, cols - pad.length, Math.max(3, rows - 6)).map((row, i) => `${pad}${kind === "first" && i === FIRST.length - 1 && pick.index !== i ? dim(row) : row}`);
        return kind === "first" ? { headline: "welcome to orca. log in to get started.", notices: [], rows: listed, hint: `↑↓ enter · ${QUIT_HINT}`, cursor: null }
          : { headline: "other ways to log in", notices: [], rows: listed, hint: `↑↓ enter · ${BACK_HINT}`, cursor: null };
      }
      case "attempt": {
        const { question, text } = stage.attempt;
        if (question === null) return { headline: "", notices: [notice("signing", centredBlock(text, cols, rows - noteRows - FRAME_ROWS), null)], rows: [], hint: BACK_HINT, cursor: null };
        const box = composerRows({ prompt: "› ", input: question.input }, "", "", cols, 3);
        return { headline: "", notices: [notice("question", [question.prompt], NOTE_ROWS)], rows: box.rows, hint: `enter saves · ${BACK_HINT}`, cursor: box.cursor ? { row: box.row, col: box.col } : null };
      }
      case "checking": return { headline: "logged in. checking your models…", notices: [], rows: [], hint: QUIT_HINT, cursor: null };
      case "done": return { headline: "logged in.", notices: [], rows: [], hint: "press enter to continue", cursor: null };
    }
  }

  private draw(): void {
    if (this.ended) return;
    const { terminal } = this.deps;
    const { cols, rows } = terminal;
    const notes = this.note === null ? [] : [notice("note", centred([this.note.error ? errorText(this.note.text) : dim(this.note.text)], cols), NOTE_ROWS)];
    const body = this.body(cols, rows, notes.reduce((sum, shown) => sum + noticeHeight(shown, cols), 0));
    const notices = [...body.notices, ...notes];
    const lead = notices.length > 0 ? [""] : [];
    const footer = [...lead, ...body.rows, ...(body.rows.length > 0 ? [""] : []), ...centred([dim(body.hint)], cols)];
    const headline = body.headline.length > 0 ? centred(wordWrap(body.headline, cols).map(bold), cols) : [];
    const below = footer.length + notices.reduce((sum, shown) => sum + noticeHeight(shown, cols), 0);
    const art = centred(whaleRows(cols, rows - below - headline.length - 2), cols);
    const top = [...art, ...(art.length > 0 && headline.length > 0 ? [""] : []), ...headline, " ".repeat(cols)];
    const slack = Math.max(0, rows - below - top.length);
    const above = Math.floor(slack / 2);
    this.rowsTop = lead.length;
    terminal.show({ kind: "chat", header: null, items: [], tail: [], welcome: [...blank(above), ...top], notices, footer: [...footer, ...blank(slack - above)],
      cursor: body.cursor === null ? null : { row: lead.length + body.cursor.row, col: body.cursor.col }, overlay: null });
  }
}

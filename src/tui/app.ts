import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { markSeen, saveViewer, viewerHere } from "../core/viewer";
import { errorMessage, fail, loadConfig, ok, paths, type Config, type Result } from "../config";
import { readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { configuredProfile, DEFAULT_PROFILE } from "../api/auth";
import { contextWindow, modelNameProblem, UNROUTED } from "../api/model";
import { providerOf } from "../core/providers";
import { answerConfirm, pendingConfirms, type Confirm } from "../core/confirm";
import { createConversation, deleting, listConversations, markDeleting, readConversation, type Conversation } from "../core/conversations";
import { daemonPid, readStatus, type DaemonStatus } from "../core/daemon/channel";
import { beginBubbleDelete, previewBubbleDelete, type DeletePreview, type Removal } from "../core/bubble-delete";
import { removeConversation, renameConversation, renameNamedBubble } from "../core/lifecycle";
import { ensureDaemon, say, unsay } from "../core/daemon/client";
import { readLive } from "../core/daemon/live";
import { openInBrowser } from "../api/auth/open-browser";
import { missingAccount, missingAccountText, neverSignedIn, onGoogleOnly, type MissingAccount } from "../core/missing-account";
import { saveImage } from "../core/images";
import { COMMANDS, command as coreCommand, readViewClear, rejectsArguments, type CommandContext, type CoreCommand, type Run } from "../core/commands";
import { readInputHistory, recordInput, remember } from "../core/input-history";
import { pending } from "../core/inbox";
import type { PluginProblem } from "../core/plugins/loader";
import type { RegistryPlugin } from "../core/host/plugin";
import { hostRegistry, pluginCounts, tabDetails, tabRows } from "../core/host/remote";
import { userTool } from "../core/host/user-tool";
import { setFaultReport, type Fault } from "./plugin-ui/faults";
import type { Attach, Emit, Fold, PickOptions, PluginUi, Row, Section, Tab, UiHost } from "../core/plugins/types";
import { bubblesFor, createBubble, ensureBubble, joinBubble, joinMisc, pluginData, readBubble, setBubblePlugin, settleBubble, type Bubble } from "../core/bubbles";
import { runners, stopAgent, stopAgents } from "../core/runner/runtime";
import { tabHolder, tabName, type Holder } from "./tab-holder";
import { selfCommand } from "../core/runner/self";
import { wasRefused } from "../core/runner/refusal";
import { agentNames, listRuns, live } from "../core/runner/runs";
import { openTranscript, type Transcript } from "../core/transcript";
import type { AgentEvent, Entry, Message } from "../core/types";
import { codeBlocks, dim, editor, fit, headerHeight, keyLog, keyLogRedacted, redactKeyLog, OPENABLE, inRex, tabTitle, readClipboardImage, readClipboardText, type screens, TextInput, writeClipboardText, whaleRows, wordWrap, type InputClipboard, type Key, type Terminal } from "./components";
import { bubbleChoices, bubbleDetails, bubbleEntries, bubbleRows, bubbleTarget, deletePanel, type BubbleChoice } from "./bubbles";
import { agentRows, localClock, type AgentRun } from "./agents";
import { archivedSection, isHeading, shelved } from "./archive";
import { isProblem, pluginDetails, pluginRows } from "./plugins-page";
import { archiveItems, restoreItems, shelfEntry, shelfKey } from "../core/shelf";
import { loadUis, type BoundUi, type ToolViews } from "./plugins";
import { ChatComponents, type UserTools } from "./plugin-ui/components";
import type { UiActions } from "./plugin-ui/api";
import type { MountedTab } from "./plugin-ui/mount";
import { LoginScreen } from "./login-screen";
import { blocks, composerRows, earlierItem, errorText, ItemCache, noBlockView, noticeHeight, signInRows, type Piece, pieces, tail, userItem, type Block, type BlockView, type ComposerBox } from "./view";
import { browsing, newer, older, onRecalled, sinceClear, type Browse, type Step } from "./history";
import { renderWork, settleRow, stepRow, wheelWork, workTop, type WorkTab, type WorkView } from "./work";
import { pickFilter, pickHint, pickKey, pickRows, pickStart, searchHint, searchKey, type PickState } from "./pick";
import { learnModel, type Choice } from "../core/settings";
import { Alerts, gistOf, type Notice } from "./alerts";
import { loadOrcs, paletteAction, paletteFilter, paletteMove, paletteRefresh, paletteOverlay, paletteSelected, shortFolder, transcriptTime, waitingLine, type Orc, type Palette, type PaletteAction } from "./orcs";
import { openInNewTab } from "./new-tab";

type Modal =
  | { kind: "confirm"; question: string; panel: Section[]; resolve: (yes: boolean) => void }
  | { kind: "input"; prompt: string; input: TextInput; secret: boolean; resolve: (text: string | null) => void }
  | { kind: "pick"; state: PickState; search: TextInput | null; resolve: (index: number | null) => void };

function confirmKey(modal: Extract<Modal, { kind: "confirm" }>, key: Key): void {
  const char = key.name === "char" ? key.text?.toLowerCase() : null;
  if (char === "y") modal.resolve(true);
  else if (char === "n" || key.name === "escape" || (key.name === "enter" && modal.panel.length > 0)) modal.resolve(false);
}

type Page = { tab: number; index: number; top: number; detailTop: number; rows: Row[]; details: Section[]; error: string | null; status: string; archiveOpen: boolean; view: MountedTab | null; viewTried: boolean };

function panelView(panel: Section[], page: Page, cols: number): Pick<WorkView, "rows" | "index" | "top" | "details" | "detailTop"> {
  return { rows: page.rows.slice(page.index, page.index + 1), index: 0, top: 0, detailTop: 0,
    details: panel.map(section => ({ title: section.title, lines: section.lines.flatMap(line => wordWrap(line, Math.max(1, cols - 2))) })) };
}

function selectRow(page: Page, index: number): void {
  if (index !== page.index) page.detailTop = 0;
  page.index = index;
}

function turnPage(page: Page, tab: number): void {
  page.tab = tab;
  page.index = 0;
  page.top = 0;
  page.detailTop = 0;
  page.rows = [];
  page.view = null;
  page.viewTried = false;
}

async function agentRuns(conversation: string): Promise<AgentRun[]> {
  return Promise.all((await listRuns(conversation)).map(async run => {
    const running = live(run);
    return { run, running, logAt: run.endedAt === null && !running ? await stat(run.log).then(found => found.mtimeMs, () => null) : null };
  }));
}

type Loaded = Awaited<ReturnType<typeof loadUis>>;

const FIXED_ACTIONS: Record<string, string> = { agents: "enter attach · s stop", bubbles: "enter open or start a chat · d delete bubble/chat · e rename bubble", plugins: "enter open its page · t on/off for this bubble" };

function pageActions(tab: { id: string; plugin: BoundUi | null } | undefined): string {
  if (tab === undefined) return "";
  if (tab.plugin === null) return FIXED_ACTIONS[tab.id] ?? "";
  return [...(tab.plugin.ui.tabs.find(x => x.id === tab.id)?.actions.map(a => `${a.key} ${a.label}`) ?? []), "a archive", "A all", "u restore"].join(" · ");
}

type Opened = {
  transcript: Transcript;
  cache: ItemCache;
  stale: boolean;
  head: string | null;
  cleared: string | null;
  blocks: Block[];
  start: number | null;
  items: screens.ScreenItem[];
  lastText: string;
  lastCode: string | null;
  recalled: boolean;
  status: DaemonStatus | null;
  plugins: { uis: BoundUi[]; active: string[] } | null;
  folds: Map<string, Fold>;
  foldsFrom: PluginUi[];
  views: ToolViews | null;
  blockView: BlockView;
  components: ChatComponents;
  pluginSet: string | null;
  pluginsKey: string;
};

export type AppDeps = {
  terminal: Terminal;
  directory: string;
  now: () => number;
  ensureDaemon: (conversation: string) => Promise<Result<number>>;
  clipboard: () => Promise<Result<Uint8Array>>;
  copy: (text: string) => Promise<Result<null>>;
  pasteText: () => Promise<Result<string>>;
  openUrl: (url: string) => Promise<Result<null>>;
  open: (path: string) => Promise<void>;
  stopAgents: (conversation: string) => Promise<string[]>;
  exit: (code: number) => void;
  missingAccount: (conversation: string) => Promise<MissingAccount | null>;
  conversation: string | null;
  newTab: (argv: string[], directory: string) => Promise<Result<string>>;
  tab: TabName | null;
};

export type TabName = Pick<Holder, "hold" | "pause" | "resume">;

const POLL_MS = 250;
const FRAME_MS = 40;
const NOTE_ROWS = 4;
const NOT_SIGNED_IN = "not signed in";
const QUESTION_ROWS = 6;
type Unsent = { text: string; images: string[] };
const joined = (first: Unsent, then: Unsent): Unsent => ({
  text: [first.text, then.text].filter(text => text.trim().length > 0).join("\n\n"),
  images: [...new Set([...first.images, ...then.images])],
});
const SLOW_MS = 2000;
const WAKE_AGAIN_MS = 30_000;
const PLUGIN_WAIT_MS = 1000;
const HOST_SILENT = "plugins not answering";
const AGAIN_MS = 2000;
const PICK_ROWS = 8;
const TAIL_BLOCKS = 60;
const KEPT_CHATS = 8;
const appendLog = (file: string, line: string): void => { mkdir(dirname(file), { recursive: true }).then(() => appendFile(file, line)).catch(() => undefined); };
const EDITING_CHORDS = new Set(["d", "e", "j", "u", "w", "y", "z"]);

async function chatToOpen({ conversation, directory }: Pick<AppDeps, "conversation" | "directory">): Promise<Conversation | null> {
  const asked = conversation === null || await deleting(conversation) ? null : await readConversation(conversation);
  return asked ?? (await listConversations()).find(c => c.directory === directory) ?? null;
}

async function newChat(directory: string): Promise<Conversation> {
  const chat = await createConversation(directory, null);
  return onGoogleOnly(chat).catch(() => chat);
}

export async function enter(app: App, deps: AppDeps): Promise<void> {
  const signedOut = await neverSignedIn().then(ok, (error: unknown) => fail(errorMessage(error)));
  if (!signedOut.ok || !signedOut.data) { await app.start(false, signedOut.ok ? null : signedOut.error); return; }
  const login = await new LoginScreen(deps, await chatToOpen(deps)).run();
  if (login.kind === "in") { await app.start(login.created, null); return; }
  app.stop();
  deps.exit(0);
}

export class App {
  private current: { conversation: Conversation; chat: Opened } | null = null;
  private readonly chats = new Map<string, Opened>();
  private readonly removing = new Set<string>();
  private previewing = false;
  private loading: Promise<void> = Promise.resolve();
  private settling: Promise<void> = Promise.resolve();
  private switches = 0;
  private events: AgentEvent[] = [];
  private liveTurn = -1;
  private liveOffset = 0;
  private status: DaemonStatus | null = null;
  private busy = false;
  private input: TextInput;
  private drafts = new Map<string, { input: TextInput; history: Browse }>();
  private box: { top: number; box: ComposerBox } | null = null;
  private history: Browse = browsing([]);
  private cleared = new Map<string, string | null>();
  private viewClears = new Map<string, number>();
  private readonly openedAt = Date.now();
  private images: string[] = [];
  private queued: Message[] = [];
  private confirms: Confirm[] = [];
  private note = "";
  private noteError = false;
  private copied = "";
  private missing: MissingAccount | null = null;
  private asked = 0;
  private answered = 0;
  private readonly held = new Map<TextInput, Unsent>();
  private signing: { controller: AbortController; text: string } | null = null;
  private shownError: string | null = null;
  private open = new Set<string>();
  private modal: Modal | null = null;
  private page: Page | null = null;
  private uis: BoundUi[] = [];
  private folds = new Map<string, Fold>();
  private foldsFrom: PluginUi[] = [];
  private counts = "";
  private account = "";
  private bubbleName: string | null = null;
  private model = "";
  private learning = new Set<string>();
  private settings = "";
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame: ReturnType<typeof setInterval> | null = null;
  private lastSlow = 0;
  private pluginCounts: string[] = [];
  private counting: Promise<void> | null = null;
  private paging: Promise<void> | null = null;
  private polling: Promise<void> | null = null;
  private repoll: Promise<void> | null = null;
  private readonly waking = new Set<string>();
  private readonly unwoken = new Map<string, { at: number; error: string }>();
  private lastCtrlC = Number.NEGATIVE_INFINITY;
  private quitting = false;
  private stopped = false;
  private get ended(): boolean { return this.quitting || this.stopped; }
  private noBubble = false;
  private activePlugins: string[] = [];
  private pluginsPage: { plugins: RegistryPlugin[]; problems: PluginProblem[]; enabled: string[] } | null = null;
  private orcs: Orc[] = [];
  private palette: Palette | null = null;
  private readonly seen = new Map<string, number>();
  private bubbles: Awaited<ReturnType<typeof bubbleEntries>> = { entries: [], loose: [] };
  private readonly alerts: Alerts;
  private tabFailed = false;
  private tabHeld: string | null = null;
  private handing = 0;
  private pausing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AppDeps) {
    this.alerts = new Alerts(deps.terminal, process.env);
    this.input = this.composerInput();
  }

  private composerInput(): TextInput {
    return new TextInput({ multiline: true, clipboard: this.clipboard(),
      onSubmit: () => this.submit("steer"),
      onVertical: (dir, atEdge) => this.recall(dir, atEdge),
      onNote: (text, error) => { this.flash(text, error); } });
  }

  private get composer(): editor.EditState { return this.input.state; }

  private clipboard(): InputClipboard {
    return { copy: text => this.copyText(text), paste: () => this.deps.pasteText() };
  }

  private async copyText(text: string): Promise<Result<null>> {
    const done = await this.deps.copy(text);
    if (done.ok) return done;
    return this.deps.terminal.copyOsc52?.(text) === true ? ok(null) : done;
  }

  private get conversation(): Conversation {
    if (this.current === null) throw new Error("the TUI used its conversation before start()");
    return this.current.conversation;
  }

  private get opened(): Opened {
    if (this.current === null) throw new Error("the TUI used its chat before start()");
    return this.current.chat;
  }

  private get transcript(): Transcript { return this.opened.transcript; }

  conversationId(): string { return this.conversation.id; }

  private chat(): { id: string; name: string } { return { id: this.conversation.id, name: this.conversation.name }; }

  async refresh(): Promise<void> {
    this.lastSlow = Number.NEGATIVE_INFINITY;
    await this.loading;
    await this.poll();
  }

  private failed(error: unknown): void { this.flash(errorMessage(error), true); }

  async start(created = false, problem: string | null = null): Promise<void> {
    const existing = await chatToOpen(this.deps);
    this.switchTo(existing ?? await newChat(this.deps.directory), "close");
    const fresh = created || existing === null;
    this.deps.terminal.onKey(key => { this.key(key).catch((error: unknown) => { this.failed(error); }); });
    this.deps.terminal.onResize(() => { this.draw(); });
    this.deps.terminal.onAction(action => { this.action(action); });
    setFaultReport(fault => { this.fault(fault); });
    this.deps.terminal.open();
    this.timer = setInterval(() => { if (this.polling === null) this.poll().catch((error: unknown) => { this.failed(error); }); }, POLL_MS);
    this.frame = setInterval(() => { if (this.animating()) this.draw(); }, FRAME_MS);
    await this.poll();
    await this.settling;
    if (problem !== null) this.flash(problem, true);
    if (fresh) this.offerBubble().catch((error: unknown) => { this.failed(error); });
  }

  stop(): void {
    this.stopped = true;
    this.signing?.controller.abort();
    if (this.timer !== null) clearInterval(this.timer);
    if (this.frame !== null) clearInterval(this.frame);
    this.alerts.leave();
    setFaultReport(null);
    for (const chat of this.chats.values()) chat.components.close();
    this.deps.terminal.close();
  }

  private chatFor(id: string): Opened {
    const chat = this.chats.get(id) ?? { transcript: openTranscript(paths.transcript(id, "orchestrator")), cache: new ItemCache(), stale: true, head: null, cleared: null, blocks: [], start: null, items: [],
      lastText: "", lastCode: null, recalled: false, status: null, plugins: null, folds: this.folds, foldsFrom: this.foldsFrom, views: null, blockView: noBlockView(), components: this.chatComponents(id), pluginSet: null, pluginsKey: "" };
    this.chats.delete(id);
    this.chats.set(id, chat);
    for (const [oldest, dropped] of this.chats) {
      if (this.chats.size <= KEPT_CHATS) break;
      dropped.components.close();
      this.chats.delete(oldest);
    }
    return chat;
  }

  private chatComponents(id: string): ChatComponents {
    const directory = (): string => this.current?.conversation.id === id ? this.current.conversation.directory : this.deps.directory;
    const components: ChatComponents = new ChatComponents({ conversation: id, directory, actions: (plugin, signal) => this.uiActions(id, plugin, signal, components.tools),
      changed: () => { if (this.current?.chat.components === components) { this.render(); this.draw(); } },
      problem: (plugin, text) => { this.uiProblem(id, plugin, text); } });
    return components;
  }

  private uiActions(id: string, plugin: RegistryPlugin, signal: AbortSignal, tools: UserTools): UiActions {
    const bound = (): BoundUi | undefined => this.uis.find(entry => entry.name === plugin.name);
    const directory = this.current?.conversation.id === id ? this.current.conversation.directory : this.deps.directory;
    const settle = async <T>(work: () => Promise<T>): Promise<Result<T>> => { try { return ok(await work()); } catch (error) { return fail(errorMessage(error)); } };
    return {
      command: async (name, args) => {
        const entry = bound();
        const command = entry?.ui.commands.find(c => c.name === name);
        if (entry === undefined || command === undefined) return fail(`${plugin.name} has no command ${name}`);
        const ran = await settle(() => command.run(args, this.host(entry)));
        if (ran.ok) await this.deliverQueued();
        return ran.ok ? ok(null) : ran;
      },
      tool: (name, input) => tools.run(stop => userTool({ conversation: id, plugin, tool: name, input, cwd: directory, confirm: question => this.ask({ kind: "confirm", question, panel: [] }), signal: AbortSignal.any([signal, stop]) })),
      rows: tab => settle(() => tabRows(id, plugin.name, tab)),
      details: (tab, row) => settle(() => tabDetails(id, plugin.name, tab, row)),
      data: async scope => pluginData(id, plugin.name, scope),
      open: url => { this.action({ kind: "link", url }); },
      note: text => { this.flash(`${plugin.name}: ${text}`); },
    };
  }

  private fault({ plugin, error, detail }: Fault): void {
    const id = this.current?.conversation.id;
    if (plugin === null || id === undefined) {
      const who = plugin ?? "orca";
      appendLog(paths.tuiLog, `${new Date().toISOString()} ${who}: uncaught: ${detail}\n`);
      this.flash(`${who}: ${error} (logged in ${paths.tuiLog})`, true);
      return;
    }
    this.uiProblem(id, plugin, `uncaught error: ${error}`);
    this.current?.chat.components.fault(plugin);
    const view = this.page?.view ?? null;
    if (view !== null && view.plugin === plugin) { view.fail(`uncaught error: ${error}`); this.reloadPage(); }
  }

  private reloadPage(): void {
    this.loadPage().then(() => { this.draw(); }, (error: unknown) => { this.failed(error); });
  }

  private readonly uiProblems = new Set<string>();

  private uiProblem(id: string, plugin: string, text: string): void {
    const line = `${new Date().toISOString()} ${plugin}: ${text}\n`;
    appendLog(join(paths.logs(id), "ui.log"), line);
    const seen = `${id}\0${plugin}\0${text}`;
    if (this.uiProblems.has(seen) || this.current?.conversation.id !== id) return;
    this.uiProblems.add(seen);
    this.flash(`plugin ${plugin} ui: ${text}`, true);
  }

  private shownTab(): string | null { return this.page === null ? null : this.tabs()[this.page.tab]?.id ?? null; }

  private retitle(name: string, directory: string): void {
    const tab = this.deps.tab;
    if (tab === null || this.tabFailed) { this.deps.terminal.setTitle?.(tabTitle(name, directory), directory); return; }
    this.deps.terminal.setTitle?.("", directory);
    const wanted = tabName(name, directory);
    if (wanted === this.tabHeld) return;
    this.tabHeld = wanted;
    this.watchTab(tab.hold(wanted));
  }

  private watchTab(held: Promise<Result<null>>): void {
    held.then(result => { if (!result.ok) this.tabNameFailed(result.error); }, (error: unknown) => { this.tabNameFailed(errorMessage(error)); });
  }

  private tabNameFailed(error: string): void {
    if (this.tabFailed) return;
    this.tabFailed = true;
    this.retitle(this.conversation.name, this.conversation.directory);
    this.flash(`tab name: ${error}`, true);
  }

  private async handingOver<T>(run: () => Promise<T>): Promise<T> {
    const tab = this.deps.tab;
    this.handing += 1;
    if (this.handing === 1 && tab !== null) this.pausing = tab.pause();
    try {
      await this.pausing;
      return await run();
    } finally {
      this.handing -= 1;
      if (this.handing === 0 && tab !== null && !this.tabFailed) this.watchTab(tab.resume());
    }
  }

  async suspend(): Promise<void> {
    await this.handingOver(async () => { await this.deps.terminal.stopSelf?.(); });
  }

  private showTab(page: Page | null, id: string | null): void {
    if (page !== null && id !== null) page.tab = Math.max(0, this.tabs().findIndex(tab => tab.id === id));
  }

  private async doomed(id: string): Promise<boolean> { return this.removing.has(id) || await deleting(id); }

  private async ensureDaemon(id: string): Promise<Result<number>> {
    if (await this.doomed(id)) return fail(`${id} is being deleted`);
    return this.deps.ensureDaemon(id).catch((error: unknown) => fail(errorMessage(error)));
  }

  private wake(id: string): void {
    const refused = this.unwoken.get(id);
    if (this.waking.has(id) || (refused !== undefined && this.deps.now() - refused.at < WAKE_AGAIN_MS)) return;
    this.waking.add(id);
    void this.ensureDaemon(id).then(started => {
      if (started.ok) { this.unwoken.delete(id); return; }
      if (!wasRefused(started.error)) return;
      this.unwoken.set(id, { at: this.deps.now(), error: started.error });
      if (started.error !== refused?.error && this.conversation.id === id) this.flash(`daemon: ${started.error}`, true);
    }).catch((error: unknown) => { this.failed(error); }).finally(() => { this.waking.delete(id); });
  }

  private closed(conversation: Conversation): string | null {
    const id = conversation.id;
    if (this.removing.has(id)) return `${conversation.name} is being deleted`;
    if (this.chats.has(id)) return null;
    if (existsSync(paths.deleting(id))) return `${conversation.name} is being deleted`;
    return existsSync(paths.meta(id)) ? null : `${conversation.name} no longer exists`;
  }

  private switchTo(conversation: Conversation, pages: "close" | "keep"): void {
    const closed = this.closed(conversation);
    if (closed !== null) { this.flash(closed, true); return; }
    const page = pages === "keep" ? this.page : null;
    if (page !== null) { page.view = null; page.viewTried = false; }
    const shown = this.shownTab();
    if (this.current !== null) {
      this.drafts.set(this.current.conversation.id, { input: this.input, history: this.history });
      this.current.chat.status = this.status;
    }
    const draft = this.drafts.get(conversation.id);
    const history = draft?.history ?? browsing([]);
    this.input = draft?.input ?? this.composerInput();
    this.history = history;
    this.lastSlow = Number.NEGATIVE_INFINITY;
    this.pluginCounts = [];
    this.noBubble = conversation.noBubble;
    this.bubbleName = null;
    const chat = this.chatFor(conversation.id);
    chat.start = null;
    this.current = { conversation, chat };
    this.uis = chat.plugins?.uis ?? [];
    this.activePlugins = chat.plugins?.active ?? [];
    this.folds = chat.folds;
    this.foldsFrom = chat.foldsFrom;
    this.status = chat.status;
    this.busy = false;
    this.queued = [];
    this.events = [];
    this.liveTurn = -1;
    this.showTab(page, shown);
    this.page = page;
    this.render();
    this.retitle(conversation.name, conversation.directory);
    this.alerts.focus({ id: conversation.id, name: conversation.name });
    this.deps.terminal.scroll("end");
    this.draw();
    const turn = this.switches + 1;
    this.switches = turn;
    const fresh = (): boolean => this.switches === turn;
    this.loading = this.plug(conversation.id, chat, fresh, chat.recalled ? null : history).catch((error: unknown) => { this.failed(error); });
    this.settling = this.loading.then(() => fresh() ? this.poll() : undefined).catch((error: unknown) => { this.failed(error); });
    this.loading.then(() => this.ensureDaemon(conversation.id)).catch((error: unknown) => fail(errorMessage(error)))
      .then(started => { if (!started.ok && fresh()) this.flash(`daemon: ${started.error}`, true); }, () => undefined);
  }

  private async plug(id: string, chat: Opened, fresh: () => boolean, history: Browse | null): Promise<void> {
    if (await this.doomed(id)) return;
    await saveViewer(id, viewerHere(process.env, process.pid)).catch(() => undefined);
    if (history !== null) {
      const entries = await readInputHistory(id).catch((): string[] => []);
      if (fresh() && this.history === history) { this.history = browsing(entries); chat.recalled = true; }
    }
    if (!fresh()) return;
    const loaded = await loadUis(id);
    if (!fresh()) return;
    this.plugged(chat, loaded);
    if (loaded.problems.length > 0) this.flash(loaded.problems.join("; "));
    this.render();
    this.draw();
  }

  private plugged(chat: Opened, loaded: Loaded): void {
    const shown = this.shownTab();
    const key = JSON.stringify([loaded.active, loaded.plugins.map(p => [p.name, p.hash])]);
    if (key !== chat.pluginsKey || chat.views === null) {
      chat.folds = loaded.folds;
      chat.foldsFrom = loaded.uis.map(bound => bound.ui);
      chat.views = loaded.views;
      chat.blockView = { displays: loaded.displays, cache: new Map() };
      chat.pluginsKey = key;
    }
    chat.components.use(loaded.plugins.filter(plugin => loaded.active.includes(plugin.name)));
    chat.plugins = { uis: loaded.uis, active: loaded.active };
    chat.stale = true;
    this.uis = loaded.uis;
    this.activePlugins = loaded.active;
    this.folds = chat.folds;
    this.foldsFrom = chat.foldsFrom;
    this.showTab(this.page, shown);
    if (this.page !== null || loaded.uis.some(bound => bound.ui.counts.length > 0)) this.lastSlow = Number.NEGATIVE_INFINITY;
  }

  private tailBlocks(): number { return Math.max(TAIL_BLOCKS, this.deps.terminal.rows); }

  private render(): void {
    if (this.stopped) return;
    const chat = this.opened;
    const cols = this.deps.terminal.cols;
    const head = chat.transcript.head();
    const cleared = this.cleared.get(this.conversation.id) ?? null;
    if (chat.stale || head !== chat.head || cleared !== chat.cleared) {
      const all = sinceClear(chat.transcript.all(), cleared);
      const list = pieces(all, agentNames(this.conversation.id));
      const next = blocks(list);
      if (cleared !== chat.cleared) { chat.start = null; chat.cache.prune(next); chat.components.cleared(); }
      const last = list.findLast(piece => piece.kind === "text");
      chat.lastText = last?.kind === "text" ? last.text : "";
      chat.lastCode = lastCodeBlock(list);
      chat.blocks = next;
      chat.components.keep(next);
      chat.head = head;
      chat.cleared = cleared;
      chat.stale = false;
      if (chat.plugins !== null) this.alerts.notices(this.chat(), pluginNotices(all, chat.plugins.active));
    }
    const start = chat.start === null || chat.start > chat.blocks.length ? Math.max(0, chat.blocks.length - this.tailBlocks()) : chat.start;
    chat.start = start;
    const shown = chat.cache.render(chat.blocks.slice(start), { cols, open: this.open, folds: chat.folds }, chat.blockView, chat.components.custom, chat.components.links);
    chat.items = start > 0 ? [earlierItem(start, cols), ...shown] : shown;
  }

  private earlier(all: boolean): void {
    const chat = this.opened;
    if (chat.start === null || chat.start === 0) return;
    chat.start = all ? 0 : Math.max(0, chat.start - this.tailBlocks());
    this.render();
    this.draw();
  }

  poll(): Promise<void> {
    if (this.polling === null) {
      const run = this.pollOnce().finally(() => { this.polling = null; });
      this.polling = run;
      return run;
    }
    this.repoll ??= this.polling.then(() => undefined, () => undefined).then(() => { this.repoll = null; return this.poll(); });
    return this.repoll;
  }

  private async pollOnce(): Promise<void> {
    if (this.ended) return;
    const id = this.conversation.id;
    const chat = this.opened;
    const left = (): boolean => this.current?.chat !== chat;
    chat.transcript.refresh();
    if (chat.views !== null && await chat.views.refresh()) { chat.cache.reset(); chat.stale = true; }
    if (left()) return;
    this.render();
    const status = await readStatus(id);
    if (left()) return;
    this.status = status;
    await this.followPlugins(id, chat);
    if (left()) return;
    const turnError = this.status?.error ?? null;
    if (turnError !== null && turnError !== this.shownError) this.flash(`last turn failed: ${turnError}`, true);
    this.shownError = turnError;
    const pid = await daemonPid(id);
    if (left()) return;
    this.busy = this.status !== null && this.status.state === "turn" && pid !== null;
    this.alerts.turn({ ...this.chat(), busy: this.busy, error: turnError, gist: gistOf(chat.lastText) });
    if (this.busy && this.status !== null) {
      if (this.status.turns !== this.liveTurn) { this.liveTurn = this.status.turns; this.liveOffset = 0; this.events = []; }
      const read = await readLive(id, this.liveTurn, this.liveOffset);
      if (left()) return;
      this.liveOffset = read.offset;
      this.events.push(...read.events);
      for (const event of read.events) if (event.kind === "notice") this.flash(event.text);
    } else this.events = [];
    const queued = (await pending(id, "orchestrator")).map(item => item.message).filter(m => m.from === "user");
    const confirms = await pendingConfirms(id);
    if (left()) return;
    this.queued = queued;
    this.confirms = confirms;
    if (this.confirms.length > 0 && this.modal === null) this.answerConfirms().catch((error: unknown) => { this.failed(error); });
    if (this.deps.now() - this.lastSlow > SLOW_MS) {
      this.lastSlow = this.deps.now();
      await this.slow(pid);
    }
    this.draw();
  }

  private async followPlugins(id: string, chat: Opened): Promise<void> {
    const status = this.status;
    if (status === null || status.state === "stopped" || this.removing.has(id)) return;
    const set = JSON.stringify(Object.entries(status.plugins).sort(([a], [b]) => a.localeCompare(b)));
    const seen = chat.pluginSet;
    chat.pluginSet = set;
    if (seen === null || seen === set) return;
    const loaded = await loadUis(id);
    if (this.current?.chat !== chat) return;
    this.plugged(chat, loaded);
    this.render();
    this.flash(loaded.problems.length > 0 ? `plugins reloaded; ${loaded.problems.join("; ")}` : "plugins reloaded");
  }

  private async slow(pid: number | null): Promise<void> {
    const id = this.conversation.id;
    if (pid === null && this.queued.length > 0) this.wake(id);
    const runs = await listRuns(id);
    const running = runs.filter(r => r.agent !== "orchestrator" && live(r)).length;
    const bubbles = (await bubblesFor(this.conversation.directory)).length;
    const parts = [`${running} agent${running === 1 ? "" : "s"}`, `${bubbles} bubble${bubbles === 1 ? "" : "s"}`];
    const uis = this.uis;
    if (uis.length === 0) this.pluginCounts = [];
    else await this.background("counting", () => this.countPlugins(id, uis));
    await this.markSeen(id);
    await this.loadFolder(id);
    if (this.palette !== null) await this.reloadPalette();
    const orcs = `${this.orcs.length} orc${this.orcs.length === 1 ? "" : "s"} · Ctrl+K`;
    if (this.uis === uis) this.counts = [...parts, ...this.pluginCounts, orcs].join(" │ ");
    await this.refreshHeader();
    if (this.page !== null) await this.background("paging", () => this.loadPage());
  }

  private async markSeen(id: string): Promise<void> {
    const at = await transcriptTime(id);
    if (at <= (this.seen.get(id) ?? -1) || this.removing.has(id)) return;
    this.seen.set(id, at);
    await markSeen(id, Date.now()).catch(() => undefined);
  }

  private async loadFolder(id: string): Promise<void> {
    const directory = this.conversation.directory;
    const orcs = await loadOrcs((await listConversations()).filter(c => c.directory === directory && !this.removing.has(c.id)), id, false);
    if (this.conversation.id === id) this.orcs = orcs;
  }

  private async background(slot: "counting" | "paging", work: () => Promise<void>): Promise<void> {
    if (this[slot] !== null) return;
    const poll = { left: false };
    const run = work().catch((error: unknown) => { this.failed(error); }).finally(() => {
      this[slot] = null;
      if (poll.left) this.lastSlow = Number.NEGATIVE_INFINITY;
    });
    this[slot] = run;
    await Promise.race([run, Bun.sleep(PLUGIN_WAIT_MS)]);
    poll.left = true;
  }

  private async countPlugins(id: string, uis: BoundUi[]): Promise<void> {
    const counted = await pluginCounts(id);
    if (this.conversation.id !== id || this.uis !== uis) return;
    if (!counted.ok) { this.pluginCounts = [HOST_SILENT]; return; }
    for (const count of counted.data) if (count.id === "questions") this.alerts.questions(this.chat(), count.n);
    this.pluginCounts = counted.data.flatMap(count => count.text === null ? [] : [count.text]);
  }

  private async refreshHeader(): Promise<void> {
    const id = this.conversation.id;
    const config = await loadConfig();
    const read = await readConversation(id);
    const settled = read !== null && (read.bubble === null || read.noBubble) ? await settleBubble(id) : null;
    const meta = settled !== null && settled.ok ? await readConversation(id) : read;
    const bubbleName = meta?.noBubble === true ? null : meta === null || meta.bubble === null ? null : (await readBubble(meta.bubble))?.name ?? meta.bubble;
    const subscription = meta?.antigravity ?? null;
    const profiles = subscription === null ? null : await readAntigravityProfiles();
    const viewClear = await readViewClear(id);
    await this.askMissing(id);
    if (this.conversation.id !== id) return;
    this.giveBackHeld();
    if (viewClear !== null && viewClear.at > (this.viewClears.get(id) ?? this.openedAt)) {
      this.viewClears.set(id, viewClear.at);
      this.cleared.set(id, viewClear.head);
    }
    if (meta !== null) {
      const renamed = meta.name !== this.conversation.name;
      this.current = { conversation: meta, chat: this.opened };
      if (renamed) this.retitle(meta.name, meta.directory);
    }
    this.alerts.configure(config.notifications, config.notificationChannel);
    this.model = subscription === null ? meta?.model ?? config.model : subscription.model ?? "Gemini default";
    if (subscription === null) this.learn(this.model);
    this.settings = subscription === null ? settingsLabel(meta) : "";
    this.bubbleName = bubbleName;
    this.noBubble = meta?.noBubble === true;
    this.account = await this.accountLabel(config, subscription, profiles);
  }

  private accountLine(): string | null {
    if (this.missing?.kind === "none") return NOT_SIGNED_IN;
    if (this.account.length === 0) return null;
    const context = this.conversation.antigravity === null ? contextLine(this.status?.contextTokens ?? null, this.model) : "";
    return `${this.account} · ${this.model}${this.settings}${context}`;
  }

  private async accountLabel(config: Config, subscription: Conversation["antigravity"], profiles: Awaited<ReturnType<typeof readAntigravityProfiles>> | null): Promise<string> {
    if (subscription !== null && profiles !== null) {
      const status = profiles.selected === subscription.profile ? "" : profiles.profiles.includes(subscription.profile) ? " (inactive)" : " (signed out)";
      return `gemini:${subscription.profile}${status}`;
    }
    const name = await providerOf(this.conversation.id, this.model), profile = configuredProfile(config, name);
    if (!await neverSignedIn().then(() => true, () => false)) return "accounts unreadable";
    if (name === UNROUTED || modelNameProblem(this.model) !== null) return "no provider";
    return this.missing === null ? `${name}:${profile.length > 0 ? profile : "default"}` : NOT_SIGNED_IN;
  }

  private async askMissing(id: string): Promise<MissingAccount | null> {
    const turn = this.asked += 1;
    const missing = await this.deps.missingAccount(id);
    if (this.conversation.id !== id) return missing;
    if (turn > this.answered) { this.answered = turn; this.missing = missing; }
    return this.missing;
  }

  private async answerConfirms(): Promise<void> {
    for (const confirm of this.confirms) {
      const yes = await this.ask({ kind: "confirm", question: `${confirm.agent} asks: ${confirm.question}`, panel: [] });
      await answerConfirm(this.conversation.id, confirm.id, yes);
    }
  }

  private ask(modal: { kind: "confirm"; question: string; panel: Section[] }): Promise<boolean>;
  private ask(modal: { kind: "input"; prompt: string; initial: string; secret: boolean }): Promise<string | null>;
  private ask(modal: { kind: "pick"; title: string; options: string[]; opts: PickOptions | undefined }): Promise<number | null>;
  private ask(modal: { kind: "confirm"; question: string; panel: Section[] } | { kind: "input"; prompt: string; initial: string; secret: boolean } | { kind: "pick"; title: string; options: string[]; opts: PickOptions | undefined }): Promise<boolean | string | number | null> {
    return new Promise(resolve => {
      if (modal.kind === "confirm") this.modal = { kind: "confirm", question: modal.question, panel: modal.panel, resolve: yes => { this.modal = null; resolve(yes); this.draw(); } };
      else if (modal.kind === "input") {
        const secret = modal.secret;
        if (secret) redactKeyLog(true);
        const done = (text: string | null): void => { if (secret) redactKeyLog(false); this.modal = null; resolve(text); this.draw(); };
        const input = new TextInput({ multiline: false, clipboard: this.clipboard(), secret, onSubmit: text => { done(text); }, onNote: (text, error) => { this.flash(text, error); } }, modal.initial);
        this.modal = { kind: "input", prompt: modal.prompt, input, secret, resolve: done };
      }
      else {
        const state = pickStart(modal.title, modal.options, modal.opts);
        const search = this.page === null ? new TextInput({ multiline: false, placeholder: "type to filter", clipboard: this.clipboard(), onNote: (text, error) => { this.flash(text, error); } }) : null;
        this.modal = { kind: "pick", state: search === null ? state : { ...state, digits: false }, search, resolve: index => { this.modal = null; resolve(index); this.draw(); } };
      }
      this.draw();
    });
  }

  private host(bound: BoundUi): UiHost {
    const id = this.conversation.id;
    const emit: Emit = async (event, payload) => {
      const sent = await bound.ctx.links.emit(event, payload);
      if (sent.ok) await this.startDaemon(id);
      return sent;
    };
    const links = { ...bound.ctx.links, emit };
    return { ...bound.ctx, links, note: text => { this.flash(text); },
      confirm: question => this.ask({ kind: "confirm", question, panel: [] }),
      input: (prompt, initial) => this.ask({ kind: "input", prompt, initial, secret: false }),
      pick: (title, options, opts) => this.ask({ kind: "pick", title, options, opts }),
      say: async text => { await say(this.conversation.id, text, [], "steer"); await this.startDaemon(this.conversation.id); },
      open: async path => { await this.deps.open(path); },
      attach: async plan => { await this.attach(plan); } };
  }

  private async deliverQueued(): Promise<void> {
    const id = this.conversation.id;
    const queued = (await readdir(paths.events(id)).catch((): string[] => [])).some(name => name.endsWith(".json"));
    if (queued) await this.startDaemon(id);
  }

  private async startDaemon(conversation: string): Promise<boolean> {
    const started = await this.ensureDaemon(conversation);
    if (!started.ok) this.flash(`daemon: ${started.error}`, true);
    return started.ok;
  }

  private animating(): boolean {
    return this.page === null && this.modal === null && this.busy;
  }

  private learn(model: string): void {
    if (this.learning.has(model)) return;
    this.learning.add(model);
    learnModel(this.conversation.id, model).then(learned => { if (learned) this.draw(); }, () => undefined);
  }

  private flash(text: string, error = false): void { this.note = text.replace(/\s+/g, " ").trim(); this.noteError = error; this.copied = ""; this.draw(); }

  private async copySelection(text: string): Promise<void> {
    const done = await this.copyText(text);
    if (done.ok) this.noteCopied(`copied ${text.length} character${text.length === 1 ? "" : "s"}`);
    else this.flash(`copy failed: ${done.error}`, true);
  }

  private noteCopied(text: string): void {
    if (this.page !== null || this.palette !== null) { this.flash(text); return; }
    this.copied = text;
    this.draw();
  }

  private async escape(): Promise<void> {
    if (this.signing !== null) this.signing.controller.abort();
    else if (this.opened.components.tools.stop()) this.flash("stopped the plugin tool");
    else await this.takeBack();
  }

  private async key(key: Key): Promise<void> {
    keyLog(`app ${keyLogRedacted() ? JSON.stringify({ name: key.name }) : JSON.stringify(key)} modal=${this.modal?.kind ?? "none"} page=${String(this.page !== null)}`);
    if (key.ctrl === true && key.name === "c") { await this.interrupt(); return; }
    if (await this.layerKey(key)) return;
    this.note = "";
    this.copied = "";
    this.focusComposer();
    if (key.ctrl === true && await this.chord(key)) { this.draw(); return; }
    const handled = await this.input.key(key);
    keyLog(`composer ${handled ? "took" : "left"} ${JSON.stringify(key)} focused=${String(this.input.isFocused)} selection=${JSON.stringify(editor.selection(this.composer))}`);
    if (handled) { this.draw(); return; }
    switch (key.name) {
      case "tab": await this.submit(this.busy ? "follow" : "steer"); break;
      case "escape": await this.escape(); break;
      case "pageup": case "wheelup": this.deps.terminal.scroll(key.name === "pageup" ? "page-up" : "up"); break;
      case "pagedown": case "wheeldown": this.deps.terminal.scroll(key.name === "pagedown" ? "page-down" : "down"); break;
      default: break;
    }
    this.draw();
  }

  private async layerKey(key: Key): Promise<boolean> {
    if (this.modal !== null) await this.modalKey(this.modal, key);
    else if (this.palette !== null) await this.paletteKey(this.palette, key);
    else if (this.page !== null) await this.pageKey(key);
    else return false;
    return true;
  }

  private async chord(key: Key): Promise<boolean> {
    if (key.shift === true || key.alt === true || key.cmd === true) return false;
    if ((key.name === "a" && this.composer.text.length > 0) || EDITING_CHORDS.has(key.name)) return false;
    if (key.name === "n") { await this.newConversation(); return true; }
    const own = new Map<string, () => Promise<void>>([["v", () => this.pasteImage()], ["x", () => this.removeImage()], ["o", () => this.copyCode()], ["k", () => this.openPalette()]]).get(key.name);
    if (own !== undefined) { await own(); return true; }
    const chat = this.opened;
    const chord = (): number => this.tabs().findIndex(t => t.chord === key.name);
    if (chord() === -1 && chat.plugins === null) await this.loading;
    const tab = this.opened === chat ? chord() : -1;
    if (tab === -1) return false;
    await this.openPage(tab);
    return true;
  }

  private focusComposer(): void {
    const typing = this.typing();
    if (typing !== null) { this.input.blur(); typing.focus(); return; }
    if (this.palette !== null && this.modal === null) { this.input.blur(); this.palette.input.focus(); return; }
    if (this.modal !== null || this.page !== null) this.input.blur(); else this.input.focus();
  }

  private recall(dir: -1 | 1, atEdge: boolean): boolean {
    const recalled = onRecalled(this.history, this.composer);
    if (!recalled && this.composer.text.length > 0) return false;
    if (!recalled && this.history.at !== null) this.history = browsing(this.history.entries);
    const step: Step | null = dir === -1 ? older(this.history, this.composer) : newer(this.history);
    if (step === null) return atEdge || recalled;
    this.history = step.browse;
    this.input.restore(step.state);
    return true;
  }

  private typing(): TextInput | null {
    if (this.modal?.kind === "input") return this.modal.input;
    return this.modal?.kind === "pick" ? this.modal.search : null;
  }

  private inputMouse(phase: "down" | "drag" | "up", row: number, col: number): void {
    const at = this.box;
    if (at === null || this.page !== null) return;
    const bodyRow = row - at.top - at.box.bodyTop;
    const inside = bodyRow >= 0 && bodyRow < at.box.bodyRows && col >= at.box.bodyLeft - 2;
    if (phase === "down" && !inside) return;
    const target = this.typing() ?? this.input;
    if (phase === "down" && this.modal !== null && target === this.input) {
      if (this.modal.kind === "confirm") this.modal.resolve(false); else this.modal.resolve(null);
    }
    target.mouse(phase, bodyRow, col - at.box.bodyLeft, this.deps.now());
    this.draw();
  }

  private inputWheel(dir: -1 | 1, row: number): void {
    const at = this.box;
    const bodyRow = at === null ? -1 : row - at.top - at.box.bodyTop;
    const target = this.typing() ?? this.input;
    const inside = at !== null && this.page === null && bodyRow >= 0 && bodyRow < at.box.bodyRows;
    if (!inside || !target.scroll(dir)) this.deps.terminal.scroll(dir === -1 ? "up" : "down");
    this.draw();
  }

  private async remember(text: string): Promise<void> {
    const id = this.conversation.id;
    this.history = browsing(remember(this.history.entries, text));
    if (await readConversation(id) === null || await this.doomed(id)) return;
    const saved = await recordInput(id, text).catch(() => null);
    if (saved !== null && this.conversation.id === id && this.history.at === null) this.history = browsing(saved);
  }

  private async modalKey(modal: Modal, key: Key): Promise<void> {
    if (modal.kind === "confirm") { confirmKey(modal, key); return; }
    if (modal.kind === "pick" && modal.search !== null) {
      const step = searchKey(modal.state, key);
      if (step.kind === "done") { modal.resolve(step.index); return; }
      if (step.kind === "move") modal.state = step.state;
      else {
        modal.search.focus();
        await modal.search.key(key);
        if (modal.search.value !== modal.state.query) modal.state = pickFilter(modal.state, modal.search.value);
      }
      if (this.modal === modal) this.draw();
      return;
    }
    if (modal.kind === "pick") {
      const step = pickKey(modal.state, key);
      if (step.kind === "done") { modal.resolve(step.index); return; }
      if (step.kind === "move") modal.state = step.state;
      this.draw();
      return;
    }
    if (key.name === "escape") { modal.resolve(null); return; }
    modal.input.focus();
    await modal.input.key(key);
    if (this.modal === modal) this.draw();
  }

  private async submit(delivery: "steer" | "follow"): Promise<void> {
    const text = this.composer.text.trim();
    if (text.length === 0 && this.images.length === 0) return;
    const [name = "", ...rest] = text.startsWith("/") ? text.slice(1).split(/\s+/) : [];
    const known = coreCommand(name);
    if (known !== null && rejectsArguments(known, rest)) { this.flash(`/${name} takes no arguments`, true); return; }
    this.input.setValue("");
    if (text.length > 0) await this.remember(text);
    else this.history = browsing(this.history.entries);
    if (text.startsWith("/")) { await this.command(text); return; }
    const id = this.conversation.id, input = this.input, images = this.images;
    this.images = [];
    try {
      if (await this.holdWithoutAccount(id, input, { text, images })) return;
      await say(id, text, images, delivery);
    } catch (error) { this.putBack(input, { text, images }); this.failed(error); return; }
    this.deps.terminal.scroll("end");
    await this.startDaemon(id);
    await this.poll();
  }

  private async holdWithoutAccount(id: string, input: TextInput, message: Unsent): Promise<boolean> {
    if (await this.askMissing(id) === null) return false;
    this.hold(input, message);
    this.draw();
    return true;
  }

  private hold(input: TextInput, message: Unsent): void {
    const held = this.held.get(input);
    this.held.set(input, held === undefined ? message : joined(held, message));
  }

  private giveBackHeld(): void {
    const held = this.held.get(this.input);
    if (held === undefined || this.missing !== null) return;
    this.held.delete(this.input);
    this.putBack(this.input, held);
  }

  private putBack(input: TextInput, message: Unsent): void {
    if (input !== this.input) { this.hold(input, message); return; }
    const draft = joined(message, { text: input.value, images: this.images });
    input.setValue(draft.text);
    this.images = draft.images;
  }

  private async takeBack(): Promise<void> {
    const last = this.queued.at(-1);
    if (last === undefined) return;
    const message = await unsay(this.conversation.id, last.id);
    if (message === null) return;
    this.input.setValue(message.text);
    this.history = browsing(this.history.entries);
    this.images = [...new Set([...this.images, ...message.images])];
    await this.poll();
  }

  private async copyCode(): Promise<void> {
    const code = this.opened.lastCode;
    if (code === null) { this.flash("no code block in this chat to copy"); return; }
    const osc = this.deps.terminal.copyOsc52?.(code) === true;
    const system = await this.deps.copy(code);
    const lines = code.split("\n").length;
    if (osc || system.ok) this.flash(`copied the last code block (${lines} line${lines === 1 ? "" : "s"})`);
    else this.flash(`copy failed: ${system.error}`, true);
  }

  private async removeImage(): Promise<void> {
    const last = this.images.at(-1);
    if (last === undefined) { this.flash("no image attached", true); return; }
    this.images = this.images.slice(0, -1);
    this.flash(`image removed (${this.images.length} left)`);
  }

  private async pasteImage(): Promise<void> {
    try {
      const read = await this.deps.clipboard();
      if (!read.ok) { this.flash(`paste failed: ${read.error}`, true); return; }
      const saved = await saveImage(this.conversation.id, read.data);
      if (!saved.ok) { this.flash(`paste failed: ${saved.error}`, true); return; }
      this.images.push(saved.data);
      this.flash(`image attached (${this.images.length})`);
    } catch (error) { this.flash(`paste failed: ${errorMessage(error)}`, true); }
  }

  private async openPalette(): Promise<void> {
    const input = new TextInput({ multiline: false, clipboard: this.clipboard(), onNote: (text, error) => { this.flash(text, error); } });
    const orcs = this.orcs.map(orc => ({ ...orc, current: orc.id === this.conversation.id }));
    this.palette = { input, orcs, directory: this.conversation.directory, index: 0, query: "" };
    this.page = null;
    this.draw();
    await this.reloadPalette();
  }

  private openPaletteNow(): Palette | null { return this.palette; }

  private async reloadPalette(): Promise<void> {
    if (this.palette === null) return;
    const current = this.conversation.id;
    const orcs = await loadOrcs((await listConversations()).filter(c => !this.removing.has(c.id)), current, true);
    const shown = this.openPaletteNow();
    if (shown === null || this.conversation.id !== current) return;
    this.palette = paletteRefresh(shown, orcs);
    this.draw();
  }

  private async paletteKey(palette: Palette, key: Key): Promise<void> {
    const action = paletteAction(key);
    if (action.kind === "type") {
      palette.input.focus();
      await palette.input.key(key);
      const shown = this.palette;
      if (shown !== null && shown.input === palette.input && shown.input.value !== shown.query) this.palette = paletteFilter(shown, shown.input.value);
    } else if (action.kind === "move") this.palette = paletteMove(palette, action.by);
    else await this.paletteDo(action, paletteSelected(palette));
    this.draw();
  }

  private async paletteDo(action: Exclude<PaletteAction, { kind: "type" | "move" }>, orc: Orc | null): Promise<void> {
    if (action.kind === "close") { this.palette = null; return; }
    if (action.kind === "new") { this.palette = null; await this.newConversation(); return; }
    if (orc === null) { this.flash("no orc selected"); return; }
    switch (action.kind) {
      case "open": await this.openHere(orc); return;
      case "tab": await this.openTab(orc); return;
      case "rename": await this.renameOrc(orc); return;
      case "delete": await this.deleteOrc(orc.id); await this.reloadPalette(); return;
    }
  }

  private async openHere(orc: Orc): Promise<void> {
    this.palette = null;
    if (orc.id === this.conversation.id) return;
    const conversation = await this.doomed(orc.id) ? null : await readConversation(orc.id);
    if (conversation === null) { this.flash(`${orc.name} no longer exists`, true); return; }
    this.switchTo(conversation, "close");
  }

  private async openTab(orc: Orc): Promise<void> {
    const command = `orca open ${orc.id}`;
    const self = selfCommand();
    if (!self.ok) { this.flash(self.error, true); return; }
    const opened = await this.deps.newTab([...self.data, "open", orc.id], orc.directory);
    if (opened.ok) { this.palette = null; this.flash(`${orc.name}: ${opened.data}`); return; }
    const copied = await this.copyText(command);
    this.flash(copied.ok ? `${opened.error}; copied \`${command}\`: paste it in a new terminal tab` : `${opened.error}; run \`${command}\` in a new terminal tab`);
  }

  private async renameOrc(orc: Orc): Promise<void> {
    const name = await this.ask({ kind: "input", prompt: "rename the orc: ", initial: orc.name, secret: false });
    if (name === null) return;
    const renamed = await renameConversation(orc.id, name);
    if (!renamed.ok) { this.flash(`rename: ${renamed.error}`, true); return; }
    this.flash(`renamed to ${renamed.data.conversation.name}${renamed.data.bubble === null ? "" : " (its bubble too)"}`);
    this.lastSlow = Number.NEGATIVE_INFINITY;
    await this.reloadPalette();
  }

  private async newConversation(bubble: string | null = null): Promise<void> {
    const choice = bubble !== null ? { kind: "join" as const, id: bubble } : await this.chooseBubble("bubble for the new chat");
    if (choice === null) return;
    const created = await newChat(this.folder());
    const applied = await this.applyBubble(created.id, choice);
    if (!applied) return;
    this.page = null;
    this.switchTo((await readConversation(created.id)) ?? created, "close");
  }

  private folder(): string { return this.current?.conversation.directory ?? this.deps.directory; }

  private async chooseBubble(title: string): Promise<BubbleChoice | null> {
    const { options, choices } = await bubbleChoices(this.folder());
    const pick = await this.ask({ kind: "pick", title, options, opts: undefined });
    return pick === null ? null : choices[pick] ?? null;
  }

  private async applyBubble(conversation: string, choice: BubbleChoice): Promise<boolean> {
    if (choice.kind === "none") { const misc = await joinMisc(conversation); if (!misc.ok) this.flash(misc.error, true); return misc.ok; }
    if (choice.kind === "join") { const joined = await joinBubble(conversation, choice.id); if (!joined.ok) this.flash(joined.error, true); return joined.ok; }
    const name = await this.ask({ kind: "input", prompt: "name the new bubble: ", initial: basename(this.folder()), secret: false });
    if (name === null) return false;
    const made = await createBubble(conversation, name);
    if (!made.ok) this.flash(made.error, true); else this.flash(`new bubble ${made.data.name}`);
    return made.ok;
  }

  private async offerBubble(): Promise<void> {
    const choice = await this.chooseBubble("bubble for this chat") ?? { kind: "none" as const };
    const id = this.conversation.id;
    if (!await this.applyBubble(id, choice)) return;
    const conversation = await readConversation(id);
    if (conversation !== null && this.conversation.id === id) this.switchTo(conversation, "close");
    this.lastSlow = Number.NEGATIVE_INFINITY;
    await this.poll();
  }

  private async renameBubbleRow(row: Row | undefined): Promise<void> {
    const target = bubbleTarget(row);
    if (target.kind !== "bubble") { this.flash("e renames a bubble: select its row"); return; }
    const bubble = await readBubble(target.id);
    if (bubble === null) return;
    const name = await this.ask({ kind: "input", prompt: "rename the bubble: ", initial: bubble.name, secret: false });
    if (name === null) return;
    const renamed = await renameNamedBubble(bubble.id, name);
    if (!renamed.ok) { this.flash(`rename: ${renamed.error}`, true); return; }
    this.flash(`${renamed.data.from} → ${renamed.data.bubble.name}`);
  }

  private async deleteRow(row: Row | undefined): Promise<void> {
    const target = bubbleTarget(row);
    switch (target.kind) {
      case "conversation": await this.deleteOrc(target.id); return;
      case "bubble": await this.deleteBubble(target.id, false); return;
      case "none": this.flash("d deletes a bubble or a chat: select its row"); return;
    }
  }

  private async deleteBubble(id: string, changed: boolean): Promise<void> {
    const found = await this.bubblePreview(id);
    if (found === null) return;
    const count = found.chats.length;
    const yes = await this.ask({ kind: "confirm", question: `delete it${count === 0 ? "" : ` and its ${count} chat${count === 1 ? "" : "s"}`}?`, panel: deletePanel(found, changed) });
    if (!yes) return;
    const begun = await beginBubbleDelete(id, found.chats.map(c => c.id));
    if (!begun.ok) { this.flash(`delete: ${begun.error}`, true); return; }
    if (begun.data.kind === "changed") { await this.deleteBubble(id, true); return; }
    const { chats, finish } = begun.data;
    await this.bubbleGoing(found.bubble, found.chats.filter(c => chats.includes(c.id)), finish);
  }

  private async bubblePreview(id: string): Promise<DeletePreview | null> {
    const page = this.page, tab = this.shownTab();
    if (this.previewing) return null;
    this.previewing = true;
    this.flash("checking what goes with the bubble…");
    const found = await previewBubbleDelete(id).catch((error: unknown) => fail(errorMessage(error))).finally(() => { this.previewing = false; });
    this.note = "";
    if (!found.ok) { this.flash(found.error, true); return null; }
    return this.page !== null && this.page === page && this.shownTab() === tab && this.modal === null ? found.data : null;
  }

  private async bubbleGoing(bubble: Bubble, chats: Conversation[], finish: () => Promise<Result<Removal>>): Promise<void> {
    const name = bubble.name, progress = { text: `deleting bubble ${name}…`, error: false };
    for (const chat of chats) this.forget(chat.id);
    if (this.page !== null) this.page.rows = this.page.rows.filter(shown => shown.id !== `bubble:${bubble.id}`);
    this.flash(progress.text);
    finish().catch((error: unknown) => fail(errorMessage(error))).then(done => {
      progress.error = !done.ok || done.data.warning !== null;
      progress.text = done.ok ? this.bubbleGone(name, done.data) : `bubble ${name} not deleted: ${done.error}`;
      this.lastSlow = Number.NEGATIVE_INFINITY;
      this.flash(progress.text, progress.error);
    }, (error: unknown) => { this.failed(error); });
    const open = chats.find(chat => chat.id === this.conversation.id);
    if (open !== undefined) await this.leave(open, progress);
    for (const chat of chats) this.drafts.delete(chat.id);
  }

  private bubbleGone(name: string, done: Removal): string {
    const chats = done.chats === 0 ? "" : ` and ${done.chats} chat${done.chats === 1 ? "" : "s"}`;
    const extra = [...(done.left.length === 0 ? [] : [`moved to another bubble meanwhile, so kept: ${done.left.join(", ")}`]), ...(done.warning === null ? [] : [done.warning]), ...done.notes];
    return `deleted bubble ${name}${chats}${extra.length > 0 ? ` (${extra.join("; ")})` : ""}`;
  }

  private forget(id: string): void {
    this.removing.add(id);
    this.chats.delete(id);
    this.orcs = this.orcs.filter(orc => orc.id !== id);
    if (this.page !== null) this.page.rows = this.page.rows.filter(shown => shown.id !== `conversation:${id}`);
  }

  private async leave(gone: Conversation, progress: { text: string; error: boolean }): Promise<void> {
    const other = await this.nextOrc(gone);
    this.switchTo(other ?? await newChat(gone.directory), "keep");
    await this.loading;
    this.flash(progress.text, progress.error);
  }

  private async deleteOrc(id: string): Promise<void> {
    const meta = await readConversation(id);
    if (meta === null) return;
    const yes = await this.ask({ kind: "confirm", question: `delete chat ${meta.name}? its transcript, agents, worktrees and data go (the bubble stays)`, panel: [] });
    if (!yes) return;
    this.removing.add(meta.id);
    const marked = await markDeleting(meta.id);
    if (!marked.ok) { this.removing.delete(meta.id); this.flash(`delete: ${marked.error}`, true); return; }
    this.forget(meta.id);
    const progress = { text: `deleting ${meta.name}…`, error: false };
    this.flash(progress.text);
    this.removal(meta).then(done => { progress.text = done.text; progress.error = done.error; this.flash(done.text, done.error); }, (error: unknown) => { this.failed(error); });
    if (meta.id === this.conversation.id) await this.leave(meta, progress);
    this.drafts.delete(meta.id);
  }

  private async nextOrc(gone: Conversation): Promise<Conversation | null> {
    const left = (await listConversations()).filter(c => c.directory === gone.directory && c.id !== gone.id && !this.removing.has(c.id));
    const times = await Promise.all(left.map(async c => ({ c, at: await transcriptTime(c.id) })));
    return times.sort((a, b) => b.at - a.at).at(0)?.c ?? null;
  }

  private async removal(meta: Conversation): Promise<{ text: string; error: boolean }> {
    const notes: string[] = [];
    const removed = await removeConversation(meta.id, text => { notes.push(text.trim()); }).catch((error: unknown) => fail(errorMessage(error)));
    if (!removed.ok) return { text: `delete ${meta.name} failed: ${removed.error}`, error: true };
    return { text: `deleted ${meta.name}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`, error: false };
  }

  private ownCommands(): Map<string, () => Promise<void>> {
    const quit = () => this.quit();
    return new Map<string, () => Promise<void>>([["quit", quit], ["close", quit], ["kill", () => this.kill()], ["help", async () => { this.help(); }],
      ["copy", () => this.copyCode()], ["plugins", () => this.openPage(this.tabs().findIndex(t => t.id === "plugins"))]]);
  }

  private help(): void {
    this.flash(`Enter send · Shift+Enter new line · Tab queue after the work · Esc take back · Ctrl+C or /stop stop the turn · Ctrl+C twice or /kill stop this chat's agents and quit · /close quit, the daemon and agents keep running · Ctrl+K orcs: this folder's chats, typing searches every folder (Enter open here · Ctrl+O new terminal tab · Ctrl+N new · Ctrl+R rename · Ctrl+D delete) · Ctrl+A agents · Ctrl+B bubbles · Ctrl+P plugins · Ctrl+V image · Ctrl+X remove image · Ctrl+O or /copy copy the last code block · Ctrl+N new orc · ↑/↓ earlier input · ⌥←/→ words · ⌘←/→ line · ⌘A select all · ⌘Z/⌘⇧Z undo/redo (Ctrl+Z/Ctrl+Y) · ⌘C/⌘X/⌘V copy/cut/paste · ${COMMANDS.map(c => `/${c.name}`).join(" ")}${this.commands().map(c => ` /${c.name}`).join("")}`);
  }

  private async command(text: string): Promise<void> {
    const [name = "", ...rest] = text.slice(1).split(/\s+/);
    const args = rest.join(" ");
    const local = this.ownCommands().get(name);
    if (local !== undefined) { await local(); return; }
    const core = coreCommand(name);
    if (core !== null && core.run !== null) { await this.runCore(core, core.run, rest.filter(a => a.length > 0)); return; }
    const find = () => this.uis.flatMap(bound => bound.ui.commands.map(command => ({ bound, command }))).find(c => c.command.name === name);
    const scopedTo = () => { const bound = this.uis.find(b => b.name === name); const command = bound?.ui.commands.find(c => c.name === rest[0]); return bound === undefined || command === undefined ? undefined : { bound, command }; };
    const chat = this.opened;
    if (find() === undefined && scopedTo() === undefined) await this.loading;
    if (this.opened !== chat) { this.flash(`/${name} was not run: the chat changed`); return; }
    const scoped = scopedTo();
    if (scoped !== undefined) {
      try { await scoped.command.run(rest.slice(1).join(" "), this.host(scoped.bound)); await this.deliverQueued(); } catch (error) { this.flash(`/${name} ${scoped.command.name}: ${errorMessage(error)}`, true); }
      return;
    }
    const own = find();
    if (own === undefined) { this.flash(`unknown command /${name}`); return; }
    try { await own.command.run(args, this.host(own.bound)); await this.deliverQueued(); } catch (error) { this.flash(`/${name}: ${errorMessage(error)}`, true); }
  }

  private commandContext(signal: AbortSignal | null, write: (text: string) => void): CommandContext {
    const id = this.conversation.id;
    const fallback = this.conversation;
    return {
      conversation: async () => ok((await readConversation(id)) ?? fallback),
      directory: this.deps.directory,
      ensureDaemon: conversation => this.ensureDaemon(conversation),
      stopAgents: conversation => this.deps.stopAgents(conversation),
      write,
      openBrowser: async url => (await this.deps.openUrl(url)).ok,
      handOver: async argv => ok(await this.handingOver(() => this.deps.terminal.handOver(argv, fallback.directory))),
      secret: async prompt => {
        const typed = await this.ask({ kind: "input", prompt, initial: "", secret: true });
        return typed === null ? fail("API key entry cancelled.") : ok(typed);
      },
      input: async (prompt, initial) => {
        const typed = await this.ask({ kind: "input", prompt, initial, secret: false });
        return typed === null ? fail("cancelled; nothing was saved.") : ok(typed);
      },
      signal,
    };
  }

  private async runCore(c: CoreCommand, run: Run, given: string[]): Promise<void> {
    const ctx = this.commandContext(null, () => {});
    let args = given;
    if (args.length === 0 && c.ask !== null) {
      if (c.ask.kind === "input") {
        const typed = await this.ask({ kind: "input", prompt: c.ask.prompt, initial: await c.ask.initial(ctx), secret: false });
        if (typed === null) return;
        args = [typed];
      } else {
        const listed = await c.ask.choices(ctx);
        if (!listed.ok) { this.flash(`/${c.name}: ${listed.error}`, true); return; }
        const picked = await this.choose(listed.data.title, listed.data.choices);
        if (picked === null) return;
        args = [picked];
        if (c.name === "login") {
          const [provider = picked, ...flags] = picked.split(" ");
          const optional = provider !== "gemini";
          const name = await this.ask({ kind: "input", prompt: `Account name for ${provider}${flags.length > 0 ? " (API key)" : ""}${optional ? ` [${DEFAULT_PROFILE}]` : ""}: `, initial: "", secret: false });
          if (name === null) return;
          args = [provider, optional && name.trim().length === 0 ? DEFAULT_PROFILE : name.trim(), ...flags];
        }
      }
    }
    const authenticating = c.name === "login" || c.name === "logout" || (c.name === "accounts" && args[0]?.startsWith("gemini:") === true);
    if (this.signing !== null && (authenticating || c.name === "accounts")) { this.flash("an account change is already waiting; esc cancels it", true); return; }
    const signing = authenticating ? { controller: new AbortController(), text: c.name === "logout" ? "signing out…   esc cancels" : "signing in…   esc cancels" } : null;
    if (signing !== null) {
      this.signing = signing;
      ctx.signal = signing.controller.signal;
      ctx.write = text => { signing.text = `${text.trim()}   esc cancels`; this.draw(); };
    }
    this.draw();
    const done = await run(args, ctx).catch((error: unknown) => fail(errorMessage(error)));
    if (signing !== null) this.signing = null;
    if (!done.ok) { this.flash(`/${c.name}: ${done.error}`, true); return; }
    await this.refreshHeader();
    this.flash(done.data);
  }

  private async choose<T>(title: string, choices: Choice<T>[]): Promise<T | null> {
    if (choices.length === 0) return null;
    const at = choices.findIndex(c => c.current);
    const picked = await this.ask({ kind: "pick", title, options: choices.map(c => c.detail.length > 0 ? `${c.label}  ${c.detail}` : c.label), opts: { current: at === -1 ? null : at } });
    return picked === null ? null : choices[picked]?.value ?? null;
  }

  private commands(): { name: string }[] {
    const seen = new Map<string, { name: string }>();
    for (const command of this.uis.flatMap(bound => bound.ui.commands)) if (!seen.has(command.name)) seen.set(command.name, command);
    return [...seen.values()];
  }

  private pluginPages(): Map<string, Tab[]> {
    return new Map(this.uis.map(bound => [bound.name, bound.ui.tabs]));
  }

  private openPluginPage(row: Row | undefined): void {
    const page = this.page;
    if (page === null || row === undefined || isProblem(row)) return;
    const at = this.tabs().findIndex(t => t.plugin !== null && t.plugin.name === row.id);
    if (at === -1) { page.status = this.activePlugins.includes(row.id) ? `${row.id} has no page; it adds tools or background work` : `${row.id} is off; t turns it on`; this.draw(); return; }
    this.openPage(at).catch((error: unknown) => { this.failed(error); });
  }

  private async togglePlugin(row: Row | undefined): Promise<void> {
    if (row === undefined || isProblem(row)) return;
    const name = row.id, on = this.activePlugins.includes(name) || (this.pluginsPage?.enabled.includes(name) ?? false);
    const ensured = this.conversation.bubble === null ? await ensureBubble(this.conversation.id) : null;
    if (ensured !== null && !ensured.ok) { this.flash(ensured.error, true); return; }
    const bubble = ensured === null ? this.conversation.bubble : ensured.data.id;
    if (bubble === null) return;
    const switched = await setBubblePlugin(bubble, name, on ? "off" : "on");
    if (!switched.ok) { this.flash(switched.error, true); return; }
    const index = this.page?.index ?? 0;
    this.switchTo((await readConversation(this.conversation.id)) ?? this.conversation, "keep");
    await this.loading;
    await this.openPage(this.tabs().findIndex(t => t.id === "plugins"));
    if (this.page !== null) { this.page.index = index; this.page.status = `${name} ${on ? "off" : "on"} for this bubble (agents pick it up from their next turn)`; await this.loadPage(); }
    this.draw();
  }


  private async interrupt(): Promise<void> {
    const now = this.deps.now();
    if (now - this.lastCtrlC < AGAIN_MS) { await this.kill(); return; }
    this.lastCtrlC = now;
    const stop = coreCommand("stop")?.run ?? null;
    if (stop === null) return;
    const running = (await readStatus(this.conversation.id).catch(() => null))?.state === "turn";
    const done = await stop([], this.commandContext(null, () => undefined)).catch((error: unknown) => fail(errorMessage(error)));
    if (!done.ok) { this.flash(`${done.error} · Ctrl+C again to stop every agent and quit`, true); return; }
    this.flash(`${running ? "orchestrator stopped, agents keep running" : "nothing is running"} · Ctrl+C again to stop every agent and quit`);
  }

  private async kill(): Promise<void> {
    if (this.quitting) return;
    this.flash("stopping every agent, then quitting…");
    const kill = coreCommand("kill")?.run ?? null;
    if (kill !== null) await kill([], this.commandContext(null, () => undefined)).catch(() => undefined);
    await this.quit();
  }

  private async quit(): Promise<void> {
    this.quitting = true;
    this.stop();
    this.deps.exit(0);
  }

  private action(action: screens.ScreenAction): void {
    if (action.kind === "toggle") {
      if (this.open.has(action.key)) this.open.delete(action.key); else this.open.add(action.key);
      this.render();
      this.draw();
    } else if (action.kind === "earlier") {
      this.earlier(action.all);
    } else if (action.kind === "open") {
      const tab = this.tabs().findIndex(t => t.id === action.tab);
      if (tab !== -1) this.openPage(tab).catch((error: unknown) => { this.failed(error); });
    } else if (action.kind === "input") {
      this.inputMouse(action.phase, action.row, action.col);
    } else if (action.kind === "wheel") {
      this.inputWheel(action.dir, action.row);
    } else if (action.kind === "copy") {
      this.copySelection(action.text).catch((error: unknown) => { this.failed(error); });
    } else if (action.kind === "hover") {
      this.current?.chat.components.hover(action.url);
    } else {
      this.openLink(action.url);
    }
  }

  private openLink(url: string): void {
    if (!OPENABLE.test(url)) {
      if (this.current?.chat.components.click(url) !== true) this.flash(`not opened: ${url}`);
      return;
    }
    this.deps.openUrl(url).then(done => { this.flash(done.ok ? `opened ${url}` : `${done.error}: ${url}`, !done.ok); }, (error: unknown) => { this.failed(error); });
  }

  private tabs(): (WorkTab & { chord: string | null; plugin: BoundUi | null })[] {
    return [{ id: "agents", title: "Agents", count: null, native: true, chord: "a", plugin: null },
      { id: "bubbles", title: "Bubbles", count: null, native: true, chord: "b", plugin: null },
      { id: "plugins", title: "Plugins", count: null, native: true, chord: "p", plugin: null },
      ...this.uis.flatMap(bound => bound.ui.tabs.map(tab => ({ id: tab.id, title: tab.title, count: null, native: false, chord: tab.chord, plugin: bound })))];
  }

  private async openPage(tab: number): Promise<void> {
    this.page = { tab, index: 0, top: 0, detailTop: 0, rows: [], details: [], error: null, status: "", archiveOpen: false, view: null, viewTried: false };
    await this.loadPage();
    this.draw();
  }

  private async loadPage(): Promise<void> {
    const page = this.page;
    if (page === null) return;
    const tab = this.tabs()[page.tab];
    if (tab === undefined) return;
    try {
      if (tab.plugin === null && tab.id === "plugins") {
        const registry = await hostRegistry(this.conversation.id);
        if (!registry.ok) throw new Error(registry.error);
        this.pluginsPage = { plugins: registry.data.plugins, problems: registry.data.problems, enabled: registry.data.enabled };
        page.rows = pluginRows(this.pluginsPage.plugins, this.pluginsPage.problems, this.pluginsPage.enabled, this.pluginPages());
      } else if (tab.plugin === null && tab.id === "bubbles") {
        this.bubbles = await bubbleEntries(this.conversation.directory);
        page.rows = bubbleRows(this.bubbles, this.conversation.id);
      } else if (tab.plugin === null) {
        const runs = await agentRuns(this.conversation.id);
        const selected = page.rows[page.index]?.id;
        page.rows = agentRows(runs, localClock(this.deps.now()));
        const kept = page.rows.findIndex(row => row.id === selected);
        if (kept !== -1) page.index = kept;
      } else if (await this.pluginTabRows(page, tab.plugin, tab.id)) return;
      page.index = settleRow(page.rows, page.index);
      page.error = null;
      const row = page.rows[page.index];
      const details = row === undefined ? [] : await this.details(tab, row);
      if (page.rows[page.index]?.id === row?.id) page.details = details;
    } catch (error) { page.error = errorMessage(error); page.rows = []; page.details = []; }
  }

  private async pluginTabRows(page: Page, plugin: BoundUi, id: string): Promise<boolean> {
    if (await this.componentPage(page, plugin.name, id)) return true;
    const def = plugin.ui.tabs.find(t => t.id === id);
    const rows = def === undefined ? [] : await def.rows(plugin.ctx);
    page.rows = shelved(rows, await shelfEntry(this.conversation.id, shelfKey(plugin.name, id)), page.archiveOpen);
    return false;
  }

  private async componentPage(page: Page, plugin: string, id: string): Promise<boolean> {
    if (!page.viewTried) {
      page.viewTried = true;
      page.view = await this.opened.components.tab(plugin, id);
    }
    const view = page.view;
    if (view === null || view.failed() !== null) return false;
    view.refresh();
    page.rows = [];
    page.details = [];
    page.error = null;
    return true;
  }

  private shownView: MountedTab | null = null;

  private componentKey(key: Key, char: string): boolean {
    const view = this.liveView();
    if (view === null || key.name === "escape") return false;
    if (view.press(key)) return true;
    if (view.failed() !== null) { this.reloadPage(); return true; }
    const moves = ["tab", "left", "right"].includes(key.name) || /^[1-9hlqr]$/.test(char);
    return !moves;
  }

  private liveView(): MountedTab | null {
    const view = this.page?.view ?? null;
    return view !== null && view.failed() === null ? view : null;
  }

  private async details(tab: ReturnType<App["tabs"]>[number], row: Row): Promise<Section[]> {
    if (tab.plugin !== null) {
      if (isHeading(row)) return [];
      const own = await tab.plugin.ui.tabs.find(t => t.id === tab.id)?.details(row, tab.plugin.ctx) ?? [];
      return [...archivedSection(await shelfEntry(this.conversation.id, shelfKey(tab.plugin.name, tab.id)), row), ...own];
    }
    if (tab.id === "bubbles") return bubbleDetails(this.bubbles, row);
    if (tab.id === "plugins") return this.pluginsPage === null ? [] : pluginDetails(this.pluginsPage.plugins, this.pluginsPage.problems, this.pluginsPage.enabled, this.pluginPages(), row);
    const run = (await listRuns(this.conversation.id)).find(r => r.agent === row.id);
    if (run === undefined) return [];
    const log = await readFile(run.log, "utf8").catch(() => "");
    return [{ title: "Run", lines: [`state ${run.state}${live(run) ? " (live)" : ""}`, `bundle ${run.bundle} · branch ${run.branch} · runner ${run.runner}`, `started ${run.startedAt}${run.endedAt === null ? "" : ` · ended ${run.endedAt}`}`, ...(run.error === null ? [] : [`error ${run.error}`]), `log ${run.log}`] },
      { title: "Log (last lines)", lines: log.split("\n").slice(-30) }];
  }

  private async pageKey(key: Key): Promise<void> {
    const page = this.page;
    if (page === null) return;
    const tabs = this.tabs();
    const tab = tabs[page.tab];
    const char = key.name === "char" ? key.text ?? "" : "";
    if (this.componentKey(key, char)) { this.draw(); return; }
    if (key.name === "escape" || char === "q") { this.page = null; this.draw(); return; }
    if (key.name === "wheelup" || key.name === "wheeldown") { await this.pageWheel(page, key); return; }
    if (key.name === "down" || char === "j") selectRow(page, stepRow(page.rows, page.index, 1));
    else if (key.name === "up" || char === "k") selectRow(page, stepRow(page.rows, page.index, -1));
    else if (key.name === "tab" || key.name === "right" || char === "l") turnPage(page, (page.tab + 1) % tabs.length);
    else if (key.name === "left" || char === "h") turnPage(page, (page.tab - 1 + tabs.length) % tabs.length);
    else if (/^[1-9]$/.test(char) && Number(char) <= tabs.length) turnPage(page, Number(char) - 1);
    else if (key.name === "pagedown") page.detailTop += 10;
    else if (key.name === "pageup") page.detailTop = Math.max(0, page.detailTop - 10);
    else if (char === "r") page.status = "";
    else if (tab?.id === "bubbles" && (key.name === "enter" || char === "n")) { await this.bubbleEnter(page.rows[page.index]); return; }
    else if (tab?.id === "bubbles" && char === "d") await this.deleteRow(page.rows[page.index]);
    else if (tab?.id === "bubbles" && char === "e") await this.renameBubbleRow(page.rows[page.index]);
    else if (tab?.id === "plugins" && key.name === "enter") { this.openPluginPage(page.rows[page.index]); return; }
    else if (tab?.id === "plugins" && char === "t") { await this.togglePlugin(page.rows[page.index]); return; }
    else if (tab?.id === "agents" && key.name === "enter") { await this.attachAgent(page.rows[page.index]); }
    else if (tab?.id === "agents" && char === "s") await this.stopRow(page);
    else if (tab !== undefined && tab.plugin !== null && (char === "a" || char === "A" || char === "u" || (key.name === "enter" && isHeading(page.rows[page.index])))) await this.shelve(tab.plugin, tab.id, page, char);
    else if (tab !== undefined && tab.plugin !== null) await this.tabAction(page, tab.plugin, tab.id, key.name === "enter" ? "enter" : char);
    await this.loadPage();
    this.draw();
  }

  private async tabAction(page: Page, plugin: BoundUi, id: string, pressed: string): Promise<void> {
    const def = plugin.ui.tabs.find(t => t.id === id);
    const action = isHeading(page.rows[page.index]) ? undefined : def?.actions.find(a => a.key === pressed);
    if (action === undefined) return;
    try { await action.run(page.rows[page.index] ?? null, this.host(plugin)); await this.deliverQueued(); } catch (error) { page.status = `${action.label}: ${errorMessage(error)}`; }
  }

  private async pageWheel(page: Page, key: Key): Promise<void> {
    const to = wheelWork(page, key.name === "wheelup" ? -1 : 1, key.y === undefined ? null : key.y - 1, this.deps.terminal.rows);
    const moved = to.index !== page.index;
    page.detailTop = to.detailTop;
    selectRow(page, to.index);
    if (moved) await this.loadPage();
    this.draw();
  }

  private async shelve(plugin: BoundUi, tabId: string, page: Page, char: string): Promise<void> {
    const key = shelfKey(plugin.name, tabId), id = this.conversation.id, now = new Date().toISOString();
    const row = page.rows[page.index];
    const entry = await shelfEntry(id, key);
    if (char === "") { page.archiveOpen = !page.archiveOpen; return; }
    if (char === "A") {
      const active = page.rows.filter(r => !isHeading(r) && entry.archived[r.id] === undefined);
      if (active.length === 0) { page.status = "nothing to archive"; return; }
      if (!await this.ask({ kind: "confirm", question: `archive all ${active.length} on this tab? (u restores)`, panel: [] })) return;
      await archiveItems(id, key, active.map(r => r.id), now);
      page.status = `archived ${active.length}`;
      return;
    }
    if (row === undefined || isHeading(row)) return;
    if (char === "a") {
      if (entry.archived[row.id] !== undefined) { page.status = `${row.name} is already archived; u restores it`; return; }
      await archiveItems(id, key, [row.id], now);
      page.status = `archived ${row.name}`;
      return;
    }
    if (entry.archived[row.id] === undefined) { page.status = `${row.name} is not archived`; return; }
    await restoreItems(id, key, [row.id], now);
    page.status = `restored ${row.name}`;
  }

  private async attach(plan: Attach): Promise<void> {
    if (plan.kind === "shown") { this.flash(plan.note); return; }
    const code = await this.handingOver(() => this.deps.terminal.handOver(plan.argv, process.cwd()));
    this.render();
    this.flash(code === 0 ? "back from the window" : `the window exited ${code}`);
  }

  private async stopRow(page: Page): Promise<void> {
    const row = page.rows[page.index];
    if (row !== undefined && !isHeading(row)) page.status = await stopAgent(this.conversation.id, row.id);
  }

  private async attachAgent(row: Row | undefined): Promise<void> {
    if (row === undefined || isHeading(row)) return;
    const run = (await listRuns(this.conversation.id)).find(r => r.agent === row.id);
    if (run === undefined || !live(run)) { this.flash(`${row.id} is not running`); return; }
    const runner = (await runners(this.conversation.id)).find(r => r.name === run.runner);
    if (runner === undefined) { this.flash(`${row.id} runs in ${run.runner}, which is off in this bubble`, true); return; }
    const plan = await runner.attach(this.conversation.id, run.agent);
    if (!plan.ok) { this.flash(plan.error, true); return; }
    await this.attach(plan.data);
  }

  private async bubbleEnter(row: Row | undefined): Promise<void> {
    const target = bubbleTarget(row);
    if (target.kind === "bubble") {
      if (this.bubbles.entries.some(e => e.bubble.id === target.id && e.unfinished !== null)) { this.flash("this bubble is half deleted; d finishes it", true); return; }
      await this.newConversation(target.id);
      return;
    }
    if (target.kind !== "conversation") return;
    const conversation = await readConversation(target.id);
    if (conversation === null) return;
    if (await this.doomed(conversation.id)) { this.flash(`${conversation.name} is being deleted`, true); return; }
    this.page = null;
    if (conversation.id !== this.conversation.id) this.switchTo(conversation, "close");
    this.draw();
  }

  private drewComponent(): boolean {
    if (this.stopped) return true;
    this.current?.chat.components.frame();
    const shown = this.page?.view ?? null;
    if (this.shownView !== null && this.shownView !== shown) this.shownView.dispose();
    this.shownView = shown;
    const view = this.liveView();
    if (view === null) return false;
    this.drawComponentPage(view);
    return true;
  }

  private drawComponentPage(view: MountedTab): void {
    const t = this.deps.terminal, page = this.page;
    if (page === null) return;
    const tabs = this.tabs();
    const hint = view.hint();
    const status = this.modal !== null ? this.modalLine(this.modal) : this.note.length > 0 ? this.note : page.status.length > 0 ? page.status
      : dim(`${hint}${hint.length > 0 ? " · " : ""}tab switch · esc close`);
    const head = renderWork({ tabs, active: page.tab, rows: [], index: 0, top: 0, pick: null, details: [], detailTop: 0, status: "", error: null }, t.cols, t.rows)[0] ?? "";
    const height = Math.max(1, t.rows - 3);
    const rows = [head, "", ...Array.from({ length: height }, () => ""), fit(status, t.cols)];
    const before = view.mounted();
    t.show({ kind: "page", rows, cursor: 0, col: 0, component: { key: view.key, top: 2, height, mount: (ctx, width, rowsFor) => view.mount(ctx, width, rowsFor) } });
    if (view.failed() !== null) this.reloadPage();
    else if (!before && view.mounted() && view.hint() !== hint) this.draw();
  }

  private drawPage(page: Page): void {
    const t = this.deps.terminal;
    const tabs = this.tabs();
    const tab = tabs[page.tab];
    const actions = pageActions(tab);
    const status = this.modal !== null ? this.modalLine(this.modal) : this.note.length > 0 ? this.note : page.status.length > 0 ? page.status
      : dim(`j/k move · tab/h/l switch · ${actions}${actions.length > 0 ? " · " : ""}r reload · esc close`);
    page.top = workTop(page, t.rows);
    const asked = this.modal?.kind === "confirm" && this.modal.panel.length > 0 ? panelView(this.modal.panel, page, t.cols) : null;
    const shown = asked ?? { rows: page.rows, index: page.index, top: page.top, details: page.details, detailTop: page.detailTop };
    t.show({ kind: "page", rows: renderWork({ tabs, active: page.tab, ...shown, pick: this.modal?.kind === "pick" ? this.modal.state : null, status, error: page.error }, t.cols, t.rows), cursor: 0, col: 0, component: null });
  }

  private draw(): void {
    const t = this.deps.terminal;
    this.focusComposer();
    if (this.drewComponent()) return;
    if (this.page !== null) { this.drawPage(this.page); return; }
    const cols = t.cols;
    const footer: string[] = [];
    let cursor: { row: number; col: number } | null = null;
    if (this.modal?.kind === "pick") footer.push(fit(this.modalLine(this.modal), cols), ...pickRows(this.modal.state, cols, PICK_ROWS + 1));
    const composing = this.modal?.kind === "input" ? { prompt: this.modal.prompt, input: this.modal.input }
      : this.modal?.kind === "pick" && this.modal.search !== null ? { prompt: "/ ", input: this.modal.search } : { prompt: "› ", input: this.input };
    const chat = this.opened;
    const plugins = chat.plugins === null ? "plugins · Ctrl+P" : `${this.activePlugins.length} plugin${this.activePlugins.length === 1 ? "" : "s"} · Ctrl+P`;
    const box = composerRows(composing, this.counts, plugins, cols, Math.max(1, Math.floor(t.rows / 3)));
    this.box = { top: footer.length, box };
    cursor = box.cursor ? { row: footer.length + box.row, col: box.col } : null;
    footer.push(...box.rows);
    const header: screens.ScreenHeader = { name: this.conversation.name, directory: shortFolder(this.conversation.directory), bubble: this.noBubble ? "no bubble" : this.bubbleName === null ? null : `bubble ${this.bubbleName}`,
      account: this.accountLine() };
    const notices = this.notices(cols, t.rows - headerHeight(header, cols) - footer.length - 1);
    const sent = this.busy ? [] : this.queued.map(m => userItem(m.text, `sent-${m.id}`, { cols, open: this.open }));
    t.show({ kind: "chat", header, items: [...chat.items, ...sent], tail: tail(this.events, chat.lastText, cols, this.deps.now(), this.busy, chat.components.links),
      welcome: whaleRows(cols, t.rows - headerHeight(header, cols) - footer.length - notices.reduce((sum, notice) => sum + noticeHeight(notice, cols), 0)), notices, footer, cursor, overlay: this.overlay() });
  }

  private accountRows(): string[] {
    if (this.missing === null || this.signing !== null) return [];
    const needed = dim(missingAccountText(this.missing, "tui"));
    return this.held.has(this.input) ? [needed, errorText("your message was not sent. it comes back here once that's done.")] : [needed];
  }

  private notices(cols: number, room: number): screens.ScreenNotice[] {
    const waiting = this.busy ? this.queued.slice(-4) : [];
    const others = waitingLine(this.orcs, this.conversation.id, cols);
    const shown = (key: string, rows: string[], max: number | null = null): screens.ScreenNotice => ({ key, rows, max });
    const list = [
      shown("account", this.accountRows()),
      shown("note", this.note.length === 0 ? [] : [this.noteError ? errorText(this.note) : dim(this.note)], NOTE_ROWS),
      shown("copied", this.copied.length === 0 ? [] : [dim(this.copied)], 1),
      shown("queued", waiting.map(m => dim(fit(`queued (${m.delivery === "follow" ? "after the work" : "next"}): ${m.text.replace(/\s+/g, " ")}`, cols))), 4),
      shown("images", this.images.length === 0 ? [] : [dim(`${this.images.length} image${this.images.length === 1 ? "" : "s"} attached · ctrl+x remove`)], 1),
      shown("others", others === null ? [] : [others], 1),
      shown("question", this.modal?.kind === "confirm" ? [this.modalLine(this.modal)] : [], QUESTION_ROWS),
    ].filter(notice => notice.rows.length > 0);
    if (this.signing === null) return list;
    const left = room - list.filter(notice => notice.key !== "copied").reduce((sum, notice) => sum + noticeHeight(notice, cols), 0);
    return [shown("signing", signInRows(this.signing.text, cols, left)), ...list];
  }

  private overlay(): screens.ScreenOverlay | null {
    if (this.palette === null) return null;
    const t = this.deps.terminal;
    const note = this.modal !== null ? this.modalLine(this.modal) : this.note.length > 0 ? this.note : null;
    return paletteOverlay(this.palette, t.cols, t.rows, Date.now(), note, this.modal === null);
  }

  private modalLine(modal: Modal): string {
    if (modal.kind === "confirm") return `${modal.question}  y yes · ${modal.panel.length > 0 ? "n/enter/esc" : "n/esc"} no`;
    if (modal.kind === "pick") return dim(modal.search === null ? pickHint(modal.state) : searchHint(modal.state));
    return `${modal.prompt}${modal.secret ? "•".repeat(modal.input.value.length) : modal.input.value}`;
  }
}

const tokens = (n: number): string => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

export function settingsLabel(conversation: Conversation | null): string {
  if (conversation === null) return "";
  return `${conversation.effort !== null ? ` · ${conversation.effort}` : ""}${conversation.fast ? " · fast" : ""}`;
}

export function pluginNotices(entries: Entry[], plugins: string[]): Notice[] {
  const from = new Set(plugins);
  return entries.flatMap(entry => entry.type === "message" ? entry.inbox.filter(m => from.has(m.from)).map(m => ({ id: m.id, from: m.from, text: m.text })) : []);
}

export function lastCodeBlock(list: Piece[]): string | null {
  for (let i = list.length - 1; i >= 0; i--) {
    const piece = list[i];
    const found = piece?.kind === "text" ? codeBlocks(piece.text).at(-1) : undefined;
    if (found !== undefined) return found;
  }
  return null;
}

export function contextLine(used: number | null, model: string): string {
  const window = contextWindow({}, model);
  return ` · ctx ${used === null ? "-" : tokens(used)}/${window.estimated ? "~" : ""}${tokens(window.limit)}`;
}

export async function startTui(directory: string, conversation: string | null): Promise<number> {
  const { openTuiTerminal } = await import("./otui");
  const opened = openTuiTerminal();
  if (!opened.ok) { process.stderr.write(`orca: ${opened.error}\n`); return 1; }
  const terminal = opened.data;
  const holder = inRex(process.env) ? tabHolder() : null;
  return new Promise<number>(resolve => {
    const stop = (): void => { app.suspend().catch(() => undefined); };
    const done = (code: number): void => { process.off("SIGTSTP", stop); holder?.release(); resolve(code); };
    const deps: AppDeps = { terminal, directory, now: () => Date.now(),
      ensureDaemon: conversation => ensureDaemon(conversation, null),
      clipboard: async () => { const image = await readClipboardImage(); return image.ok ? ok(image.data.bytes) : image; },
      copy: text => writeClipboardText(text),
      pasteText: () => readClipboardText(),
      openUrl: openInBrowser,
      stopAgents,
      missingAccount: id => missingAccount(id, null),
      conversation,
      newTab: (argv, folder) => openInNewTab(argv, folder),
      tab: holder,
      open: async path => { await Bun.spawn(process.platform === "darwin" ? ["open", path] : ["xdg-open", path], { stdout: "ignore", stderr: "ignore" }).exited; },
      exit: code => { terminal.released.then(() => { done(code); }, () => { done(code); }); } };
    const app = new App(deps);
    const abandon = (error: string): void => { app.stop(); process.stderr.write(`orca: ${error}\n`); done(1); };
    if (holder !== null) process.on("SIGTSTP", stop);
    terminal.launched.then(launched => { if (!launched.ok) abandon(launched.error); }, (error: unknown) => { abandon(errorMessage(error)); });
    enter(app, deps).catch((error: unknown) => { abandon(errorMessage(error)); });
  });
}

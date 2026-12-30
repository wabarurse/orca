import { z } from "zod";
import type { RegistryPlugin } from "../../core/host/plugin";
import type { BlockEntry } from "../../core/types";
import { inlineLinkOpen, LINK_CLOSE, type InlineLinks, type screens } from "../components";
import { noCustomBoxes, type Block, type CustomBoxes } from "../view";
import type { BoxComponent, TabComponent, Theme, UiActions, UiPlugin } from "./api";
import { asPlugin, orcaActions } from "./faults";
import { drawInline, STRIKES, Strikes, type InlineHandlers } from "./inline";
import { loadUi, nothingLoaded, type Loaded } from "./load";
import { drawBox, FRAME_BOXES_MS, late, MountedTab, timed, uiTheme } from "./mount";

export const INLINE_ACTION_MS = 250;
export const MEMO_LINKS = 2000;

export function keepNewest<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= MEMO_LINKS) break;
    map.delete(oldest);
  }
}

export type ComponentsEnv = {
  conversation: string;
  directory: () => string;
  actions: (plugin: RegistryPlugin, signal: AbortSignal) => UiActions;
  changed: () => void;
  problem: (plugin: string, text: string) => void;
};

const schemaOf = (raw: Record<string, unknown>): z.ZodType => {
  try { return z.fromJSONSchema(raw); } catch { return z.unknown(); }
};

type ToolSignal = { plugin: string; hash: string; uuid: string | null; controller: AbortController };

export class ChatComponents {
  private plugins = new Map<string, RegistryPlugin>();
  private schemes = new Map<string, RegistryPlugin>();
  private readonly handlers = new Map<string, InlineHandlers & { plugin: RegistryPlugin; slot: string }>();
  private readonly strikes = new Strikes();
  private retry = false;
  private missed = 0;
  private readonly drawn = new Map<string, string | null>();
  private readonly struck = new Set<string>();
  private readonly ready = new Map<string, Loaded>();
  private readonly loading = new Set<string>();
  private readonly slow = new Set<string>();
  private readonly schemas = new Map<string, z.ZodType>();
  private key = "";
  private spent = 0;
  private skipped = false;
  private readonly signals = new Map<string, ToolSignal>();
  readonly tools = new UserTools();
  custom: CustomBoxes = noCustomBoxes;
  links: InlineLinks | null = null;

  constructor(private readonly env: ComponentsEnv) {}

  use(enabled: RegistryPlugin[]): void {
    const withUi = enabled.filter(plugin => plugin.manifest.ui !== null);
    const key = JSON.stringify(withUi.map(plugin => [plugin.name, plugin.hash, plugin.dir]));
    if (key === this.key) return;
    this.key = key;
    this.plugins = new Map(withUi.map(plugin => [plugin.name, plugin]));
    this.schemes = this.claims(withUi);
    this.stopWhere(signal => this.plugins.get(signal.plugin)?.hash !== signal.hash);
    this.ready.clear();
    this.schemas.clear();
    this.rebuild();
  }

  frame(): void {
    this.spent = 0;
    this.struck.clear();
    if (!this.retry) return;
    this.retry = false;
    queueMicrotask(() => { this.env.changed(); });
  }

  keep(blocks: Block[]): void {
    const kept = new Set(blocks.flatMap(block => block.kind === "piece" && block.piece.kind === "block" ? [block.piece.block.uuid] : []));
    this.stopWhere(signal => signal.uuid !== null && !kept.has(signal.uuid));
  }

  cleared(): void { this.stopWhere(signal => signal.uuid === null); }

  close(): void {
    this.stopWhere(() => true);
    this.tools.stop();
  }

  fault(plugin: string): void {
    this.stopWhere(signal => signal.plugin === plugin);
    if (!this.plugins.has(plugin)) return;
    this.ready.set(plugin, nothingLoaded());
    this.rebuild();
    this.env.changed();
  }

  async tab(name: string, id: string): Promise<MountedTab | null> {
    const plugin = this.plugins.get(name);
    if (plugin === undefined) return null;
    const loaded = await this.load(plugin);
    const component: TabComponent | undefined = loaded?.tabs.get(id);
    if (component === undefined) return null;
    const stop = new AbortController();
    return new MountedTab(`${name}\0${id}\0${plugin.hash}\0${crypto.randomUUID()}`, name, component, this.base(plugin, stop.signal), error => { this.env.problem(name, `tab ${id} ${error}`); }, stop);
  }

  private stopWhere(test: (signal: ToolSignal) => boolean): void {
    for (const [key, signal] of this.signals) {
      if (!test(signal)) continue;
      signal.controller.abort();
      this.signals.delete(key);
    }
  }

  private signalOf(plugin: RegistryPlugin, block: BlockEntry): AbortSignal {
    return this.signal(`${plugin.name}\0${plugin.hash}\0${block.uuid}\0${String(Bun.hash(String(JSON.stringify(block.data))))}`, plugin, block.uuid);
  }

  private linkActions(plugin: RegistryPlugin): UiActions {
    return this.base(plugin, this.signal(`${plugin.name}\0${plugin.hash}\0inline`, plugin, null)).actions;
  }

  private signal(key: string, plugin: RegistryPlugin, uuid: string | null): AbortSignal {
    const known = this.signals.get(key);
    if (known !== undefined) return known.controller.signal;
    const made: ToolSignal = { plugin: plugin.name, hash: plugin.hash, uuid, controller: new AbortController() };
    this.signals.set(key, made);
    return made.controller.signal;
  }

  private look(plugin: RegistryPlugin): { theme: Theme; plugin: UiPlugin } {
    return { theme: uiTheme(), plugin: { name: plugin.name, conversation: this.env.conversation, directory: this.env.directory() } };
  }

  private base(plugin: RegistryPlugin, signal: AbortSignal): { theme: Theme; actions: UiActions; plugin: UiPlugin } {
    return { ...this.look(plugin), actions: orcaActions(this.env.actions(plugin, signal)) };
  }

  private async load(plugin: RegistryPlugin): Promise<Loaded | null> {
    const known = this.ready.get(plugin.name);
    if (known !== undefined) return known;
    const loaded = await loadUi(plugin);
    if (this.plugins.get(plugin.name) !== plugin) return null;
    if (!loaded.ok) { this.env.problem(plugin.name, loaded.error); this.ready.set(plugin.name, nothingLoaded()); return null; }
    this.ready.set(plugin.name, loaded.data);
    for (const problem of inlineProblems(plugin, loaded.data)) this.env.problem(plugin.name, problem);
    return loaded.data;
  }

  private request(plugin: RegistryPlugin): void {
    if (this.loading.has(plugin.name)) return;
    this.loading.add(plugin.name);
    this.load(plugin).then(loaded => {
      this.loading.delete(plugin.name);
      if (loaded !== null && (loaded.boxes.size > 0 || loaded.inline.size > 0)) { this.rebuild(); this.env.changed(); }
    }, (error: unknown) => { this.loading.delete(plugin.name); this.env.problem(plugin.name, String(error)); });
  }

  private overBudget(plugin: string): void {
    if (this.skipped) return;
    this.skipped = true;
    this.env.problem(plugin, `boxes took over ${String(FRAME_BOXES_MS)} ms in one frame; the rest show their saved parts (inline links their labels) until the next resize`);
  }

  private rebuild(): void {
    this.custom = this.plugins.size === 0 ? noCustomBoxes : (block, width) => this.box(block, width);
    this.relink();
  }

  private relink(): void {
    const schemes = this.schemes;
    this.links = schemes.size === 0 ? null : { claims: scheme => schemes.has(scheme), draw: (url, label) => this.memo(url, label), misses: () => this.missed };
    this.handlers.clear();
    this.drawn.clear();
  }

  private claims(plugins: RegistryPlugin[]): Map<string, RegistryPlugin> {
    const owners = new Map<string, RegistryPlugin>();
    for (const plugin of [...plugins].sort((a, b) => a.name.localeCompare(b.name))) {
      for (const scheme of plugin.manifest.contributes.schemes) {
        const owner = owners.get(scheme);
        if (owner === undefined) owners.set(scheme, plugin);
        else this.env.problem(plugin.name, `scheme ${scheme} is also claimed by ${owner.name}, which keeps it`);
      }
    }
    return owners;
  }

  private memo(url: string, label: string): string | null {
    const key = `${url}\0${label}`;
    const known = this.drawn.get(key);
    if (known !== undefined) return known;
    const missed = this.missed;
    const text = this.inline(url, label);
    if (this.missed !== missed) return text;
    keepNewest(this.drawn, key, text);
    return text;
  }

  private miss(slot: string): void {
    this.missed += 1;
    this.retry = true;
    if (this.struck.has(slot)) return;
    this.struck.add(slot);
    this.strikes.add(slot);
  }

  private inline(url: string, label: string): string | null {
    const scheme = url.slice(0, url.indexOf(":")).toLowerCase();
    const plugin = this.schemes.get(scheme);
    if (plugin === undefined) return null;
    const loaded = this.ready.get(plugin.name);
    if (loaded === undefined) { this.request(plugin); this.missed += 1; return null; }
    const component = loaded.inline.get(scheme);
    const slot = `${plugin.name}\0inline:${scheme}`;
    if (component === undefined) return null;
    if (this.strikes.out(slot)) { this.missed += 1; return null; }
    if (this.spent > FRAME_BOXES_MS) { this.overBudget(plugin.name); this.miss(slot); this.warnOut(plugin.name, slot, `inline ${scheme} links went over the ${String(FRAME_BOXES_MS)} ms frame budget`); return null; }
    const drawn = drawInline(component, { ...this.look(plugin), label, target: url.slice(scheme.length + 1), url });
    this.spent += drawn.ms;
    if (!drawn.ok) { this.inlineFailed(plugin.name, slot, drawn.slow, `inline ${scheme} ${drawn.error}`); return null; }
    if (drawn.handlers.onClick === null && drawn.handlers.onHover === null) return drawn.text;
    keepNewest(this.handlers, url, { ...drawn.handlers, plugin, slot });
    return `${inlineLinkOpen(url)}${drawn.text}${LINK_CLOSE}`;
  }

  private inlineFailed(plugin: string, slot: string, slow: boolean, error: string): void {
    if (!slow) { this.env.problem(plugin, `${error}; showing the label`); return; }
    this.miss(slot);
    this.warnOut(plugin, slot, error);
  }

  private warnOut(plugin: string, slot: string, error: string): void {
    if (this.strikes.out(slot)) this.env.problem(plugin, `${error}; ${String(STRIKES)} times within a minute, so its links show their label for a while`);
  }

  click(url: string): boolean {
    const handler = this.handlers.get(url);
    const onClick = handler?.onClick ?? null;
    if (handler === undefined || onClick === null) return false;
    const actions = this.linkActions(handler.plugin);
    this.handle(handler, "click", () => { onClick(actions); });
    return true;
  }

  hover(url: string): void {
    const handler = this.handlers.get(url);
    const onHover = handler?.onHover ?? null;
    if (handler === undefined || onHover === null) return;
    const actions = this.linkActions(handler.plugin);
    this.handle(handler, "hover", () => { onHover(text => { actions.note(text); }); });
  }

  private handle(handler: { plugin: RegistryPlugin; slot: string }, what: string, run: () => void): void {
    const done = timed(() => { asPlugin(handler.plugin.name, run); });
    const problem = !done.ok ? done.error : done.ms > INLINE_ACTION_MS ? late(done.ms, INLINE_ACTION_MS) : null;
    if (problem === null) return;
    this.strikes.add(handler.slot);
    if (!this.strikes.out(handler.slot)) { this.env.problem(handler.plugin.name, `inline ${what} ${problem}`); return; }
    this.env.problem(handler.plugin.name, `inline ${what} ${problem}; ${String(STRIKES)} times within a minute, so its links show their label for a while`);
    this.relink();
    this.env.changed();
  }

  private valid(plugin: RegistryPlugin, kind: string, data: unknown): boolean {
    const event = plugin.manifest.contributes.events[kind];
    if (event === undefined) return false;
    const key = `${plugin.name}\0${kind}`;
    const schema = this.schemas.get(key) ?? schemaOf(event.payload);
    this.schemas.set(key, schema);
    return schema.safeParse(data).success;
  }

  private box(block: BlockEntry, width: number): screens.CustomBox | null {
    const plugin = this.plugins.get(block.plugin);
    if (plugin === undefined) return null;
    const loaded = this.ready.get(plugin.name);
    if (loaded === undefined) { this.request(plugin); return null; }
    const component: BoxComponent<unknown> | undefined = loaded.boxes.get(block.kind);
    const slot = `${plugin.name}\0${block.kind}`;
    if (component === undefined || this.slow.has(slot) || !this.valid(plugin, block.kind, block.data)) return null;
    return {
      key: `${block.uuid}:${String(width)}:${plugin.hash}`,
      mount: ctx => {
        if (this.slow.has(slot)) return null;
        if (this.spent > FRAME_BOXES_MS) { this.overBudget(plugin.name); return null; }
        const drawn = drawBox(component, { ...this.base(plugin, this.signalOf(plugin, block)), ctx, data: block.data, title: block.title, width });
        this.spent += drawn.ms;
        if (drawn.ok) return drawn.node;
        if (drawn.slow) this.slow.add(slot);
        this.env.problem(plugin.name, `box ${block.kind} ${drawn.error}; showing its saved parts`);
        return null;
      },
    };
  }
}

function inlineProblems(plugin: RegistryPlugin, loaded: Loaded): string[] {
  const declared = plugin.manifest.contributes.schemes;
  return [
    ...declared.filter(scheme => !loaded.inline.has(scheme)).map(scheme => `scheme ${scheme} has no components.inline.${scheme} in ${plugin.manifest.ui ?? "ui.ts"}; its links show their label`),
    ...[...loaded.inline.keys()].filter(scheme => !declared.includes(scheme)).map(scheme => `components.inline.${scheme} is not in plugin.json schemes, so it is never used`),
  ];
}

export class UserTools {
  private controller = new AbortController();
  private running = 0;

  async run<T>(work: (stop: AbortSignal) => Promise<T>): Promise<T> {
    this.running += 1;
    try { return await work(this.controller.signal); } finally { this.running -= 1; }
  }

  stop(): boolean {
    if (this.running === 0) return false;
    this.controller.abort();
    this.controller = new AbortController();
    return true;
  }
}

import { z } from "zod";
import type { RegistryPlugin } from "../../core/host/plugin";
import type { BlockEntry } from "../../core/types";
import type { screens } from "../components";
import { noCustomBoxes, type Block, type CustomBoxes } from "../view";
import type { BoxComponent, TabComponent, UiActions } from "./api";
import { orcaActions } from "./faults";
import { loadUi, type Loaded } from "./load";
import { drawBox, FRAME_BOXES_MS, MountedTab, uiTheme } from "./mount";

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

type BoxSignal = { plugin: string; hash: string; uuid: string; controller: AbortController };

export class ChatComponents {
  private plugins = new Map<string, RegistryPlugin>();
  private readonly ready = new Map<string, Loaded>();
  private readonly loading = new Set<string>();
  private readonly slow = new Set<string>();
  private readonly schemas = new Map<string, z.ZodType>();
  private key = "";
  private spent = 0;
  private skipped = false;
  private readonly signals = new Map<string, BoxSignal>();
  readonly tools = new UserTools();
  custom: CustomBoxes = noCustomBoxes;

  constructor(private readonly env: ComponentsEnv) {}

  use(enabled: RegistryPlugin[]): void {
    const withUi = enabled.filter(plugin => plugin.manifest.ui !== null);
    const key = JSON.stringify(withUi.map(plugin => [plugin.name, plugin.hash, plugin.dir]));
    if (key === this.key) return;
    this.key = key;
    this.plugins = new Map(withUi.map(plugin => [plugin.name, plugin]));
    this.stopWhere(signal => this.plugins.get(signal.plugin)?.hash !== signal.hash);
    this.ready.clear();
    this.schemas.clear();
    this.rebuild();
  }

  frame(): void { this.spent = 0; }

  keep(blocks: Block[]): void {
    const kept = new Set(blocks.flatMap(block => block.kind === "piece" && block.piece.kind === "block" ? [block.piece.block.uuid] : []));
    this.stopWhere(signal => !kept.has(signal.uuid));
  }

  close(): void {
    this.stopWhere(() => true);
    this.tools.stop();
  }

  fault(plugin: string): void {
    this.stopWhere(signal => signal.plugin === plugin);
    if (!this.plugins.has(plugin)) return;
    this.ready.set(plugin, { boxes: new Map(), tabs: new Map() });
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

  private stopWhere(test: (signal: BoxSignal) => boolean): void {
    for (const [key, signal] of this.signals) {
      if (!test(signal)) continue;
      signal.controller.abort();
      this.signals.delete(key);
    }
  }

  private signalOf(plugin: RegistryPlugin, block: BlockEntry): AbortSignal {
    const key = `${plugin.name}\0${plugin.hash}\0${block.uuid}\0${String(Bun.hash(String(JSON.stringify(block.data))))}`;
    const known = this.signals.get(key);
    if (known !== undefined) return known.controller.signal;
    const made: BoxSignal = { plugin: plugin.name, hash: plugin.hash, uuid: block.uuid, controller: new AbortController() };
    this.signals.set(key, made);
    return made.controller.signal;
  }

  private base(plugin: RegistryPlugin, signal: AbortSignal): { theme: ReturnType<typeof uiTheme>; actions: UiActions; plugin: { name: string; conversation: string; directory: string } } {
    return { theme: uiTheme(), actions: orcaActions(this.env.actions(plugin, signal)), plugin: { name: plugin.name, conversation: this.env.conversation, directory: this.env.directory() } };
  }

  private async load(plugin: RegistryPlugin): Promise<Loaded | null> {
    const known = this.ready.get(plugin.name);
    if (known !== undefined) return known;
    const loaded = await loadUi(plugin);
    if (this.plugins.get(plugin.name) !== plugin) return null;
    if (!loaded.ok) { this.env.problem(plugin.name, loaded.error); this.ready.set(plugin.name, { boxes: new Map(), tabs: new Map() }); return null; }
    this.ready.set(plugin.name, loaded.data);
    return loaded.data;
  }

  private request(plugin: RegistryPlugin): void {
    if (this.loading.has(plugin.name)) return;
    this.loading.add(plugin.name);
    this.load(plugin).then(loaded => {
      this.loading.delete(plugin.name);
      if (loaded !== null && loaded.boxes.size > 0) { this.rebuild(); this.env.changed(); }
    }, (error: unknown) => { this.loading.delete(plugin.name); this.env.problem(plugin.name, String(error)); });
  }

  private overBudget(plugin: string): void {
    if (this.skipped) return;
    this.skipped = true;
    this.env.problem(plugin, `boxes took over ${String(FRAME_BOXES_MS)} ms in one frame; the rest show their saved parts until the next resize`);
  }

  private rebuild(): void {
    this.custom = this.plugins.size === 0 ? noCustomBoxes : (block, width) => this.box(block, width);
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

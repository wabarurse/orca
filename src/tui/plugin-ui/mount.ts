import { BoxRenderable, Renderable, type RenderContext } from "@opentui/core";
import { errorMessage } from "../../config";
import { BLOCK_ROWS } from "../../core/blocks";
import { noColour, type Key } from "../components";
import { COLOURS } from "../otui/chat";
import type { BoxComponent, BoxProps, TabComponent, TabProps, TabView, Theme, UiKey } from "./api";
import { asPlugin, ownNode } from "./faults";

export const BOX_RENDER_MS = 50;
export const FRAME_BOXES_MS = 100;
export const TAB_RENDER_MS = 250;

export function uiTheme(): Theme {
  const colour = !noColour();
  return {
    text: COLOURS.text, muted: COLOURS.muted, faint: COLOURS.faint, accent: COLOURS.light, border: COLOURS.dark, surface: COLOURS.surface,
    tones: colour ? { normal: COLOURS.text, good: "#afd7af", warn: "#ffd7af", bad: COLOURS.red, dim: COLOURS.faint } : { normal: COLOURS.text, good: COLOURS.text, warn: COLOURS.text, bad: COLOURS.text, dim: COLOURS.faint },
    colour,
  };
}

export const uiKey = (key: Key): UiKey => ({ name: key.name, text: key.text ?? null, ctrl: key.ctrl === true, alt: key.alt === true, shift: key.shift === true });

const destroy = (node: Renderable): void => { try { node.destroyRecursively(); } catch { node.visible = false; } };
const calm = (run: () => void): void => { try { run(); } catch { return; } };

type Timed<T> = { ok: true; value: T; ms: number } | { ok: false; error: string; ms: number };

function timed<T>(run: () => T): Timed<T> {
  const started = performance.now();
  try { const value = run(); return { ok: true, value, ms: performance.now() - started }; }
  catch (error) { return { ok: false, error: `threw: ${errorMessage(error)}`, ms: performance.now() - started }; }
}

const late = (ms: number, budget: number): string => `took ${String(Math.round(ms))} ms (the limit is ${String(budget)} ms)`;

const boxParts = (made: unknown): { node: Renderable; dispose: (() => void) | null } | null => {
  if (made instanceof Renderable) return { node: made, dispose: null };
  if (typeof made !== "object" || made === null || !("node" in made) || !(made.node instanceof Renderable)) return null;
  const dispose = "dispose" in made && typeof made.dispose === "function" ? made.dispose : null;
  const run = dispose === null ? null : (): void => { Reflect.apply(dispose, made, []); };
  return { node: made.node, dispose: run };
};

export type Drawn = { ok: true; node: Renderable; ms: number } | { ok: false; error: string; slow: boolean; ms: number };

export function drawBox(component: BoxComponent<unknown>, props: BoxProps<unknown>, stop: AbortController): Drawn {
  const name = props.plugin.name;
  const drawn = timed(() => asPlugin(name, () => component(props)));
  if (!drawn.ok) { stop.abort(); return { ok: false, error: drawn.error, slow: false, ms: drawn.ms }; }
  const parts = boxParts(drawn.value);
  if (parts === null) { stop.abort(); return { ok: false, error: "did not return an OpenTUI renderable (build it from orca/ui)", slow: false, ms: drawn.ms }; }
  const own = parts.dispose;
  const dispose = (): void => { stop.abort(); if (own !== null) calm(() => { asPlugin(name, own); }); };
  if (drawn.ms > BOX_RENDER_MS) {
    dispose();
    destroy(parts.node);
    return { ok: false, error: late(drawn.ms, BOX_RENDER_MS), slow: true, ms: drawn.ms };
  }
  const frame = new BoxRenderable(props.ctx, { flexDirection: "column", width: props.width, maxHeight: BLOCK_ROWS, overflow: "hidden", flexShrink: 0 });
  ownNode(frame, name);
  frame.add(parts.node);
  frame.once("destroyed", dispose);
  return { ok: true, node: frame, ms: drawn.ms };
}

const ViewShape = (value: unknown): value is TabView => typeof value === "object" && value !== null && "node" in value && value.node instanceof Renderable
  && "key" in value && typeof value.key === "function" && "hint" in value && typeof value.hint === "string";

export type TabBase = Omit<TabProps, "ctx" | "width" | "height">;

export class MountedTab {
  private view: TabView | null = null;
  private problem: string | null = null;
  private size = { width: 0, height: 0 };
  private shownHint = "";

  constructor(readonly key: string, readonly plugin: string, private readonly component: TabComponent, private readonly base: TabBase, private readonly report: (error: string) => void, private readonly stop: AbortController) {}

  mount(ctx: RenderContext, width: number, height: number): Renderable | null {
    if (this.problem !== null) return null;
    if (this.view === null) return this.create(ctx, width, height);
    if (width !== this.size.width || height !== this.size.height) {
      this.size = { width, height };
      this.guard("resize", view => { view.resize?.(width, height); });
    }
    return this.node();
  }

  private node(): Renderable | null { return this.view === null ? null : this.view.node; }

  private create(ctx: RenderContext, width: number, height: number): Renderable | null {
    const made = timed(() => asPlugin(this.plugin, () => this.component({ ...this.base, ctx, width, height })));
    if (!made.ok) { this.fail(made.error); return null; }
    const view = made.value;
    if (!ViewShape(view)) { this.fail("did not return a tab view ({ node, key, resize, refresh, dispose, hint })"); return null; }
    this.view = view;
    ownNode(view.node, this.plugin);
    this.shownHint = view.hint;
    this.size = { width, height };
    if (made.ms > TAB_RENDER_MS) { this.fail(late(made.ms, TAB_RENDER_MS)); return null; }
    return view.node;
  }

  mounted(): boolean { return this.view !== null; }

  press(key: Key): boolean {
    return this.guard("key", view => view.key(uiKey(key))) === true;
  }

  refresh(): void { this.guard("refresh", view => { view.refresh?.(); }); }

  hint(): string { return this.shownHint; }
  failed(): string | null { return this.problem; }

  dispose(): void {
    const view = this.view;
    this.view = null;
    if (view === null) return;
    this.stop.abort();
    const dispose = view.dispose;
    if (dispose !== null) {
      const done = timed(() => asPlugin(this.plugin, (): void => { Reflect.apply(dispose, view, []); }));
      if (!done.ok) this.report(`dispose ${done.error}`);
    }
    destroy(view.node);
  }

  fail(error: string): void {
    if (this.problem !== null) return;
    this.problem = error;
    this.report(error);
    this.dispose();
  }

  private guard<T>(what: string, run: (view: TabView) => T): T | null {
    const view = this.view;
    if (view === null) return null;
    const done = timed(() => asPlugin(this.plugin, () => run(view)));
    if (!done.ok) { this.fail(`${what} ${done.error}`); return null; }
    if (done.ms > TAB_RENDER_MS) { this.fail(`${what} ${late(done.ms, TAB_RENDER_MS)}`); return null; }
    return done.value;
  }
}

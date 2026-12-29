import { BoxRenderable, Renderable, type RenderContext } from "@opentui/core";
import { errorMessage, fail, ok, type Result } from "../../config";
import { BLOCK_ROWS } from "../../core/blocks";
import { noColour, type Key } from "../components";
import { COLOURS } from "../otui/chat";
import type { BoxComponent, BoxProps, TabComponent, TabProps, TabView, Theme, UiKey } from "./api";

export const BOX_RENDER_MS = 50;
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

export type Drawn = { ok: true; node: Renderable } | { ok: false; error: string; slow: boolean };

function timed(budget: number, draw: () => unknown): Drawn {
  const started = performance.now();
  let made: unknown;
  try { made = draw(); } catch (error) { return { ok: false, error: `threw: ${errorMessage(error)}`, slow: false }; }
  const ms = performance.now() - started;
  if (!(made instanceof Renderable)) return { ok: false, error: "did not return an OpenTUI renderable (build it from orca/ui)", slow: false };
  if (ms > budget) {
    destroy(made);
    return { ok: false, error: `took ${Math.round(ms)} ms (the limit is ${budget} ms)`, slow: true };
  }
  return { ok: true, node: made };
}

export function drawBox(component: BoxComponent<unknown>, props: BoxProps<unknown>): Drawn {
  const drawn = timed(BOX_RENDER_MS, () => component(props));
  if (!drawn.ok) return drawn;
  const frame = new BoxRenderable(props.ctx, { flexDirection: "column", width: props.width, maxHeight: BLOCK_ROWS, overflow: "hidden", flexShrink: 0 });
  frame.add(drawn.node);
  return { ok: true, node: frame };
}

const ViewShape = (value: unknown): value is TabView => typeof value === "object" && value !== null && "node" in value && value.node instanceof Renderable
  && "key" in value && typeof value.key === "function" && "hint" in value && typeof value.hint === "string";

export type TabBase = Omit<TabProps, "ctx" | "width" | "height">;

export class MountedTab {
  private view: TabView | null = null;
  private problem: string | null = null;
  private size = { width: 0, height: 0 };

  constructor(readonly key: string, private readonly component: TabComponent, private readonly base: TabBase, private readonly report: (error: string) => void) {}

  mount(ctx: RenderContext, width: number, height: number): Renderable | null {
    if (this.problem !== null) return null;
    if (this.view === null) return this.create(ctx, width, height);
    if (width !== this.size.width || height !== this.size.height) {
      this.size = { width, height };
      this.guard("resize", () => { this.view?.resize?.(width, height); });
    }
    return this.node();
  }

  private node(): Renderable | null { return this.view === null ? null : this.view.node; }

  private create(ctx: RenderContext, width: number, height: number): Renderable | null {
    let view: unknown = null;
    const drawn = timed(TAB_RENDER_MS, () => { view = this.component({ ...this.base, ctx, width, height }); return ViewShape(view) ? view.node : null; });
    if (!drawn.ok || !ViewShape(view)) { this.fail(drawn.ok ? "did not return a tab view" : drawn.error); return null; }
    this.view = view;
    this.size = { width, height };
    return view.node;
  }

  press(key: Key): boolean {
    const view = this.view;
    if (view === null) return false;
    const handled = this.guard("key", () => view.key(uiKey(key)));
    return handled.ok && handled.data;
  }

  refresh(): void {
    const view = this.view;
    if (view !== null && view.refresh !== null) this.guard("refresh", () => { view.refresh?.(); });
  }

  hint(): string { return this.view?.hint ?? ""; }
  failed(): string | null { return this.problem; }

  dispose(): void {
    const view = this.view;
    this.view = null;
    if (view === null) return;
    this.guard("dispose", () => { view.dispose?.(); });
    destroy(view.node);
  }

  private guard<T>(what: string, run: () => T): Result<T> {
    try { return ok(run()); } catch (error) {
      this.fail(`${what} threw: ${errorMessage(error)}`);
      return fail(errorMessage(error));
    }
  }

  private fail(error: string): void {
    this.problem = error;
    this.report(error);
    const view = this.view;
    this.view = null;
    if (view !== null) destroy(view.node);
  }
}

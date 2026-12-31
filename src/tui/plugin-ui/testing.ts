import { createTestRenderer } from "@opentui/core/testing";
import { ok } from "../../config";
import type { BoxComponent, InlineComponent, TabComponent, UiActions, UiPlugin } from "./api";
import { drawInline } from "./inline";
import { drawBox, MountedTab, uiTheme } from "./mount";

export type ActionCall = { action: keyof UiActions; args: unknown[] };

export function fakeActions(): { actions: UiActions; calls: ActionCall[] } {
  const calls: ActionCall[] = [];
  const record = (action: keyof UiActions, ...args: unknown[]): void => { calls.push({ action, args }); };
  return {
    calls,
    actions: {
      command: async (name, args) => { record("command", name, args); return ok(null); },
      tool: async (name, input) => { record("tool", name, input); return ok(""); },
      rows: async tab => { record("rows", tab); return ok([]); },
      details: async (tab, row) => { record("details", tab, row.id); return ok([]); },
      data: async scope => { record("data", scope); return ok(""); },
      open: url => { record("open", url); },
      note: text => { record("note", text); },
    },
  };
}

const PLUGIN: UiPlugin = { name: "test", conversation: "c-test", directory: "/tmp" };

const trimmed = (frame: string): string => frame.split("\n").map(line => line.trimEnd()).join("\n").replace(/\n+$/, "");

export async function drawBoxForTest<D>(component: BoxComponent<D>, data: D, width: number, actions: UiActions): Promise<string> {
  const setup = await createTestRenderer({ width: width + 2, height: 24 });
  try {
    const drawn = drawBox(props => component({ ...props, data }), { ctx: setup.renderer, data, title: null, width, theme: uiTheme(), actions, plugin: PLUGIN });
    if (!drawn.ok) throw new Error(drawn.error);
    setup.renderer.root.add(drawn.node);
    await setup.renderOnce();
    return trimmed(setup.captureCharFrame());
  } finally { await setup.dispose(); }
}

export type TabProbe = {
  frame: () => Promise<string>;
  press: (name: string, text: string | null) => Promise<boolean>;
  resize: (width: number, height: number) => Promise<string>;
  hint: () => string;
  refresh: () => void;
  failed: () => string | null;
  close: () => Promise<void>;
};

export async function openTabForTest(component: TabComponent, width: number, height: number, actions: UiActions): Promise<TabProbe> {
  const setup = await createTestRenderer({ width, height });
  const tab = new MountedTab("test", "test", component, { theme: uiTheme(), actions, plugin: PLUGIN }, () => undefined, new AbortController());
  const size = { width, height };
  const frame = async (): Promise<string> => {
    const node = tab.mount(setup.renderer, size.width, size.height);
    if (node === null) throw new Error(tab.failed() ?? "the tab did not mount");
    if (node.parent === null) setup.renderer.root.add(node);
    await setup.renderOnce();
    return trimmed(setup.captureCharFrame());
  };
  await frame();
  return {
    frame,
    press: async (name, text) => tab.press({ name, text: text ?? undefined }),
    resize: async (w, h) => { size.width = w; size.height = h; setup.resize(w, h); return frame(); },
    hint: () => tab.hint(),
    refresh: () => { tab.refresh(); },
    failed: () => tab.failed(),
    close: async () => { tab.dispose(); await setup.dispose(); },
  };
}

export type InlineProbe = { text: string; click: () => boolean; hover: () => string[] | null };

export function drawInlineForTest(component: InlineComponent, label: string, url: string, actions: UiActions): InlineProbe {
  const target = url.slice(url.indexOf(":") + 1);
  const drawn = drawInline(component, { label, target, url, theme: uiTheme(), plugin: PLUGIN });
  if (!drawn.ok) throw new Error(drawn.error);
  const { onClick, onHover } = drawn.handlers;
  return {
    text: Bun.stripANSI(drawn.text).replaceAll("\u00a0", " "),
    click: () => { if (onClick === null) return false; onClick(actions); return true; },
    hover: () => { if (onHover === null) return null; const notes: string[] = []; onHover(text => { notes.push(text); }); return notes; },
  };
}

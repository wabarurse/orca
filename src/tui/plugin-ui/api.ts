import { bg, bold, BoxRenderable, dim, fg, italic, Renderable, RGBA, ScrollBoxRenderable, StyledText, t, TextAttributes, TextRenderable, underline } from "@opentui/core";
import type { MouseEvent, RenderContext, TextChunk } from "@opentui/core";
import type { Result } from "../../config";
import type { Contract } from "../../core/host/api";
import type { Row, Section, StorageScope, Tone } from "../../core/plugins/types";

export { bg, bold, BoxRenderable, dim, fg, italic, Renderable, RGBA, ScrollBoxRenderable, StyledText, t, TextAttributes, TextRenderable, underline };
export type { MouseEvent, RenderContext, Result, Row, Section, StorageScope, TextChunk, Tone };

export type Theme = {
  text: string;
  muted: string;
  faint: string;
  accent: string;
  border: string;
  surface: string;
  tones: Record<Tone, string>;
  colour: boolean;
};

export type UiKey = { name: string; text: string | null; ctrl: boolean; alt: boolean; shift: boolean };

export type UiActions = {
  command: (name: string, args: string) => Promise<Result<null>>;
  tool: (name: string, input: Record<string, unknown>) => Promise<Result<string>>;
  rows: (tab: string) => Promise<Result<Row[]>>;
  details: (tab: string, row: Row) => Promise<Result<Section[]>>;
  data: (scope: StorageScope) => Promise<Result<string>>;
  open: (url: string) => void;
  note: (text: string) => void;
};

export type UiPlugin = { name: string; conversation: string; directory: string };

export type BoxProps<D> = { ctx: RenderContext; data: D; title: string | null; width: number; theme: Theme; actions: UiActions; plugin: UiPlugin };
export type BoxView = { node: Renderable; dispose: (() => void) | null };
export type BoxComponent<D> = (props: BoxProps<D>) => Renderable | BoxView;

export type TabProps = { ctx: RenderContext; width: number; height: number; theme: Theme; actions: UiActions; plugin: UiPlugin };
export type TabView = {
  node: Renderable;
  key: (key: UiKey) => boolean;
  resize: ((width: number, height: number) => void) | null;
  refresh: (() => void) | null;
  dispose: (() => void) | null;
  hint: string;
};
export type TabComponent = (props: TabProps) => TabView;

export type InlineProps = { label: string; target: string; url: string; theme: Theme; plugin: UiPlugin };
export type InlineView = { spans: (string | TextChunk)[]; onClick: ((actions: UiActions) => void) | null; onHover: ((note: (text: string) => void) => void) | null };
export type InlineComponent = (props: InlineProps) => InlineView;

export type Components<C extends Contract> = {
  boxes: { [K in keyof C["sends"] & string]?: BoxComponent<C["sends"][K]["payload"]> };
  tabs: { [K in keyof C["tabs"] & string]?: TabComponent };
  inline?: Record<string, InlineComponent>;
};

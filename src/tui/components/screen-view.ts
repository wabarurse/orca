import type { Renderable, RenderContext } from "@opentui/core";

export type OpenTab = string;

export type ScreenItem =
  | { kind: "rows"; key: string; gap: boolean; rows: string[] }
  | { kind: "user"; key: string; gap: boolean; rows: string[]; fill: string | null; open: boolean; more: number }
  | { kind: "fold"; key: string; gap: boolean; title: string; failed: string; open: boolean; rows: string[]; opens: OpenTab | null }
  | { kind: "block"; key: string; gap: boolean; title: string; rows: string[]; custom: CustomBox | null };

export type CustomBox = { key: string; mount: (ctx: RenderContext) => Renderable | null };
export type PageComponent = { key: string; top: number; height: number; mount: (ctx: RenderContext, width: number, height: number) => Renderable | null };

export type ScreenHeader = {
  name: string;
  directory: string;
  bubble: string | null;
  account: string | null;
};

export type ScreenOverlay = { rows: string[]; top: number; left: number; width: number; cursor: { row: number; col: number } | null };

export type ScreenNotice = { key: string; rows: string[]; max: number | null };

export type ChatScreen = {
  kind: "chat";
  header: ScreenHeader | null;
  items: ScreenItem[];
  tail: string[];
  welcome: string[];
  notices: ScreenNotice[];
  footer: string[];
  cursor: { row: number; col: number } | null;
  overlay: ScreenOverlay | null;
};

export type PageScreen = { kind: "page"; rows: string[]; cursor: number; col: number; component: PageComponent | null };

export type Screen = ChatScreen | PageScreen;

export type ScreenAction =
  | { kind: "toggle"; key: string }
  | { kind: "open"; tab: OpenTab; index: number }
  | { kind: "link"; url: string }
  | { kind: "hover"; url: string }
  | { kind: "copy"; text: string }
  | { kind: "input"; phase: "down" | "drag" | "up"; row: number; col: number }
  | { kind: "wheel"; dir: -1 | 1; row: number }
  | { kind: "earlier"; all: boolean };

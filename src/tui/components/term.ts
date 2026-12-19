import type { Key } from "./keys";
import type { Screen, ScreenAction } from "./screen-view";
import { basename } from "node:path";

export const tabTitle = (name: string, directory: string, rex: boolean): string => {
  const folder = basename(directory);
  const plain = name === "" || name === folder;
  if (rex && plain) return "";
  const parts = plain ? [folder] : [name, folder];
  return [")\\", ...parts.filter(part => part !== "")].join(" ");
};

export const directoryReport = (directory: string, host: string): string => {
  if (!directory.startsWith("/")) return "";
  const path = directory.split("/").map(part => encodeURIComponent(part)).join("/");
  return `\x1b]7;file://${encodeURIComponent(host)}${path}\x07`;
};

export type Terminal = {
  cols: number;
  rows: number;
  inlineImages?: boolean;
  imageCell?: { width: number; height: number } | undefined;
  imageProtocol?: "kitty" | null;
  write(s: string): void;
  setTitle?(title: string, directory: string): void;
  onKey(cb: (key: Key) => void): void;
  onResize(cb: () => void): void;
  open(): void;
  close(): void;
  eraseOnExit(text: string): void;
  show(screen: Screen): void;
  scroll(by: "up" | "down" | "page-up" | "page-down" | "home" | "end"): void;
  onAction(cb: (action: ScreenAction) => void): void;
  selection(): string;
  copyOsc52?(text: string): boolean;
  signal(sequence: string): boolean;
  answersStatus(): boolean;
  handOver(argv: string[], directory: string): Promise<number>;
  released?: Promise<void>;
};

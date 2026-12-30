import { AsyncLocalStorage } from "node:async_hooks";
import type { CliRendererConfig } from "@opentui/core";
import { sep } from "node:path";
import { errorMessage } from "../../config";
import type { UiActions } from "./api";

export type Fault = { plugin: string | null; error: string; detail: string };
export type FaultReport = (fault: Fault) => void;

export const BLAME_FRAMES = 200;

const folders = new Map<string, string>();
const files = new Map<string, string>();
const owners = new WeakMap<object, string>();
const running = new AsyncLocalStorage<string>();
let reporter: FaultReport | null = null;

export function watchUiFolder(plugin: string, dir: string, bundle: string): void {
  folders.set(dir.endsWith(sep) ? dir : dir + sep, plugin);
  files.set(bundle, plugin);
  if (Error.stackTraceLimit < BLAME_FRAMES) Error.stackTraceLimit = BLAME_FRAMES;
}

export function setFaultReport(report: FaultReport | null): void { reporter = report; }

export function asPlugin<T>(plugin: string, run: () => T): T { return running.run(plugin, run); }

const asOrca = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => running.exit(() => run(...args));

export const orcaClock: NonNullable<CliRendererConfig["clock"]> = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => running.exit(() => setTimeout(fn, ms)),
  clearTimeout: handle => { clearTimeout(handle); },
  setInterval: (fn, ms) => running.exit(() => setInterval(fn, ms)),
  clearInterval: handle => { clearInterval(handle); },
};

export function orcaActions(actions: UiActions): UiActions {
  return {
    command: asOrca(actions.command), tool: asOrca(actions.tool), rows: asOrca(actions.rows), details: asOrca(actions.details),
    data: asOrca(actions.data), open: asOrca(actions.open), note: asOrca(actions.note),
  };
}

export function ownNode(node: object, plugin: string): void { owners.set(node, plugin); }

function ownerOf(node: unknown): string | null {
  let current: unknown = node;
  for (let depth = 0; depth < 1000 && typeof current === "object" && current !== null; depth++) {
    const owner = owners.get(current);
    if (owner !== undefined) return owner;
    current = "parent" in current ? current.parent : null;
  }
  return null;
}

function stackPlugin(stack: string): string | null {
  for (const [file, plugin] of files) if (stack.includes(file)) return plugin;
  for (const [dir, plugin] of folders) if (stack.includes(dir)) return plugin;
  return null;
}

export function faultPlugin(reason: unknown, node: unknown): string | null {
  const owner = running.getStore() ?? ownerOf(node);
  if (owner !== null) return owner;
  const stack = reason instanceof Error ? reason.stack ?? "" : "";
  return stack.length === 0 ? null : stackPlugin(stack);
}

const detailOf = (reason: unknown): string => reason instanceof Error ? reason.stack ?? reason.message : `a non-Error value was thrown: ${typeof reason === "string" ? JSON.stringify(reason) : errorMessage(reason)}`;

export function reportUiFault(reason: unknown, node: unknown): boolean {
  if (reporter === null) return false;
  const plugin = faultPlugin(reason, node);
  if (plugin === null && reason instanceof Error) return false;
  reporter({ plugin, error: errorMessage(reason), detail: detailOf(reason) });
  return true;
}

export function reportRejection(reason: unknown): boolean {
  if (reporter === null) return false;
  reporter({ plugin: faultPlugin(reason, null), error: errorMessage(reason), detail: detailOf(reason) });
  return true;
}

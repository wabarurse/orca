import { sep } from "node:path";
import { errorMessage } from "../../config";

export type FaultReport = (plugin: string | null, error: string) => void;

const folders = new Map<string, string>();
let reporter: FaultReport | null = null;

export function watchUiFolder(plugin: string, ...dirs: string[]): void {
  for (const dir of dirs) folders.set(dir.endsWith(sep) ? dir : dir + sep, plugin);
}

export function setFaultReport(report: FaultReport | null): void { reporter = report; }

export function faultPlugin(reason: unknown): string | null {
  const stack = reason instanceof Error ? reason.stack ?? "" : "";
  if (stack.length === 0) return null;
  for (const [dir, plugin] of folders) if (stack.includes(dir)) return plugin;
  return null;
}

export function reportUiFault(reason: unknown): boolean {
  const plugin = faultPlugin(reason);
  if (plugin === null || reporter === null) return false;
  reporter(plugin, errorMessage(reason));
  return true;
}

export function reportRejection(reason: unknown): boolean {
  if (reporter === null) return false;
  reporter(faultPlugin(reason), errorMessage(reason));
  return true;
}

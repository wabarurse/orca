import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

declare const ORCA_APP_DIR: string | undefined;

const APP = typeof ORCA_APP_DIR === "undefined" ? resolve(import.meta.dir, "../../../..") : ORCA_APP_DIR;
const BINARY = process.platform === "win32" ? "rg.exe" : "rg";

export const bundledRipgrepDir = (app: string = APP): string =>
  join(app, "node_modules", "@vscode", `ripgrep-${process.platform}-${process.arch}`, "bin");

const onPath = (path: string): boolean => path.split(delimiter).some(dir => dir.length > 0 && existsSync(join(dir, BINARY)));

export function pathWithRipgrep(path: string, bundled: string = bundledRipgrepDir()): string {
  if (onPath(path) || !existsSync(join(bundled, BINARY))) return path;
  return path.length > 0 ? `${path}${delimiter}${bundled}` : bundled;
}

export const ripgrepAvailable = (path: string = process.env.PATH ?? "", bundled: string = bundledRipgrepDir()): boolean =>
  onPath(pathWithRipgrep(path, bundled));

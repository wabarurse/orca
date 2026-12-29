import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { errorCode, fail, ok, paths, type Result } from "../../config";
import { builtinSkillsDir } from "../builtin-skills";
import type { ToolContext } from "./registry";

const BUILTIN_PLUGINS = resolve(import.meta.dir, "../../plugins");
const inside = (root: string, file: string) => { const r = relative(root, file); return r === "" || (!r.startsWith(".." + "/") && r !== ".." && !isAbsolute(r)); };
const unlessMissing = (error: unknown): null => { if (errorCode(error) === "ENOENT") return null; throw error; };

export const artifactsPath = (conversation: string, agent: string): string => join(paths.conversation(conversation), "artifacts", agent);

async function canonical(path: string): Promise<string> {
  const parent = dirname(path);
  if (parent === path) return path;
  const real = await realpath(parent).catch(unlessMissing);
  return join(real ?? await canonical(parent), basename(path));
}

async function allowedRoots(ctx: ToolContext, writing: boolean): Promise<string[]> {
  const roots = [await realpath(ctx.cwd)];
  if (writing) return [...roots, await canonical(artifactsPath(ctx.conversation, ctx.agent))];
  for (const dir of [paths.conversation(ctx.conversation), paths.globalData, paths.bubbles, paths.skills, builtinSkillsDir(), paths.plugins, BUILTIN_PLUGINS]) {
    const resolved = await realpath(dir).catch(unlessMissing);
    if (resolved !== null) roots.push(resolved);
  }
  return roots;
}

export async function filePath(input: unknown, ctx: ToolContext, writing = false): Promise<Result<string>> {
  if (typeof input !== "string" || input.trim() === "" || input.includes("\0")) return fail("path must be a non-empty file path");
  const path = resolve(ctx.cwd, input);
  const stat = await lstat(path).catch(unlessMissing);
  if (stat !== null && stat.isSymbolicLink()) return fail("use the resolved file path, not a symlink");
  const target = stat !== null ? await realpath(path) : writing ? await canonical(path) : join(await realpath(dirname(path)), basename(path));
  const roots = await allowedRoots(ctx, writing);
  if (!roots.some(root => inside(root, target))) return fail(writing ? "write and edit change files in your working directory or $ORCA_ARTIFACTS only" : "file is outside this agent's workspace, conversation data and skills");
  if (target.split("/").includes(".git")) return fail("use Git commands for repository metadata");
  if (stat !== null && !stat.isFile()) return fail("path is not a regular file");
  return ok(target);
}

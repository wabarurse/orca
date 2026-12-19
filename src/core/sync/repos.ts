import { lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fail, ok, type Result } from "../../config";
import type { Repo } from "../host/manifest";
import type { Progress } from "./events";

const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const SCP = /^git@([A-Za-z0-9][A-Za-z0-9.-]*):(?!-)[^\s]+$/;
const GIT_TIMEOUT_MS = 10 * 60_000;

export function urlProblem(url: string): string | null {
  if (SCP.test(url)) return null;
  if (!URL.canParse(url)) return `${url}: not a git URL`;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return `${url}: only https and ssh repositories are fetched`;
  if (!HOST.test(parsed.hostname)) return `${url}: unusual host`;
  if (parsed.password !== "" || (parsed.protocol === "https:" && parsed.username !== "")) return `${url}: credentials in a URL are not allowed`;
  return null;
}

const parts = (path: string): string[] => path.split("/").filter(part => part !== "");
const hasGit = (path: string): boolean => parts(path).some(part => part.toLowerCase() === ".git");

export function reposProblem(repos: readonly Repo[], bundlePaths: readonly string[]): string | null {
  const dests = repos.map(repo => parts(repo.path).join("/").toLowerCase());
  for (const [n, repo] of repos.entries()) {
    const dest = dests[n] ?? "";
    const bad = urlProblem(repo.url) ?? (hasGit(repo.path) || dest === "" ? `${repo.path}: not a usable repository folder` : null);
    if (bad !== null) return bad;
    const other = dests.findIndex((d, m) => m !== n && (d === dest || d.startsWith(`${dest}/`) || dest.startsWith(`${d}/`)));
    if (other !== -1) return `${repo.path} overlaps ${repos[other]?.path ?? ""}`;
    if (bundlePaths.some(path => path.toLowerCase() === dest || path.toLowerCase().startsWith(`${dest}/`) || dest.startsWith(`${path.toLowerCase()}/`))) return `${repo.path} overlaps files of the plugin itself`;
  }
  return null;
}

function gitEnv(home: string): Record<string, string> {
  const settings: [string, string][] = [
    ["core.hooksPath", "/dev/null"], ["core.symlinks", "false"], ["core.fsmonitor", "false"], ["protocol.allow", "never"], ["protocol.https.allow", "always"],
    ["protocol.ssh.allow", "always"], ["credential.helper", ""], ["transfer.fsckObjects", "true"], ["fetch.recurseSubmodules", "false"], ["uploadpack.allowFilter", "false"],
  ];
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? home, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "https:ssh", GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_CONFIG_COUNT: String(settings.length),
  };
  const sock = process.env.SSH_AUTH_SOCK;
  if (sock !== undefined) env.SSH_AUTH_SOCK = sock;
  for (const [n, [key, value]] of settings.entries()) { env[`GIT_CONFIG_KEY_${n}`] = key; env[`GIT_CONFIG_VALUE_${n}`] = value; }
  return env;
}

async function git(home: string, args: string[]): Promise<{ code: number; out: string }> {
  const run = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: gitEnv(home), timeout: GIT_TIMEOUT_MS });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: `${out}${err}`.trim() };
}

async function run(home: string, steps: string[][]): Promise<string | null> {
  for (const step of steps) {
    const done = await git(home, step);
    if (done.code !== 0) return done.out;
  }
  return null;
}

async function realFolders(root: string, target: string): Promise<boolean> {
  const base = resolve(root);
  let current = base;
  for (const part of parts(relative(base, resolve(target)))) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info === null) return true;
    if (!info.isDirectory()) return false;
  }
  return true;
}

async function cloneOne(home: string, folder: string, repo: Repo): Promise<Result<null>> {
  const target = resolve(folder, repo.path);
  if (!target.startsWith(`${resolve(folder)}${sep}`) || !await realFolders(folder, target)) return fail(`${repo.path}: unsafe repository folder`);
  const here = await git(home, ["-C", target, "rev-parse", "HEAD"]);
  if (here.code === 0 && here.out === repo.commit && (await lstat(join(target, ".git")).catch(() => null))?.isDirectory() === true) return ok(null);
  const work = join(home, "clone");
  const fetched = await run(home, [["init", "-q", "--template=", work], ["-C", work, "fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules", repo.url, repo.commit]]);
  if (fetched !== null) return fail(`${repo.url}@${repo.commit}: ${fetched}`);
  const tree = await git(home, ["-C", work, "ls-tree", "-r", "FETCH_HEAD"]);
  if (tree.code !== 0 || tree.out.split("\n").some(line => line.startsWith("120000 "))) return fail(`${repo.url}@${repo.commit}: the repository contains a symlink or cannot be listed; not installed`);
  const checkedOut = await run(home, [["-C", work, "checkout", "-q", "--detach", "FETCH_HEAD"]]);
  if (checkedOut !== null) return fail(`${repo.url}@${repo.commit}: ${checkedOut}`);
  if ((await git(home, ["-C", work, "rev-parse", "HEAD"])).out !== repo.commit) return fail(`${repo.url}: checked out a different commit than ${repo.commit}`);
  await rm(target, { recursive: true, force: true });
  await mkdir(dirname(target), { recursive: true });
  await rename(work, target);
  return ok(null);
}

export async function cloneRepos(folder: string, repos: readonly Repo[], bundlePaths: readonly string[], plugin: string, progress: Progress): Promise<Result<Repo[]>> {
  const problem = reposProblem(repos, bundlePaths);
  if (problem !== null) return fail(problem);
  const root = await realpath(folder).catch(() => null);
  if (root === null) return fail(`${folder}: missing`);
  const base = `${root}.clone-${crypto.randomUUID()}`;
  await mkdir(base, { recursive: true, mode: 0o700 });
  try {
    for (const repo of repos) {
      progress({ kind: "repo.start", plugin, url: repo.url, commit: repo.commit });
      const made = await cloneOne(base, root, repo);
      progress({ kind: "repo.done", plugin, url: repo.url, commit: repo.commit, error: made.ok ? null : made.error });
      if (!made.ok) return made;
      await rm(join(base, "clone"), { recursive: true, force: true });
    }
    return ok([...repos]);
  } finally { await rm(base, { recursive: true, force: true }); }
}

import { z } from "zod";
import { fail, ok, type Result } from "../../../config";

const GH_TIMEOUT_MS = 5000;
const GIT_TIMEOUT_MS = 5000;
const RETRY_MS = 5 * 60 * 1000;

const GhUser = z.object({ login: z.string().min(1), id: z.number().int().positive(), name: z.string().nullable() });

type Env = Record<string, string | undefined>;
type Account = { name: string; email: string };

export type GitIdentity = (cwd: string, env: Env) => Promise<Record<string, string>>;

const has = (value: string | undefined): boolean => value !== undefined && value.trim().length > 0;

async function output(argv: string[], cwd: string, env: Env, timeoutMs: number): Promise<Result<{ code: number; text: string }>> {
  try {
    const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs });
    const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return ok({ code, text });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function configured(key: string, cwd: string, env: Env): Promise<Result<string | null>> {
  const run = await output(["git", "config", "--get", key], cwd, env, GIT_TIMEOUT_MS);
  if (!run.ok) return run;
  if (run.data.code === 0) return ok(has(run.data.text) ? run.data.text.trim() : null);
  return run.data.code === 1 ? ok(null) : fail(`git config exited ${run.data.code}`);
}

async function fetchAccount(cwd: string, env: Env, timeoutMs: number): Promise<Account | null> {
  const run = await output(["gh", "api", "user"], cwd, env, timeoutMs);
  if (!run.ok || run.data.code !== 0) return null;
  try {
    const user = GhUser.safeParse(JSON.parse(run.data.text));
    if (!user.success) return null;
    const name = user.data.name !== null && user.data.name.trim().length > 0 ? user.data.name.trim() : user.data.login;
    return { name, email: `${user.data.id}+${user.data.login}@users.noreply.github.com` };
  } catch {
    return null;
  }
}

function useConfigOnly(env: Env): Record<string, string> {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const count = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  return { GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "user.useConfigOnly", [`GIT_CONFIG_VALUE_${count}`]: "true" };
}

export function createGitIdentity(ghTimeoutMs: number = GH_TIMEOUT_MS): GitIdentity {
  let pending: Promise<Account | null> | null = null;
  let failedAt = 0;
  const account = (cwd: string, env: Env): Promise<Account | null> => {
    if (pending !== null && (failedAt === 0 || Date.now() - failedAt < RETRY_MS)) return pending;
    failedAt = 0;
    const next = fetchAccount(cwd, env, ghTimeoutMs).then(found => {
      if (found === null) failedAt = Date.now();
      return found;
    });
    pending = next;
    return next;
  };
  return async (cwd, env) => {
    if (has(env.EMAIL) || (has(env.GIT_AUTHOR_EMAIL) && has(env.GIT_COMMITTER_EMAIL))) return {};
    const email = await configured("user.email", cwd, env);
    if (!email.ok) return useConfigOnly(env);
    if (email.data !== null) return {};
    const github = await account(cwd, env);
    if (github === null) return useConfigOnly(env);
    const name = await configured("user.name", cwd, env);
    const added: Record<string, string> = { GIT_AUTHOR_EMAIL: github.email, GIT_COMMITTER_EMAIL: github.email };
    if (!name.ok || name.data === null) {
      added.GIT_AUTHOR_NAME = github.name;
      added.GIT_COMMITTER_NAME = github.name;
    }
    return added;
  };
}

export const gitIdentity: GitIdentity = createGitIdentity();

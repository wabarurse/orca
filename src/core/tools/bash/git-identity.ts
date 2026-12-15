import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../../../config";

const GH_TIMEOUT_MS = 5000;
const GIT_TIMEOUT_MS = 5000;
const DRAIN_MS = 200;
const RETRY_MS = 5 * 60 * 1000;
const GITHUB_HOST = "github.com";

const GhUser = z.object({ login: z.string().min(1), id: z.number().int().positive() });

type Env = Record<string, string | undefined>;
type Run = { code: number; text: string };

export type GitIdentity = {
  launch: (env: Env) => Promise<Record<string, string>>;
  shell: (cwd: string, env: Env) => Promise<Record<string, string>>;
};

const has = (value: string | undefined): boolean => value !== undefined && value.trim().length > 0;

async function output(argv: string[], cwd: string, env: Env, timeoutMs: number): Promise<Result<Run>> {
  try {
    const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" });
    const reader = proc.stdout.getReader();
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    const reading = (async (): Promise<void> => {
      for (;;) {
        const part = await reader.read();
        if (part.done) return;
        chunks.push(decoder.decode(part.value, { stream: true }));
      }
    })();
    const code = await proc.exited;
    await Promise.race([reading, Bun.sleep(DRAIN_MS)]);
    await reader.cancel().catch(() => undefined);
    await reading.catch(() => undefined);
    return ok({ code, text: chunks.join("") });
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

async function fetchEmail(cwd: string, env: Env, timeoutMs: number): Promise<Result<string>> {
  const host = env.GH_HOST;
  if (has(host) && host !== GITHUB_HOST) return fail(`gh is signed in to ${host}, not ${GITHUB_HOST}`);
  const run = await output(["gh", "api", "user"], cwd, env, timeoutMs);
  if (!run.ok) return run;
  if (run.data.code !== 0) return fail(`gh exited ${run.data.code}`);
  const json = parseJson(run.data.text);
  if (!json.ok) return json;
  const user = GhUser.safeParse(json.data);
  if (!user.success) return fail("gh answered without a login and id");
  return ok(`${user.data.id}+${user.data.login}@users.noreply.github.com`);
}

function useConfigOnly(env: Env): Record<string, string> {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const count = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  return { GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "user.useConfigOnly", [`GIT_CONFIG_VALUE_${count}`]: "true" };
}

type Cache = { pending: Promise<Result<string>> | null; failedAt: number; timeoutMs: number };

function account(cache: Cache, env: Env): Promise<Result<string>> {
  if (cache.pending !== null && (cache.failedAt === 0 || Date.now() - cache.failedAt < RETRY_MS)) return cache.pending;
  cache.failedAt = 0;
  const next = fetchEmail(process.cwd(), env, cache.timeoutMs).then(found => {
    if (!found.ok) cache.failedAt = Date.now();
    return found;
  });
  cache.pending = next;
  return next;
}

async function fallback(cache: Cache, env: Env): Promise<Record<string, string>> {
  if (has(env.EMAIL)) return {};
  const found = await account(cache, env);
  return found.ok ? { EMAIL: found.data } : {};
}

async function shell(cache: Cache, cwd: string, env: Env): Promise<Record<string, string>> {
  const email = await fallback(cache, env);
  if (Object.keys(email).length > 0 || has(env.EMAIL)) return email;
  if (has(env.GIT_AUTHOR_EMAIL) && has(env.GIT_COMMITTER_EMAIL)) return {};
  const probe = await configured("user.email", cwd, env);
  return probe.ok && probe.data !== null ? {} : useConfigOnly(env);
}

export function createGitIdentity(ghTimeoutMs: number = GH_TIMEOUT_MS): GitIdentity {
  const cache: Cache = { pending: null, failedAt: 0, timeoutMs: ghTimeoutMs };
  return { launch: env => fallback(cache, env), shell: (cwd, env) => shell(cache, cwd, env) };
}

export const gitIdentity: GitIdentity = createGitIdentity();

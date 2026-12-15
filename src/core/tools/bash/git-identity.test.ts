import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitIdentity } from "./git-identity";

const USER = JSON.stringify({ login: "octo", id: 4242, name: "Octo Cat" });
const NOREPLY = "4242+octo@users.noreply.github.com";

let root = "";
let repo = "";
let other = "";
let base: Record<string, string> = {};

async function fakeGh(script: string): Promise<void> {
  const file = join(root, "bin", "gh");
  await writeFile(file, `#!/bin/sh\necho x >> "${join(root, "gh-calls")}"\n${script}\n`);
  await chmod(file, 0o755);
}

async function calls(): Promise<number> {
  const text = await readFile(join(root, "gh-calls"), "utf8").catch(() => "");
  return text.split("\n").filter(line => line.length > 0).length;
}

async function git(args: string[], env: Record<string, string>, cwd: string = repo): Promise<{ code: number; text: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, text: `${out}${err}` };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-identity-"));
  repo = join(root, "repo");
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(join(root, "global"), "[user]\n\tname = Tester\n");
  await writeFile(join(root, "system"), "");
  base = { PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, HOME: root, GIT_CONFIG_GLOBAL: join(root, "global"), GIT_CONFIG_SYSTEM: join(root, "system") };
  await git(["init", "-q"], base);
  other = join(root, "other");
  await mkdir(other, { recursive: true });
  await git(["init", "-q"], base, other);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ident = async (env: Record<string, string>, cwd: string = repo): Promise<string> => (await git(["commit", "--allow-empty", "-q", "-m", "x"], env, cwd), (await git(["log", "-1", "--format=%an <%ae> / %cn <%ce>"], env, cwd)).text.trim());

describe("git identity for agents", () => {
  test("a known gh account becomes EMAIL only, never GIT_AUTHOR or GIT_COMMITTER variables", async () => {
    await fakeGh(`echo '${USER}'`);
    const identity = createGitIdentity();
    expect(await identity.shell(repo, base)).toEqual({ EMAIL: NOREPLY });
    expect(await identity.launch(base)).toEqual({ EMAIL: NOREPLY });
  });

  test("a repository without git email commits as the gh account, author and committer", async () => {
    await fakeGh(`echo '${USER}'`);
    const added = await createGitIdentity().shell(repo, base);
    expect(await ident({ ...base, ...added })).toBe(`Tester <${NOREPLY}> / Tester <${NOREPLY}>`);
  });

  test("a repository's own user.email wins over the baked EMAIL, also after cd in one command", async () => {
    await git(["config", "user.email", "work@example.com"], base);
    const env = { ...base, EMAIL: NOREPLY };
    expect(await ident(env)).toBe("Tester <work@example.com> / Tester <work@example.com>");
    const run = Bun.spawn(["bash", "-c", `cd "${repo}" && git commit --allow-empty -q -m y && git log -1 --format=%ae && cd "${other}" && git commit --allow-empty -q -m z && git log -1 --format=%ae`], { env, stdout: "pipe", stderr: "pipe" });
    expect((await new Response(run.stdout).text()).trim().split("\n")).toEqual(["work@example.com", NOREPLY]);
  });

  test("a global user.email added later wins", async () => {
    const env = { ...base, EMAIL: NOREPLY };
    await writeFile(join(root, "global"), "[user]\n\tname = Tester\n\temail = later@example.com\n");
    expect(await ident(env)).toBe("Tester <later@example.com> / Tester <later@example.com>");
  });

  test("a user-set EMAIL, GIT_AUTHOR or GIT_COMMITTER variable is never replaced", async () => {
    await fakeGh(`echo '${USER}'`);
    const identity = createGitIdentity();
    expect(await identity.launch({ ...base, EMAIL: "me@example.com" })).toEqual({});
    expect(await identity.shell(repo, { ...base, EMAIL: "me@example.com" })).toEqual({});
    expect(await calls()).toBe(0);
    const set = { ...base, GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_EMAIL: "c@example.com" };
    expect(Object.keys(await createGitIdentity().shell(repo, set))).not.toContain("GIT_AUTHOR_EMAIL");
    await fakeGh("exit 1");
    expect(await createGitIdentity().shell(repo, set)).toEqual({});
  });

  test("gh is asked once, however many commands follow", async () => {
    await fakeGh(`echo '${USER}'`);
    const identity = createGitIdentity();
    await Promise.all([identity.shell(repo, base), identity.launch(base)]);
    await identity.shell(repo, base);
    expect(await calls()).toBe(1);
  });

  test("without gh, a shell with a configured user.email changes nothing", async () => {
    await fakeGh("exit 1");
    await git(["config", "user.email", "local@example.com"], base);
    expect(await createGitIdentity().shell(repo, base)).toEqual({});
  });

  test("without gh, a commit fails instead of using the invented address, and only in that call's env", async () => {
    await fakeGh("exit 1");
    const identity = createGitIdentity();
    const added = await identity.shell(repo, base);
    expect(added).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true" });
    expect((await git(["commit", "--allow-empty", "-q", "-m", "x"], { ...base, ...added })).code).not.toBe(0);
    expect((await git(["status", "--short"], { ...base, ...added })).code).toBe(0);
    expect(await identity.launch(base)).toEqual({});
    await git(["config", "user.email", "local@example.com"], base);
    expect(await identity.shell(repo, base)).toEqual({});
  });

  test("an unreadable gh reply counts as no account", async () => {
    await fakeGh("echo 'not json'");
    expect((await createGitIdentity().shell(repo, base)).GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
    await fakeGh(`echo '{"login":"octo"}'`);
    expect((await createGitIdentity().shell(repo, base)).GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
  });

  test("existing GIT_CONFIG_COUNT entries are kept", async () => {
    await fakeGh("exit 1");
    const env = { ...base, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "7", GIT_CONFIG_KEY_1: "core.quotepath", GIT_CONFIG_VALUE_1: "false" };
    expect(await createGitIdentity().shell(repo, env)).toEqual({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "user.useConfigOnly", GIT_CONFIG_VALUE_2: "true" });
  });

  test("a git config probe that fails is not taken as an identity", async () => {
    await fakeGh("exit 1");
    const added = await createGitIdentity().shell(repo, { ...base, GIT_CONFIG_COUNT: "1" });
    expect(added).toEqual({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "user.useConfigOnly", GIT_CONFIG_VALUE_1: "true" });
  });

  test("a gh signed in to another host is not used", async () => {
    await fakeGh(`echo '${USER}'`);
    const identity = createGitIdentity();
    const env = { ...base, GH_HOST: "ghe.example.com" };
    expect(await identity.launch(env)).toEqual({});
    expect((await identity.shell(repo, env)).GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
    expect(await calls()).toBe(0);
    expect(await createGitIdentity().launch({ ...base, GH_HOST: "github.com" })).toEqual({ EMAIL: NOREPLY });
  });

  test("a slow gh is cut off and does not hold the command", async () => {
    await fakeGh("exec sleep 5");
    const started = Date.now();
    const added = await createGitIdentity(200).shell(repo, base);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(added.GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
  });

  test("a gh whose child holds stdout open cannot stall past the timeout", async () => {
    await fakeGh("sleep 5 &\nexec sleep 5");
    const started = Date.now();
    const added = await createGitIdentity(300).shell(repo, base);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(added.GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
  });

  test("a gh that exits while a child keeps stdout open still delivers its reply", async () => {
    await fakeGh(`sleep 5 &\necho '${USER}'`);
    const started = Date.now();
    expect(await createGitIdentity().launch(base)).toEqual({ EMAIL: NOREPLY });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

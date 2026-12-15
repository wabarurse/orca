import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitIdentity } from "./git-identity";

const USER = JSON.stringify({ login: "octo", id: 4242, name: "Octo Cat" });

let root = "";
let repo = "";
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

async function git(args: string[], env: Record<string, string>): Promise<{ code: number; text: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, text: `${out}${err}` };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-identity-"));
  repo = join(root, "repo");
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(join(root, "global"), "");
  await writeFile(join(root, "system"), "");
  base = { PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, HOME: root, GIT_CONFIG_GLOBAL: join(root, "global"), GIT_CONFIG_SYSTEM: join(root, "system") };
  await git(["init", "-q"], base);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("git identity for agents", () => {
  test("a configured user.email changes nothing", async () => {
    await writeFile(join(root, "global"), "[user]\n\temail = me@example.com\n");
    await fakeGh(`echo '${USER}'`);
    expect(await createGitIdentity()(repo, base)).toEqual({});
    expect(await calls()).toBe(0);
  });

  test("a repository's own user.email changes nothing", async () => {
    await git(["config", "user.email", "local@example.com"], base);
    await fakeGh(`echo '${USER}'`);
    expect(await createGitIdentity()(repo, base)).toEqual({});
  });

  test("an email given through the environment changes nothing", async () => {
    await fakeGh(`echo '${USER}'`);
    expect(await createGitIdentity()(repo, { ...base, EMAIL: "me@example.com" })).toEqual({});
    expect(await createGitIdentity()(repo, { ...base, GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_EMAIL: "a@example.com" })).toEqual({});
  });

  test("without git config the signed-in GitHub account is author and committer", async () => {
    await fakeGh(`echo '${USER}'`);
    const added = await createGitIdentity()(repo, base);
    expect(added).toEqual({
      GIT_AUTHOR_NAME: "Octo Cat", GIT_COMMITTER_NAME: "Octo Cat",
      GIT_AUTHOR_EMAIL: "4242+octo@users.noreply.github.com", GIT_COMMITTER_EMAIL: "4242+octo@users.noreply.github.com",
    });
    const commit = await git(["commit", "--allow-empty", "-q", "-m", "x"], { ...base, ...added });
    expect(commit.code).toBe(0);
    const log = await git(["log", "-1", "--format=%an <%ae> / %cn <%ce>"], base);
    expect(log.text.trim()).toBe("Octo Cat <4242+octo@users.noreply.github.com> / Octo Cat <4242+octo@users.noreply.github.com>");
  });

  test("a configured user.name is kept and only the email comes from GitHub", async () => {
    await writeFile(join(root, "global"), "[user]\n\tname = Mine\n");
    await fakeGh(`echo '${USER}'`);
    expect(await createGitIdentity()(repo, base)).toEqual({ GIT_AUTHOR_EMAIL: "4242+octo@users.noreply.github.com", GIT_COMMITTER_EMAIL: "4242+octo@users.noreply.github.com" });
  });

  test("an account without a name uses its login", async () => {
    await fakeGh(`echo '{"login":"octo","id":7,"name":null}'`);
    const added = await createGitIdentity()(repo, base);
    expect(added.GIT_AUTHOR_NAME).toBe("octo");
    expect(added.GIT_AUTHOR_EMAIL).toBe("7+octo@users.noreply.github.com");
  });

  test("gh is asked once, however many commands follow", async () => {
    await fakeGh(`echo '${USER}'`);
    const identity = createGitIdentity();
    await Promise.all([identity(repo, base), identity(repo, base)]);
    await identity(repo, base);
    expect(await calls()).toBe(1);
  });

  test("with no git config and no gh, a commit fails instead of using an invented address", async () => {
    await fakeGh("exit 1");
    const added = await createGitIdentity()(repo, base);
    expect(added).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true" });
    const commit = await git(["commit", "--allow-empty", "-q", "-m", "x"], { ...base, ...added });
    expect(commit.code).not.toBe(0);
    const status = await git(["status", "--short"], { ...base, ...added });
    expect(status.code).toBe(0);
  });

  test("an unreadable gh reply counts as no account", async () => {
    await fakeGh("echo 'not json'");
    expect((await createGitIdentity()(repo, base)).GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
    await fakeGh(`echo '{"login":"octo"}'`);
    expect((await createGitIdentity()(repo, base)).GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
  });

  test("existing GIT_CONFIG_COUNT entries are kept", async () => {
    await fakeGh("exit 1");
    const env = { ...base, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "7", GIT_CONFIG_KEY_1: "core.quotepath", GIT_CONFIG_VALUE_1: "false" };
    const added = await createGitIdentity()(repo, env);
    expect(added).toEqual({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "user.useConfigOnly", GIT_CONFIG_VALUE_2: "true" });
  });

  test("a git config probe that fails is not taken as an identity", async () => {
    await fakeGh(`echo '${USER}'`);
    const added = await createGitIdentity()(repo, { ...base, GIT_CONFIG_COUNT: "1" });
    expect(added).toEqual({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "user.useConfigOnly", GIT_CONFIG_VALUE_1: "true" });
    expect(await calls()).toBe(0);
  });

  test("a slow gh is cut off and does not hold the command", async () => {
    await fakeGh("exec sleep 5");
    const started = Date.now();
    const added = await createGitIdentity(200)(repo, base);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(added.GIT_CONFIG_KEY_0).toBe("user.useConfigOnly");
  });
});

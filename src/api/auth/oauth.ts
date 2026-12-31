import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../../config";
import { browserPlace, thisMachine, UNKNOWN_LOGIN } from "./browser-place";
import { loginLines, loginText, type LoginWay } from "./login-text";
import { openInBrowser } from "./open-browser";

const OPEN_WAIT_MS = 3000;

export class CredentialError extends Error {
  constructor(readonly reason: "credentials-invalid" | "credential-lock" | "oauth-connection" | "oauth-http" | "oauth-response",
    message: string, readonly oauthStatus?: number) {
    super(message);
    this.name = "CredentialError";
  }
}

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

export function parseProfile(profile: string): Result<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(profile) || profile === "env") {
    return fail("profile must be 1–64 letters, numbers, dots, underscores or hyphens, start with a letter or number, and not be 'env'.");
  }
  return ok(profile);
}

export function validateProfile(profile: string): string {
  const parsed = parseProfile(profile);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.data;
}

const errnoShape = z.object({ code: z.string() });
export function errnoCode(error: unknown): string | undefined {
  const parsed = errnoShape.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export async function writeTokens(path: string, tokens: unknown, signal?: AbortSignal): Promise<void> {
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(tokens) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return errnoCode(err) === "EPERM"; }
}

export async function breakStaleLock(lock: string): Promise<boolean> {
  let pid: number;
  try { pid = Number((await Bun.file(join(lock, "pid")).text()).trim()); }
  catch { return false; }
  if (!Number.isInteger(pid) || pid <= 0 || pidAlive(pid)) return false;
  const staging = `${lock}.stale-${process.pid}-${Date.now()}`;
  try { await rename(lock, staging); }
  catch { return false; }
  await rm(staging, { recursive: true, force: true });
  return true;
}

export async function withCredentialLock<T>(path: string, action: () => Promise<T>, signal: AbortSignal | null = null): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  const deadline = Date.now() + 45_000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") throw err;
      if (await breakStaleLock(lock)) continue;
      if (Date.now() >= deadline) throw new CredentialError("credential-lock", `subscription credential lock timed out: ${lock}. if a process was killed, stop the agents and remove this lock directory before retrying.`);
      await Bun.sleep(50);
    }
  }
  try {
    await Bun.write(join(lock, "pid"), String(process.pid));
    return await action();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export type LoginOptions = {
  write: (text: string) => void;
  openBrowser?: (url: string) => void | boolean | Promise<void | boolean>;
  signal?: AbortSignal;
  port?: number;
  fetcher?: Fetch;
};

export type AuthorizeRequest = { challenge: string; state: string; redirectUri: string };

export type OAuthLoginConfig = {
  label: string;
  prompt?: string;
  authorizeURL: string;
  query: (request: AuthorizeRequest) => Record<string, string>;
  denialOmitsState: boolean;
  port: number;
  callbackPath: string;
  exchange: (body: Record<string, string>, fetcher: Fetch, signal: AbortSignal) => Promise<Result<null>>;
};

export function standardQuery(clientId: string, scope: string, extraParams: Record<string, string>): OAuthLoginConfig["query"] {
  return ({ challenge, state, redirectUri }) => ({
    ...extraParams, client_id: clientId, response_type: "code", scope,
    code_challenge: challenge, code_challenge_method: "S256", state, redirect_uri: redirectUri,
  });
}

function isShortLink(request: Request, url: URL, nonce: string): boolean {
  return request.method === "GET" && url.pathname === `/login/${nonce}`;
}

async function openedBrowser(url: string, options: LoginOptions): Promise<boolean> {
  const open = options.openBrowser ?? (async (target: string) => (await openInBrowser(target)).ok);
  const opened = Promise.resolve().then(() => open(url)).then(answer => answer !== false, () => false);
  return Promise.race([opened, Bun.sleep(OPEN_WAIT_MS).then(() => true)]);
}

async function loginWay(url: string, options: LoginOptions): Promise<LoginWay> {
  const place = await browserPlace(thisMachine());
  switch (place.kind) {
    case "here": return { kind: await openedBrowser(url, options) ? "opened" : "open-it" };
    case "no-browser": return { kind: "tunnel", ssh: { login: UNKNOWN_LOGIN, port: null }, detected: false };
    case "elsewhere": return { kind: "tunnel", ssh: place.ssh, detected: true };
  }
}

export async function loginOAuth(config: OAuthLoginConfig, options: LoginOptions): Promise<Result<null>> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const result = Promise.withResolvers<Result<null>>();
  const cancellation = new AbortController();
  let received = false;
  const nonce = randomBytes(6).toString("base64url");
  let authorizeURL = "";
  const port = options.port ?? config.port;
  let server: Bun.Server<undefined>;
  try { server = Bun.serve({
    hostname: "127.0.0.1", port,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      if (isShortLink(request, url, nonce)) return new Response(null, { status: 302, headers: { location: authorizeURL } });
      if (request.method !== "GET" || url.pathname !== config.callbackPath) return new Response("not found", { status: 404 });
      const code = url.searchParams.get("code");
      const returned = url.searchParams.get("state");
      if (returned !== state) {
        const denied = config.denialOmitsState && returned === null && (url.searchParams.has("error") || code === null || code === "");
        if (!denied) return new Response("invalid oauth state", { status: 400 });
        if (received) return new Response("login already received", { status: 409 });
        result.resolve(fail(`${config.label} login was cancelled or denied; try logging in again.`));
        return new Response("login was not completed.", { status: 400 });
      }
      if (received) return new Response("login already received", { status: 409 });
      if (code === null || code === "" || url.searchParams.has("error")) {
        result.resolve(fail(`${config.label} login was cancelled or denied; try logging in again.`));
        return new Response("login was not completed.", { status: 400 });
      }
      received = true;
      const exchanged = await config.exchange({ grant_type: "authorization_code", code, state, code_verifier: verifier, redirect_uri: redirectUri }, options.fetcher ?? fetch, cancellation.signal)
        .catch((error: unknown) => fail(errorMessage(error)));
      result.resolve(exchanged);
      return exchanged.ok ? new Response("signed in to orca. you can close this tab.") : new Response("login failed. return to orca and try again.", { status: 400 });
    },
  }); } catch (error) { return fail(`${config.label} login could not listen on port ${port}: ${errorMessage(error)}`); }
  const redirectUri = `http://localhost:${server.port}${config.callbackPath}`;
  const url = new URL(config.authorizeURL);
  url.search = new URLSearchParams(config.query({ challenge, state, redirectUri })).toString();
  authorizeURL = url.toString();
  const shortLink = `http://localhost:${server.port}/login/${nonce}`;
  const abandon = (message: string): void => {
    cancellation.abort(new Error(message));
    result.resolve(fail(message));
  };
  const cancel = () => { abandon(`${config.label} login cancelled.`); };
  const timer = setTimeout(() => { abandon(`${config.label} login timed out; try logging in again.`); }, 5 * 60_000);
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (options.signal?.aborted === true) cancel();
    else {
      const way = await loginWay(authorizeURL, options);
      options.write(loginText(loginLines(config.label, shortLink, way)));
    }
    return await result.promise;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    await server.stop();
  }
}

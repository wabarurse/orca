import { userInfo } from "node:os";

export type Machine = {
  env: Record<string, string | undefined>;
  platform: string;
  user: string;
  tmuxConnection: () => Promise<string | null>;
};
export type SshTarget = { login: string; port: string | null };
export type BrowserPlace = { kind: "here" } | { kind: "no-browser" } | { kind: "elsewhere"; ssh: SshTarget };

export const UNKNOWN_LOGIN = "you@your-server";

const TMUX_WAIT_MS = 1000;
const PRIVATE_ADDRESS = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i;
const SAFE_USER = /^[\w][\w.-]*$/;
const SAFE_ADDRESS = /^[0-9a-f][0-9a-f.:]*$/i;
const LOCAL_ONLY_ADDRESS = /^(?:127\.|::1$|fe80:)/i;

const present = (value: string | undefined): value is string => value !== undefined && value !== "";

async function tmuxConnection(): Promise<string | null> {
  try {
    const child = Bun.spawn(["tmux", "show-environment", "SSH_CONNECTION"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: process.env, timeout: TMUX_WAIT_MS });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? text.trim() : null;
  } catch { return null; }
}

function userName(): string {
  try { return userInfo().username; } catch { return process.env.USER ?? ""; }
}

export const thisMachine = (): Machine => ({ env: process.env, platform: process.platform, user: userName(), tmuxConnection });

async function sshSession({ env, tmuxConnection: ask }: Machine): Promise<{ ssh: boolean; connection: string }> {
  const attached = present(env.TMUX) ? await ask() : null;
  if (attached === "-SSH_CONNECTION") return { ssh: false, connection: "" };
  if (attached?.startsWith("SSH_CONNECTION=") === true) return { ssh: true, connection: attached.slice("SSH_CONNECTION=".length) };
  return { ssh: present(env.SSH_CONNECTION) || present(env.SSH_TTY), connection: env.SSH_CONNECTION ?? "" };
}

function hasBrowser({ env, platform }: Machine): boolean {
  return platform !== "linux" || present(env.DISPLAY) || present(env.WAYLAND_DISPLAY) || present(env.WSL_DISTRO_NAME);
}

function sshTarget(connection: string, machine: Machine): SshTarget {
  const [client = "", , server = "", port = "22"] = connection.split(" ").map(part => part.replace(/^::ffff:/i, ""));
  const behindNat = PRIVATE_ADDRESS.test(server) && !PRIVATE_ADDRESS.test(client);
  const known = SAFE_USER.test(machine.user) && SAFE_ADDRESS.test(server) && !behindNat && !LOCAL_ONLY_ADDRESS.test(server);
  return { login: known ? `${machine.user}@${server}` : UNKNOWN_LOGIN, port: port === "22" || !/^\d+$/.test(port) ? null : port };
}

export async function browserPlace(machine: Machine): Promise<BrowserPlace> {
  const session = await sshSession(machine);
  if (session.ssh) return { kind: "elsewhere", ssh: sshTarget(session.connection, machine) };
  return { kind: hasBrowser(machine) ? "here" : "no-browser" };
}

export function tunnelCommand(port: string, target: SshTarget): string {
  return `ssh -L ${port}:localhost:${port} -N ${target.port === null ? "" : `-p ${target.port} `}${target.login}`;
}

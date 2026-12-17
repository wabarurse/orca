import { errorMessage, fail, ok, type Result } from "../config";

type Env = Record<string, string | undefined>;
export type Spawn = (argv: string[]) => Promise<{ code: number; error: string }>;

const set = (value: string | undefined): value is string => value !== undefined && value.length > 0;

export function newTabCommand(argv: string[], directory: string, env: Env, which: (name: string) => string | null): { argv: string[]; where: string } | null {
  const tmux = which("tmux");
  if (set(env.TMUX) && tmux !== null) return { argv: [tmux, "new-window", "-c", directory, ...argv], where: "a new tmux window" };
  const rex = which("rex");
  const session = env.REX_SESSION;
  if (set(session) && rex !== null) return { argv: [rex, "--autostart=false", "run", "-s", session, "-c", directory, "--shell=none", "--", ...argv], where: "a new Rex window" };
  return null;
}

const spawnQuietly: Spawn = async argv => {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, error: error.trim() };
  } catch (error) { return { code: 1, error: errorMessage(error) }; }
};

export async function openInNewTab(argv: string[], directory: string, env: Env = process.env, which: (name: string) => string | null = name => Bun.which(name), spawn: Spawn = spawnQuietly): Promise<Result<string>> {
  const plan = newTabCommand(argv, directory, env, which);
  if (plan === null) return fail("this terminal has no tab orca can open (it opens them in tmux and Rex)");
  const ran = await spawn(plan.argv);
  return ran.code === 0 ? ok(`opened in ${plan.where}`) : fail(`could not open ${plan.where}: ${ran.error.length > 0 ? ran.error : `exit ${ran.code}`}`);
}

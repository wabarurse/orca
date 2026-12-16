import { fail, ok, type Result } from "../config";

export type TextFlags = { valued: string[]; switches: string[] };

export const MSG_FLAGS: TextFlags = { valued: ["--conversation"], switches: [] };
export const HEADLESS_FLAGS: TextFlags = { valued: ["--model", "--cwd", "--conversation", "--bundle"], switches: ["--json", "--yes"] };

function flagProblem(args: string[], at: number, flags: TextFlags): string | null {
  const arg = args[at] ?? "";
  if (flags.switches.includes(arg)) return null;
  if (!flags.valued.includes(arg)) return `unknown flag ${arg} (the text cannot start with "--")`;
  const value = args[at + 1];
  return value === undefined || value.startsWith("--") ? `${arg} needs a value` : null;
}

export function textArgument(args: string[], flags: TextFlags, what: string, missing: string): Result<string> {
  const texts: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (!arg.startsWith("--")) { texts.push(arg); continue; }
    const problem = flagProblem(args, at, flags);
    if (problem !== null) return fail(problem);
    if (flags.valued.includes(arg)) at++;
  }
  const [text] = texts;
  if (texts.length > 1) return fail(`takes one ${what} argument, got ${texts.length}: ${texts.map(t => JSON.stringify(t)).join(" ")}; quote the ${what}`);
  if (text === undefined || text.trim().length === 0) return fail(`needs ${missing}`);
  return ok(text);
}

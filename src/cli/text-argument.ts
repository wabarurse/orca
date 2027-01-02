import { fail, ok, type Result } from "../config";

export type TextFlags = { valued: string[]; switches: string[]; repeatable: string[] };

export const MSG_FLAGS: TextFlags = { valued: ["--conversation"], switches: [], repeatable: [] };
export const HEADLESS_FLAGS: TextFlags = { valued: ["--model", "--cwd", "--conversation", "--bundle", "--bubble", "--effort", "--tools"], switches: ["--json", "--yes"], repeatable: ["--image"] };
export const ASK_FLAGS: TextFlags = { valued: ["--model", "--effort", "--system"], switches: ["--json"], repeatable: ["--image"] };

const takesValue = (arg: string, flags: TextFlags): boolean => flags.valued.includes(arg) || flags.repeatable.includes(arg);

function flagProblem(args: string[], at: number, flags: TextFlags): string | null {
  const arg = args[at] ?? "";
  if (flags.switches.includes(arg)) return null;
  if (!takesValue(arg, flags)) return `unknown flag ${arg} (the text cannot start with "--")`;
  if (flags.valued.includes(arg) && args.indexOf(arg) !== at) return `${arg} is given twice`;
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
    if (takesValue(arg, flags)) at++;
  }
  const [text] = texts;
  if (texts.length > 1) return fail(`takes one ${what} argument, got ${texts.length}: ${texts.map(t => JSON.stringify(t)).join(" ")}; quote the ${what}`);
  if (text === undefined || text.trim().length === 0) return fail(`needs ${missing}`);
  return ok(text);
}

export async function textOrStdin(args: string[], flags: TextFlags, what: string, missing: string, stdin: () => Promise<string>): Promise<Result<string>> {
  const given = textArgument(args, flags, what, missing);
  if (!given.ok || given.data !== "-") return given;
  const text = await stdin();
  return text.trim().length === 0 ? fail(`needs ${missing} on stdin`) : ok(text);
}

export function option(args: string[], flag: string): string | null {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1] ?? null;
}

export const optionList = (args: string[], flag: string): string[] => args.filter((_, at) => args[at - 1] === flag);

export function flagValues(args: string[], flags: string[]): Result<string[]> {
  const given = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at] ?? "", value = args[at + 1];
    if (!flags.includes(flag)) return fail(`unknown argument ${flag}`);
    if (given.has(flag)) return fail(`${flag} is given twice`);
    if (value === undefined) return fail(`${flag} needs a value`);
    given.set(flag, value);
  }
  const missing = flags.filter(flag => !given.has(flag));
  return missing.length > 0 ? fail(`needs ${missing.join(", ")}`) : ok(flags.map(flag => given.get(flag) ?? ""));
}

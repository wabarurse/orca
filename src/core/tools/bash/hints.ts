import type { Role } from "../../types";

type Hint = {
  name: string;
  text: string;
  roles: Role[];
  test: (command: string) => boolean;
};

const HEREDOC = /(<<-?\s*(['"]?)([A-Za-z_]\w*)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/g;
const QUOTED = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
export const shell = (command: string) => command.replace(HEREDOC, "$1").replace(QUOTED, "''");

const AT = String.raw`(?:^|[;&|(\n]|\bxargs\s+(?:-\S+\s+)*|-exec\s+|\b(?:then|do|else)\s)[ \t]*(?:\w+=\S*\s+)*`;
const FLAGS = String.raw`((?:\s+(?:-[\w.:=-]+|''))+)`;
const SED = new RegExp(`${AT}g?sed${FLAGS}`, "g"), PERL = new RegExp(`${AT}perl${FLAGS}`, "g");
const SED_IN_PLACE = /\s(?:-[A-Za-z]*i[\w.]*|--in-place(?:=\S+)?)(?=\s|$)/;
const PERL_IN_PLACE = /\s-(?![MmI])[A-Za-z0-9]*i[\w.]*(?=\s|$)/;
const flagged = (text: string, command: RegExp, flag: RegExp) => [...text.matchAll(command)].some(m => flag.test(m[1] ?? ""));

const PYTHON = new RegExp(`${AT}python[0-9.]*\\s[^\\n]*(?:<<|-c\\s)`);
const PY_READ = /\.read\(|\.read_text\(|\.readlines\(/, PY_CHANGE = /\.replace\(|\bre\.sub\(|\.sub\(/;
const PY_WRITE = /(?<!sys\.stdout|sys\.stderr)\.write\(|\.write_text\(|\.writelines\(/;

const SCRATCH = String.raw`(?!["']?(?:/(?:tmp|var|private|dev)\b|\$\{?TMPDIR))`, RELATIVE = String.raw`(?!["']?[/~$])`;
const HEREDOC_BODY = (command: string) => command.replace(HEREDOC, "$1");
const FILE_WRITE = new RegExp(`${AT}cat\\s*>\\s*${SCRATCH}[^\\s<>|;&]+\\s*<<|${AT}cat\\s*<<-?\\s*['"]?\\w+['"]?\\s*>\\s*${SCRATCH}[^\\s<>|;&]+`);
const FILE_READ = new RegExp(`^\\s*(?:cd\\s+\\S+\\s*&&\\s*)?(?:(?:cat|head|tail)(?:\\s+-\\S+(?:\\s+\\d+)?)*|sed\\s+-n\\s+'')\\s+${RELATIVE}[^\\s|;&<>'-][^\\s|;&<>']*\\s*$`);
const PIPED_JSON = /\|\s*(?:\/\S+\/)?python[0-9.]*\s+(?:-c|-\s*<<)/, STDIN_JSON = /json\.loads?\(\s*(?:sys\.)?stdin/, SMALL_SCRIPT = 400;

const SLEEP = new RegExp(`${AT}sleep\\s+(\\d+)(?=\\s|;|&|\\)|$)`, "g"), SLEEP_SECONDS = 20;

const HINTS: Hint[] = [
  {
    name: "edit",
    text: "hint: edit(path, edits) changes several places of a file in one call and needs no prior read.",
    roles: ["worker"],
    test(command) {
      const text = shell(command);
      return flagged(text, SED, SED_IN_PLACE) || flagged(text, PERL, PERL_IN_PLACE)
        || (PYTHON.test(text) && PY_READ.test(command) && PY_CHANGE.test(command) && PY_WRITE.test(command));
    },
  },
  {
    name: "write",
    text: "hint: write(path, content) creates a file and its missing folders in one call, in the working directory or $ORCA_ARTIFACTS.",
    roles: ["worker"],
    test: command => FILE_WRITE.test(HEREDOC_BODY(command)),
  },
  {
    name: "jq",
    text: "hint: jq parses JSON from a pipe without a script, e.g. curl -s url | jq '.items[].name'.",
    roles: ["worker", "orchestrator"],
    test: command => PIPED_JSON.test(shell(command)) && STDIN_JSON.test(command) && command.length < SMALL_SCRIPT,
  },
  {
    name: "read",
    text: "hint: read(path, start_line, lines) shows a file with line numbers; files takes up to four ranges in one call.",
    roles: ["worker", "orchestrator"],
    test: command => FILE_READ.test(shell(command)),
  },
  {
    name: "wait",
    text: "hint: process wait blocks until a background command finishes or a watched PR changes, in one call; start long commands with background=true instead of sleeping.",
    roles: ["worker", "orchestrator"],
    test: command => [...shell(command).matchAll(SLEEP)].some(m => Number(m[1]) >= SLEEP_SECONDS),
  },
];

const match = (command: string, role: Role) => HINTS.find(h => h.roles.includes(role) && h.test(command));

export function hintFor(command: string, role: Role = "worker"): string | undefined {
  return match(command, role)?.text;
}

export const HINT_LIMIT = 3;
export function limitedHints(limit = HINT_LIMIT): (command: string, role: Role) => string | undefined {
  const shown = new Map<string, number>();
  return (command, role) => {
    const found = match(command, role);
    if (found === undefined) return undefined;
    const count = shown.get(found.name) ?? 0;
    if (count >= limit) return undefined;
    shown.set(found.name, count + 1);
    return found.text;
  };
}
export const hint = limitedHints();

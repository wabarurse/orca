import { UNKNOWN_LOGIN, type SshTarget } from "./browser-place";

export type LoginLine = { kind: "title" | "step" | "code" | "note" | "wait" | "blank"; indent: number; text: string };
export type LoginWay = { kind: "opened" } | { kind: "open-it" } | { kind: "tunnel"; ssh: SshTarget; detected: boolean };

const WAITING = "waiting for login…";
const SILENT = "the command shows nothing when it works.";
const NOT_OPENED = "didn't open? use this link:";
const otherLogin = (login: string): string => login === UNKNOWN_LOGIN ? `replace ${login} with whatever you normally ssh with.`
  : `can't connect? swap ${login} for whatever you normally ssh with.`;
const NOTE = /^(?:the command shows nothing|didn't open\?|can't connect\? swap |replace \S+ with whatever)/;
const CODE = /^(?:ssh -NL .+|https?:\/\/\S+)$/;

const BLANK: LoginLine = { kind: "blank", indent: 0, text: "" };
const step = (text: string): LoginLine => ({ kind: "step", indent: 2, text });
const note = (text: string): LoginLine => ({ kind: "note", indent: 2, text });
const code = (text: string, indent: number): LoginLine => ({ kind: "code", indent, text });

export function tunnelCommand(port: string, target: SshTarget): string {
  return `ssh -NL ${port}:localhost:${port} ${target.port === null ? "" : `-p ${target.port} `}${target.login}`;
}

function wayLines(link: string, way: LoginWay): LoginLine[] {
  switch (way.kind) {
    case "opened": return [step("opened your browser, log in there."), BLANK, note(NOT_OPENED), code(link, 2)];
    case "open-it": return [step("open this link in your browser:"), BLANK, code(link, 2)];
    case "tunnel": return [
      ...(way.detected ? [] : [step("no browser on this machine.")]),
      step("1. on your own computer, open a new terminal and run:"), BLANK,
      code(tunnelCommand(new URL(link).port, way.ssh), 5), BLANK,
      step("2. keep it open, then open this link in your browser:"), BLANK,
      code(link, 5), BLANK,
      step("3. log in there, then come back here"), BLANK,
      note(SILENT), note(otherLogin(way.ssh.login)),
    ];
  }
}

export function loginLines(label: string, link: string, way: LoginWay): LoginLine[] {
  const name = label.replace(/\s*\(.*\)$/, "").toLowerCase();
  return [{ kind: "title", indent: 0, text: `log in with ${name}` }, BLANK, ...wayLines(link, way), BLANK, { kind: "wait", indent: 0, text: WAITING }];
}

export const loginText = (lines: LoginLine[]): string => lines.map(line => " ".repeat(line.indent) + line.text).join("\n");

function lineKind(text: string, indent: number, titled: boolean): LoginLine["kind"] {
  if (text.length === 0) return "blank";
  if (CODE.test(text)) return "code";
  if (indent > 0) return NOTE.test(text) ? "note" : "step";
  return titled ? "title" : "wait";
}

export function readLoginText(text: string): LoginLine[] {
  const rows = text.split("\n");
  return rows.map((row, at) => {
    const shown = row.trim(), indent = shown.length === 0 ? 0 : row.length - row.trimStart().length;
    return { kind: lineKind(shown, indent, at === 0 && rows.length > 1), indent, text: shown };
  });
}

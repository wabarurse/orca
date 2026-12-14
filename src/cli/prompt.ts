import { addUserPrompt, ensureUserPrompt } from "../core/system-prompt";

export const PROMPT_USAGE = "orca prompt [show|path|add \"<line>\"]";

export async function runPrompt(args: string[], out: (text: string) => void): Promise<number> {
  const [action = "show", ...rest] = args;
  if (action === "path" && rest.length === 0) { out(`${await ensureUserPrompt()}\n`); return 0; }
  if (action === "show" && rest.length === 0) {
    const text = await Bun.file(await ensureUserPrompt()).text();
    out(text.endsWith("\n") ? text : `${text}\n`);
    return 0;
  }
  if (action === "add" && rest.length > 0) {
    const added = await addUserPrompt(rest.join(" "));
    if (!added.ok) { out(`${added.error}\n`); return 1; }
    out(`added to ${added.data}; agents use it from their next request\n`);
    return 0;
  }
  out(`usage: ${PROMPT_USAGE}\n  show: print ~/.orca/system-prompt.md, your prompt appended to orca's built-in one\n  path: print its path\n  add: append "- <line>" to it\n`);
  return 2;
}

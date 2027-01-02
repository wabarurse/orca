import { NOTEBOOK, putPage, usableBubble } from "../core/bubbles";
import { errorMessage, fail, ok, type Result } from "../config";
import { flagValues } from "./text-argument";

export const NOTEBOOK_USAGE = "orca notebook put --bubble <id|name> --title <t> --summary <s> --file <path>";

async function pageText(path: string): Promise<Result<string>> {
  const file = Bun.file(path);
  try {
    if (!(await file.stat()).isFile()) return fail(`${path} is not a file`);
    if (file.size > NOTEBOOK.page) return fail(`${path} is over ${NOTEBOOK.page / 1024 / 1024} MiB`);
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(await file.bytes()));
  } catch (error) { return fail(`${path}: ${errorMessage(error)}`); }
}

export async function runNotebook(args: string[], out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const refuse = (error: string): number => { err(`orca: ${error}\n`); return 1; };
  const values = args[0] === "put" ? flagValues(args.slice(1), ["--bubble", "--title", "--summary", "--file"]) : fail("takes put");
  if (!values.ok) { err(`orca: notebook ${values.error}\nusage: ${NOTEBOOK_USAGE}\n`); return 2; }
  const [which = "", title = "", summary = "", path = ""] = values.data;
  const bubble = await usableBubble(which);
  if (!bubble.ok) return refuse(bubble.error);
  const content = await pageText(path);
  if (!content.ok) return refuse(content.error);
  const page = await putPage(bubble.data.id, { title, summary, content: content.data }, "cli");
  if (!page.ok) return refuse(page.error);
  out(`${page.data.id}\n`);
  return 0;
}

import { askModel, type AskInput } from "../core/ask";
import { readImages } from "../core/images";
import { abortable } from "../core/loop/agent";
import { errorMessage } from "../config";
import { ASK_FLAGS, option, optionList, textOrStdin } from "./text-argument";

export const ASK_USAGE = "orca ask \"text\"|- [--image file]... [--model m] [--effort level] [--system text] [--json]";

type Io = { out: (text: string) => void; err: (text: string) => void; stdin: () => Promise<string>; resolve: AskInput["resolve"] };

export async function runAsk(args: string[], { out, err, stdin, resolve }: Io): Promise<number> {
  const started = Date.now();
  const abort = new AbortController();
  const stop = (): void => { abort.abort(new Error("interrupted")); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const text = await textOrStdin(args, ASK_FLAGS, "text", "a question", () => abortable(stdin(), abort.signal));
    if (!text.ok) { err(`orca: ask ${text.error}\nusage: ${ASK_USAGE}\n`); return 2; }
    const images = await readImages(optionList(args, "--image"));
    if (!images.ok) { err(`orca: ${images.error}\n`); return 1; }
    const effort = option(args, "--effort");
    const answer = await askModel({ text: text.data, images: images.data, model: option(args, "--model"), effort: effort === "default" ? null : effort,
      system: option(args, "--system"), signal: abort.signal, notice: line => { err(`orca: ${line}\n`); }, resolve });
    if (!answer.ok) {
      err(`orca: ${answer.error.text}\n`);
      return abort.signal.aborted ? 130 : answer.error.misuse ? 2 : 1;
    }
    out(args.includes("--json") ? `${JSON.stringify({ ...answer.data, ms: Date.now() - started })}\n` : `${answer.data.text}\n`);
    return 0;
  } catch (error) {
    err(`orca: ${errorMessage(error)}\n`);
    return abort.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

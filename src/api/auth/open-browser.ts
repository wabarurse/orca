import { errorMessage, fail, ok, type Result } from "../../config";
import { browserPlace, thisMachine } from "./browser-place";

const STILL_RUNNING_MS = 1500;

function opener(): string[] | null {
  if (process.platform === "darwin") return ["/usr/bin/open"];
  if (process.platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler"];
  const found = Bun.which("xdg-open", { PATH: process.env.PATH ?? "" });
  return found === null ? null : [found];
}

export async function openInBrowser(url: string): Promise<Result<null>> {
  if ((await browserPlace(thisMachine())).kind === "elsewhere") return fail("over ssh, open it yourself");
  const command = opener();
  if (command === null) return fail("no browser opener (xdg-open) found");
  try {
    const child = Bun.spawn([...command, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    child.unref();
    const exited = await Promise.race([child.exited, Bun.sleep(STILL_RUNNING_MS).then(() => 0)]);
    return exited === 0 ? ok(null) : fail(`${command[0] ?? "the opener"} exited ${exited}`);
  } catch (error) { return fail(errorMessage(error)); }
}

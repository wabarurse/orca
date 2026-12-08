import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { fail, ok, paths, type Result } from "../config";
import { behavior, readBubble, type BehaviorLine } from "./bubbles";
import { readConversation } from "./conversations";

export const USER_PROMPT_HEADER = "<!-- Your instructions for every orca agent. orca never overwrites this file; it syncs across your machines. -->\n";

export type SystemParts = { prompt: string; plugins: string };

export async function ensureUserPrompt(): Promise<string> {
  const path = paths.systemPrompt;
  await mkdir(paths.root, { recursive: true });
  try { await writeFile(path, USER_PROMPT_HEADER, { flag: "wx" }); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  return path;
}

export async function readUserPrompt(): Promise<string> {
  const file = Bun.file(paths.systemPrompt);
  if (!await file.exists()) return "";
  return (await file.text()).replace(/<!--[\s\S]*?-->/g, "").trim();
}

export async function addUserPrompt(line: string): Promise<Result<string>> {
  const text = line.replace(/\s+/g, " ").trim();
  if (text.length === 0) return fail("nothing to add: give the line to append");
  const path = await ensureUserPrompt();
  const current = await Bun.file(path).text();
  await appendFile(path, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}- ${text}\n`);
  return ok(path);
}

async function behaviorLines(conversation: string): Promise<string> {
  const meta = await readConversation(conversation);
  const bubble = meta === null || meta.bubble === null ? null : await readBubble(meta.bubble);
  const user = await behavior({ kind: "user" });
  const local = bubble === null ? [] : await behavior({ kind: "bubble", bubble: bubble.id });
  const line = (l: BehaviorLine): string => `- ${l.text}${l.confidence === "tentative" ? " (tentative)" : ""}`;
  return user.length > 0 || local.length > 0 ? ["How the user wants agents to act (behavior lines; follow them):", ...user.map(line), ...local.map(line)].join("\n") : "";
}

export async function composeSystem(conversation: string, parts: SystemParts): Promise<string> {
  const [user, lines] = await Promise.all([readUserPrompt(), behaviorLines(conversation)]);
  return [parts.prompt, user, lines, parts.plugins].filter(part => part.length > 0).join("\n\n");
}

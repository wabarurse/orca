import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../config";
import { behavior, readBubble, type BehaviorLine } from "./bubbles";
import { readConversation } from "./conversations";
import { withStorageLock } from "./lock";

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

const OldUserBehavior = z.array(z.object({ text: z.string(), quote: z.string().optional(), source: z.string().optional(), at: z.string().optional() }));

const migratedLine = (row: z.infer<typeof OldUserBehavior>[number]): string => {
  const text = row.text.replace(/\s+/g, " ").trim();
  const quote = (row.quote ?? "").replace(/\s+/g, " ").replace(/-->/g, "--").trim();
  const source = quote.length > 0 ? `"${quote}"` : (row.source ?? "").replace(/-->/g, "--").trim();
  const date = (row.at ?? "").slice(0, 10);
  return `- ${text} <!-- source: ${source.length > 0 ? source : "unknown"}, ${date.length > 0 ? date : "undated"} -->`;
};

export async function migrateUserBehavior(): Promise<Result<number>> {
  const from = join(paths.root, "behavior.json"), backup = `${from}.migrated`;
  try {
    return await withStorageLock(`${paths.systemPrompt}.lock`, async () => {
      const file = Bun.file(from);
      if (!await file.exists()) return ok(0);
      const json = parseJson(await file.text());
      const parsed = OldUserBehavior.safeParse(json.ok ? json.data : null);
      if (!parsed.success) return fail(`${from} is not a list of behavior lines; left in place`);
      const path = await ensureUserPrompt();
      const current = await Bun.file(path).text();
      const added = parsed.data.filter(row => row.text.trim().length > 0 && !current.includes(row.text.replace(/\s+/g, " ").trim())).map(migratedLine);
      if (added.length > 0) await appendFile(path, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`);
      if (!await Bun.file(backup).exists()) await rename(from, backup);
      return ok(added.length);
    });
  } catch (error) {
    return fail(`could not move ${from} into ${paths.systemPrompt}: ${errorMessage(error)}`);
  }
}

async function behaviorLines(conversation: string): Promise<string> {
  const meta = await readConversation(conversation);
  const bubble = meta === null || meta.bubble === null ? null : await readBubble(meta.bubble);
  const local = bubble === null ? [] : await behavior({ kind: "bubble", bubble: bubble.id });
  const line = (l: BehaviorLine): string => `- ${l.text}${l.confidence === "tentative" ? " (tentative)" : ""}`;
  return local.length > 0 ? ["How the user wants agents to act (behavior lines; follow them):", ...local.map(line)].join("\n") : "";
}

export async function composeSystem(conversation: string, parts: SystemParts): Promise<string> {
  const [user, lines] = await Promise.all([readUserPrompt(), behaviorLines(conversation)]);
  return [parts.prompt, user, lines, parts.plugins].filter(part => part.length > 0).join("\n\n");
}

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
  await withStorageLock(`${path}.lock`, async () => {
    const current = await Bun.file(path).text();
    await appendFile(path, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}- ${text}\n`);
  });
  return ok(path);
}

const OldUserBehavior = z.array(z.object({ text: z.string(), quote: z.string().default(""), source: z.string().default(""), at: z.string().default("") }));
type OldRow = z.infer<typeof OldUserBehavior>[number];

const oldBehaviorFile = (): string => join(paths.root, "behavior.json");
const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
const ruleText = (text: string): string => collapse(text).replace(/<!-{2,}/g, "<!-").replace(/-{2,}>/g, "->");
const commentText = (text: string): string => collapse(text).replace(/-{2,}/g, "-");
const promptRules = (prompt: string): Set<string> => new Set(prompt.split("\n")
  .map(line => collapse(line.replace(/<!--[\s\S]*?-->/g, "")))
  .map(line => collapse(line.startsWith("- ") ? line.slice(2) : line)));

const migratedLine = (row: OldRow): string => {
  const source = row.quote.trim().length > 0 ? `"${commentText(row.quote)}"` : commentText(row.source);
  const date = commentText(row.at.slice(0, 10));
  return `- ${ruleText(row.text)} <!-- source: ${source.length > 0 ? source : "unknown"}, ${date.length > 0 ? date : "undated"} -->`;
};

function newLines(rows: readonly OldRow[], prompt: string): string[] {
  const seen = promptRules(prompt), added: string[] = [];
  for (const row of rows) {
    const text = ruleText(row.text);
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    added.push(migratedLine(row));
  }
  return added;
}

async function moveAside(from: string): Promise<void> {
  const backup = `${from}.migrated`;
  await rename(from, await Bun.file(backup).exists() ? `${backup}-${Date.now()}` : backup);
}

async function migrateLocked(from: string): Promise<Result<number>> {
  const file = Bun.file(from);
  if (!await file.exists()) return ok(0);
  const json = parseJson(await file.text());
  const parsed = OldUserBehavior.safeParse(json.ok ? json.data : null);
  if (!parsed.success) return fail(`${from} is not a list of behavior lines; left in place`);
  const path = await ensureUserPrompt();
  const current = await Bun.file(path).text();
  const added = newLines(parsed.data, current);
  if (added.length > 0) await appendFile(path, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`);
  await moveAside(from);
  return ok(added.length);
}

export async function migrateUserBehavior(): Promise<Result<number>> {
  const from = oldBehaviorFile();
  if (!await Bun.file(from).exists()) return ok(0);
  try {
    return await withStorageLock(`${paths.systemPrompt}.lock`, () => migrateLocked(from));
  } catch (error) {
    return fail(`could not move ${from} into ${paths.systemPrompt}: ${errorMessage(error)}`);
  }
}

export async function prepareUserPrompt(): Promise<string[]> {
  await ensureUserPrompt();
  const migrated = await migrateUserBehavior();
  return migrated.ok ? [] : [migrated.error];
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

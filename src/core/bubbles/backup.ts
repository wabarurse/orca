import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, fail, ok, paths, type Result } from "../../config";
import { freshBackup } from "../sync/backup";

type Move = { from: string; to: string };

async function moveAll(moves: readonly Move[]): Promise<void> {
  const done: Move[] = [];
  try { for (const move of moves) { await rename(move.from, move.to); done.push(move); } }
  catch (error) {
    for (const move of done.reverse()) await rename(move.to, move.from);
    throw error;
  }
}

export async function setBubbleAside(id: string, pluginData: "move" | "stay"): Promise<Result<string>> {
  const root = paths.bubble(id);
  try {
    const target = await freshBackup("bubbles", id);
    if (pluginData === "move") await rename(root, target);
    else {
      const names = (await readdir(root)).filter(name => name !== "data" && name !== "bubble.json");
      await mkdir(target, { mode: 0o700 });
      await moveAll([...names, "bubble.json"].map(name => ({ from: join(root, name), to: join(target, name) })));
    }
    await rm(join(target, "deleting"), { force: true });
    return ok(target);
  } catch (error) { return fail(`${id} was not removed, because its copy could not be saved: ${errorMessage(error)}`); }
}

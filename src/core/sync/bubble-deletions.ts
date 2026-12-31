import { join } from "node:path";
import { z } from "zod";
import { withStorageLock } from "../lock";
import { SCOPE } from "./items";
import { readParsed, syncDir, syncLock, writeJson } from "./transport";

const DeletionsFile = z.record(z.string().regex(SCOPE), z.object({ name: z.string() }));
type Deletions = z.infer<typeof DeletionsFile>;
const file = (): string => join(syncDir(), "bubble-deletions.json");

export const pendingBubbleDeletions = async (): Promise<Deletions> => await readParsed(file(), DeletionsFile) ?? {};

async function change(edit: (deletions: Deletions) => void): Promise<void> {
  await withStorageLock(syncLock("bubble-deletions"), async () => {
    const deletions = await pendingBubbleDeletions();
    edit(deletions);
    await writeJson(file(), deletions);
  });
}

export const recordBubbleDeletion = (id: string, name: string): Promise<void> => change(deletions => { deletions[id] = { name }; });
export const forgetBubbleDeletion = (id: string): Promise<void> => change(deletions => { delete deletions[id]; });

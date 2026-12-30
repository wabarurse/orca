import { listConversations } from "../conversations";
import { memoryNodes } from "./nodes";
import { pageIndex } from "./notebook";
import { isMisc, markMerged, type Bubble } from "./store";

type Contents = { id: string; keys: Set<string>; used: boolean };

async function contents(bubble: Bubble, used: boolean): Promise<Contents> {
  const pages = await pageIndex(bubble.id);
  const entries = (await memoryNodes(bubble.id)).flatMap(node => node.entries.map(e => JSON.stringify([node.id, e.at, e.author, e.text.replace(/\bpage-[a-f0-9]{8}\b/g, "page")])));
  return { id: bubble.id, keys: new Set([...entries, ...(pages.ok ? pages.data.map(page => page.id) : [`unreadable notebook of ${bubble.id}`])]), used };
}

function targetOf(source: Contents, all: readonly Contents[]): string | null {
  if (source.keys.size === 0) return null;
  return all.find(other => other.id !== source.id && [...source.keys].every(key => other.keys.has(key)) && (other.used || other.keys.size > source.keys.size))?.id ?? null;
}

export async function recogniseMerged(bubbles: readonly Bubble[]): Promise<Bubble[]> {
  const used = new Set((await listConversations()).map(c => c.bubble));
  const candidates = await Promise.all(bubbles.map(async b => b.mergedInto === null && !used.has(b.id) && !await isMisc(b.id)));
  if (!candidates.includes(true)) return [...bubbles];
  const all = await Promise.all(bubbles.map(b => contents(b, used.has(b.id))));
  return Promise.all(bubbles.map(async (bubble, i) => {
    const own = all[i], into = candidates[i] === true && own !== undefined ? targetOf(own, all) : null;
    if (into === null) return bubble;
    const marked = await markMerged(bubble.id, into);
    return marked.ok ? marked.data : bubble;
  }));
}

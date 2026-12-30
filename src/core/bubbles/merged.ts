import { stat } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../../config";
import type { Conversation } from "../conversations";
import { memoryNodes, version } from "./nodes";
import { pageIndex } from "./notebook";
import { isMisc, markMerged, type Bubble } from "./store";

type Contents = { id: string; stamp: string; keys: Set<string> };

const read = new Map<string, Contents>();
let settled = "";

async function stampOf(bubble: string): Promise<string> {
  const index = await stat(join(paths.bubble(bubble), "notebook", "index.json")).catch(() => null);
  return `${paths.bubble(bubble)} ${await version(bubble)} ${index === null ? "" : `${index.mtimeMs} ${index.size}`}`;
}

async function contents(id: string, stamp: string): Promise<Contents> {
  const cached = read.get(id);
  if (cached !== undefined && cached.stamp === stamp) return cached;
  const pages = await pageIndex(id);
  const entries = (await memoryNodes(id)).flatMap(node => node.entries.map(e => JSON.stringify([node.id, e.at, e.author, e.text.replace(/\bpage-[a-f0-9]{8}\b/g, "page")])));
  const found = { id, stamp, keys: new Set([...entries, ...(pages.ok ? pages.data.map(page => page.id) : [`unreadable notebook of ${id}`])]) };
  read.set(id, found);
  return found;
}

function targetOf(source: Contents, all: readonly Contents[], used: ReadonlySet<string | null>): string | null {
  if (source.keys.size === 0) return null;
  return all.find(other => other.id !== source.id && [...source.keys].every(key => other.keys.has(key)) && (used.has(other.id) || other.keys.size > source.keys.size))?.id ?? null;
}

export async function recogniseMerged(bubbles: readonly Bubble[], chats: readonly Conversation[]): Promise<Bubble[]> {
  const used = new Set(chats.map(c => c.bubble));
  const stamps = await Promise.all(bubbles.map(b => stampOf(b.id)));
  const state = JSON.stringify(bubbles.map((b, i) => [stamps[i], b.mergedInto, used.has(b.id)]));
  if (state === settled) return [...bubbles];
  const all = await Promise.all(bubbles.map((b, i) => contents(b.id, stamps[i] ?? "")));
  const next = await Promise.all(bubbles.map(async (bubble, i) => {
    const own = all[i], marked = bubbles.some(b => b.id === bubble.mergedInto);
    if (own === undefined || marked || used.has(bubble.id) || await isMisc(bubble.id)) return bubble;
    const into = targetOf(own, all, used), saved = into === null ? null : await markMerged(bubble.id, into);
    return saved !== null && saved.ok ? saved.data : bubble;
  }));
  settled = state;
  return next;
}

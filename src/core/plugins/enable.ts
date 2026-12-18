import { loadConfig, type Config } from "../../config";
import { readBubble, type Bubble } from "../bubbles";
import { readConversation } from "../conversations";

export function enabledFrom(config: Pick<Config, "plugins">, bubble: Pick<Bubble, "plugins"> | null): string[] {
  const on = new Set(config.plugins);
  for (const name of bubble?.plugins.on ?? []) on.add(name);
  for (const name of bubble?.plugins.off ?? []) on.delete(name);
  return [...on].sort();
}

export async function enabledNames(conversation: string): Promise<string[]> {
  const config = await loadConfig();
  const bubbleId = (await readConversation(conversation))?.bubble ?? null;
  return enabledFrom(config, bubbleId === null ? null : await readBubble(bubbleId));
}

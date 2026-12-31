import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, paths, type Config } from "../../config";
import { readBubble, type Bubble } from "../bubbles";
import { readConversation } from "../conversations";
import { deletedPlugins } from "../sync/plugin-state";
import { repoPluginsDir } from "./loader";

export function enabledFrom(config: Pick<Config, "plugins">, bubble: Pick<Bubble, "plugins"> | null): string[] {
  const on = new Set(config.plugins);
  for (const name of bubble?.plugins.on ?? []) on.add(name);
  for (const name of bubble?.plugins.off ?? []) on.delete(name);
  return [...on].sort();
}

export async function enabledNames(conversation: string): Promise<string[]> {
  const config = await loadConfig(), chat = await readConversation(conversation), bubble = chat?.bubble ?? null;
  const roots = [paths.plugins, ...(chat === null ? [] : [repoPluginsDir(chat.directory)])];
  const deleted = (await deletedPlugins()).filter(name => !roots.some(root => existsSync(join(root, name))));
  return enabledFrom(config, bubble === null ? null : await readBubble(bubble)).filter(name => !deleted.includes(name));
}

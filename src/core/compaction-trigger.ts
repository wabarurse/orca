import { loadCompactionConfig, ok, type CompactionOverride, type Result } from "../config";
import { selectedAccount } from "./settings";

export async function compactionTrigger(model: string): Promise<Result<number | null>> {
  const overrides = await loadCompactionConfig();
  if (!overrides.ok) return overrides;
  const account = await selectedAccount(model);
  return ok(triggerOf(overrides.data, model, `${account.provider}:${account.profile}`));
}

export function triggerOf(overrides: CompactionOverride[], model: string, account: string): number | null {
  const scoped = overrides.find(entry => entry.model === model && entry.account === account);
  if (scoped !== undefined) return scoped.trigger;
  const plain = overrides.find(entry => entry.model === model && entry.account === null);
  return plain?.trigger ?? null;
}

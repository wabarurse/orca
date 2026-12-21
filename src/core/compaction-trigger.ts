import { TRIGGER_FRACTION } from "./loop/rolling";
import { loadCompactionConfig, type CompactionOverride } from "../config";
import { selectedAccount } from "./settings";

export async function compactionTrigger(model: string): Promise<number> {
  const parsed = await loadCompactionConfig();
  if (!parsed.ok) { console.error(parsed.error); return TRIGGER_FRACTION; }
  const account = await selectedAccount(model);
  return triggerOf(parsed.data, model, `${account.provider}:${account.profile}`) ?? TRIGGER_FRACTION;
}

export function triggerOf(overrides: CompactionOverride[], model: string, account: string): number | null {
  const scoped = overrides.find(entry => entry.model === model && entry.account === account);
  if (scoped !== undefined) return scoped.trigger;
  const plain = overrides.find(entry => entry.model === model && entry.account === null);
  return plain?.trigger ?? null;
}
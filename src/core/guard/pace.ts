import { errorMessage, fail, type Result } from "../../config";
import { wasRefused } from "../runner/refusal";

export type Clock = { sleep: (ms: number) => Promise<void>; now: () => number };
export const realClock: Clock = { sleep: ms => Bun.sleep(ms), now: Date.now };

const REFUSED_FOR_MS = 120_000, REFUSED_EVERY_MS = 5000;
const AT_ONCE = 10, EACH_MS = 3000;

export function pacer(clock: Pick<Clock, "sleep">): () => Promise<void> {
  let starts = 0;
  return async () => {
    const wait = Math.max(0, ++starts - AT_ONCE) * EACH_MS;
    if (wait > 0) await clock.sleep(wait);
  };
}

export async function outlastRefusal<T>(start: () => Promise<Result<T>>, clock: Clock, until = clock.now() + REFUSED_FOR_MS): Promise<Result<T>> {
  for (;;) {
    const started = await start().catch((error: unknown) => fail(errorMessage(error)));
    if (started.ok || !wasRefused(started.error) || clock.now() >= until) return started;
    await clock.sleep(REFUSED_EVERY_MS);
  }
}

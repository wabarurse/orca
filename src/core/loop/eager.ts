import type { ToolCall } from "../types";

type Started<R> = { key: string; call: ToolCall; controller: AbortController; result: Promise<R>; settled: boolean };

export type EagerSetup<R> = {
  parallel: (call: ToolCall) => boolean;
  limit: number;
  signal: AbortSignal;
  start: (call: ToolCall, signal: AbortSignal) => Promise<R>;
  dropped: (call: ToolCall) => void;
};

export type EagerTools<R> = {
  offer: (call: ToolCall) => void;
  restart: () => void;
  take: (call: ToolCall) => Promise<R> | null;
  discard: () => Promise<void>;
};

const keyOf = (call: ToolCall): string => `${call.name}\n${JSON.stringify(call.input)}`;

export function eagerTools<R>(setup: EagerSetup<R>): EagerTools<R> {
  const started = new Map<string, Started<R>>();
  const stopping: Started<R>[] = [];
  let closed = false;

  const running = (): number => [...started.values()].filter(entry => !entry.settled).length;

  const stop = (entry: Started<R>): void => {
    started.delete(entry.call.id);
    entry.controller.abort(new Error("discarded: the model call that asked for it did not complete"));
    if (!entry.settled) setup.dropped(entry.call);
    stopping.push(entry);
  };

  return {
    offer(call) {
      if (closed || setup.limit <= 1 || setup.signal.aborted || started.has(call.id)) return;
      if (!setup.parallel(call)) { closed = true; return; }
      if (running() >= setup.limit) return;
      const controller = new AbortController();
      const result = setup.start(call, AbortSignal.any([setup.signal, controller.signal]));
      const entry: Started<R> = { key: keyOf(call), call, controller, result, settled: false };
      result.then(() => { entry.settled = true; }, () => { entry.settled = true; });
      started.set(call.id, entry);
    },
    restart() {
      for (const entry of [...started.values()]) stop(entry);
      closed = false;
    },
    take(call) {
      const entry = started.get(call.id);
      if (entry === undefined) return null;
      if (entry.key !== keyOf(call)) { stop(entry); return null; }
      started.delete(call.id);
      return entry.result;
    },
    async discard() {
      for (const entry of [...started.values()]) stop(entry);
      closed = false;
      const pending = stopping.splice(0);
      await Promise.allSettled(pending.map(entry => entry.result));
    },
  };
}

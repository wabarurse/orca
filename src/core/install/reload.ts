import { join } from "node:path";
import { BUILD_ID, errorMessage, fail, paths, type Result } from "../../config";
import { listConversations } from "../conversations";
import { daemonPid, readStatus, request } from "../daemon/channel";
import { ensureDaemon } from "../daemon/client";
import { CHAIN_ENV } from "../runner/chain";
import { wasRefused } from "../runner/refusal";
import { pidAlive, tryStorageLock } from "../lock";

export type ReloadOptions = {
  build: string;
  conversations: () => Promise<string[]>;
  start: (conversation: string) => Promise<Result<number>>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  waitMs: number;
  startWaitMs: number;
  write: (message: string) => void;
};

const defaults = (): ReloadOptions => ({
  build: BUILD_ID,
  conversations: async () => (await listConversations()).map(c => c.id),
  start: conversation => ensureDaemon(conversation, null),
  sleep: ms => Bun.sleep(ms),
  now: Date.now,
  waitMs: 12 * 60 * 60 * 1000,
  startWaitMs: 10_000,
  write: message => { process.stdout.write(`${message}\n`); },
});

export async function reloadRunningDaemons(options: Partial<ReloadOptions> = {}): Promise<void> {
  const o = { ...defaults(), ...options };
  Reflect.deleteProperty(process.env, CHAIN_ENV);
  const lock = join(paths.runtime, "update-lock");
  let release = await tryStorageLock(lock, null);
  if (release === null) o.write("another update handoff is running; queued behind it");
  while (release === null) { await o.sleep(1000); release = await tryStorageLock(lock, null); }
  const pace = pacer(o);
  try {
    await Promise.all((await o.conversations()).map(async conversation => {
      const failure = await reloadOne(conversation, o, pace);
      if (failure !== null) o.write(`${conversation}: update not applied: ${failure}`);
    }));
    o.write("update handoffs finished. Running workers finish on their loaded builds; newly started agents use the installed binary. Reopen open TUIs to update the interface.");
  } finally { await release(); }
}

const REFUSED_FOR_MS = 120_000, REFUSED_EVERY_MS = 5000;
const AT_ONCE = 10, EACH_MS = 3000;

function pacer(o: ReloadOptions): () => Promise<void> {
  let restarts = 0;
  return async () => {
    const wait = Math.max(0, ++restarts - AT_ONCE) * EACH_MS;
    if (wait > 0) await o.sleep(wait);
  };
}

async function startAgain(conversation: string, o: ReloadOptions): Promise<Result<number>> {
  const deadline = o.now() + REFUSED_FOR_MS;
  for (;;) {
    const started = await o.start(conversation).catch((error: unknown) => fail(errorMessage(error)));
    if (started.ok || !wasRefused(started.error) || o.now() >= deadline) return started;
    await o.sleep(REFUSED_EVERY_MS);
  }
}

async function reloadOne(conversation: string, o: ReloadOptions, pace: () => Promise<void>): Promise<string | null> {
  const pid = await daemonPid(conversation);
  const old = await readStatus(conversation);
  if (pid === null || old === null || old.state === "stopped" || old.build === o.build) return null;
  o.write(`${conversation}: ${old.build} → ${o.build}; waiting for the current turn to finish`);
  await pace();
  await request(conversation, "stop");
  const deadline = o.now() + o.waitMs;
  while (pidAlive(pid)) {
    if (o.now() >= deadline) return "still running after the update wait; no process was killed. Run orca pull again after it finishes";
    await o.sleep(250);
  }
  if (await daemonPid(conversation) === null) {
    const started = await startAgain(conversation, o);
    if (!started.ok) return `its daemon stopped and did not start again: ${started.error}. Open the chat or run orca pull again to start it`;
  }
  const startedBy = o.now() + o.startWaitMs;
  let running = await readStatus(conversation);
  while ((running === null || running.state === "stopped" || running.run === old.run) && o.now() < startedBy) { await o.sleep(100); running = await readStatus(conversation); }
  if (running === null || running.state === "stopped" || running.build !== o.build) return `replacement build not confirmed (${running?.build ?? "not running"}); run orca pull again to retry`;
  o.write(`${conversation}: running ${running.build}; conversation and queued input retained`);
  return null;
}

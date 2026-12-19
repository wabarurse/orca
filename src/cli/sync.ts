import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig, paths, type Result } from "../config";
import { findBubble, joinBubble, listBubbles, removeUnusedBubble, setBubbleDirectory } from "../core/bubbles";
import { readConversation } from "../core/conversations";
import { builtinPlugins, pluginHash } from "../core/plugins";
import {
  cloneStaged, deleteEverywhere, describeCounts, logout, markInstalled, readSettings, saveSettings, scopesWithLocalChanges, serverProblem, setup, syncAll, type PendingPlugin, type ScopeResult, type Settings, type SyncReport,
} from "../core/sync/client";
import { deviceName, PLUGIN, SCOPE, USER_SCOPE } from "../core/sync/items";
import { installStaged } from "./plugin";

type Out = (text: string) => void;
const misuse = (err: Out, reason: string, usage: string): number => { err(`orca: ${reason}\nusage: ${usage}\n`); return 2; };
type Ask = (question: string) => Promise<boolean>;

export const SYNC_USAGE = `orca sync [--yes]                     push and pull every bubble with the sync server; lists only bubbles that changed
  orca sync setup [url] | logout       connect this device to your sync server (asks for the URL if not given) or forget its token
  orca sync off|on <bubble|user>       stop or resume syncing one bubble (user = your system prompt)
  orca sync plugins off|on <name>      stop or resume syncing one plugin's code`;

const formatBytes = (n: number): string => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`;

const result = (r: ScopeResult): string => {
  const up = Object.keys(r.pushed).length > 0, down = Object.keys(r.pulled).length > 0;
  switch (r.outcome) {
    case "removed": return "removed (deleted everywhere)";
    case "kept": return "deleted elsewhere, kept";
    case "failed": return "failed";
    case "unchanged": return "unchanged";
    case "synced": return up && down ? "pushed + pulled" : up ? "pushed" : "pulled";
  }
};

async function toggle(list: "off" | "pluginsOff", state: string, name: string, out: Out, err: Out): Promise<number> {
  const settings = await readSettings();
  if (settings === null) { out("sync is not set up on this device: orca sync setup <url>\n"); return 1; }
  let id = name;
  if (list === "off" && name !== USER_SCOPE) {
    const found = await findBubble(name);
    if (!found.ok && !SCOPE.test(name)) { out(`${found.error}\n`); return 1; }
    id = found.ok ? found.data.id : name;
  }
  if (list === "pluginsOff" && !PLUGIN.test(name)) return misuse(err, `invalid plugin name ${name}`, "orca sync plugins off|on <name>");
  const rest = settings[list].filter(entry => entry !== id);
  await saveSettings({ ...settings, [list]: state === "off" ? [...rest, id] : rest });
  out(`${state === "off" ? "no longer syncing" : "syncing"} ${name}\n`);
  return 0;
}

async function consent(pending: readonly PendingPlugin[], yes: boolean, out: Out, ask: Ask, interactive: boolean): Promise<number | null> {
  const approved = (await loadConfig()).approved, needs: PendingPlugin[] = [];
  for (const p of pending) if (p.repos.length > 0 || !approved.includes(`${p.name}@${await pluginHash(p.folder)}`)) needs.push(p);
  if (needs.length === 0) return null;
  for (const p of needs) {
    out(`${p.name}@${p.hash} (from ${p.from}) would be installed and run with your permissions\n`);
    for (const repo of p.repos) out(`  repository ${repo.url} @ ${repo.commit} into ${repo.path}\n`);
  }
  if (yes) return null;
  if (!interactive) { out("Approval needed for the plugins above; nothing was fetched. Use --yes to approve.\n"); return 3; }
  if (await ask(`Fetch the listed repositories and install ${needs.map(p => p.name).join(", ")}?`)) return null;
  out("Cancelled; nothing was fetched.\n");
  return 1;
}

const SETUP_USAGE = "orca sync setup [url]";

async function setUp(given: string | undefined, out: Out, err: Out, interactive: boolean): Promise<number> {
  const url = (given ?? (interactive ? prompt("sync server URL (e.g. https://orca.<tailnet>.ts.net):") ?? "" : "")).trim();
  if (url === "") return misuse(err, "orca sync setup needs the server URL", SETUP_USAGE);
  const problem = serverProblem(url);
  if (problem !== null) return misuse(err, problem, SETUP_USAGE);
  const done = await setup(url, deviceName(hostname()));
  if (!done.ok) { out(`setup failed: ${done.error.message}\n`); return 1; }
  const { settings, registered } = done.data;
  out(registered ? `registered this device as ${settings.name} (${settings.device}) on ${settings.server}; token saved in ${join(paths.root, "sync.json")}\n`
    : `already set up as ${settings.name} (${settings.device}) on ${settings.server}\n`);
  out("next: orca sync\n");
  return 0;
}

function showScopes(report: SyncReport, out: Out): ScopeResult[] {
  const shown = report.scopes.filter(r => r.outcome !== "unchanged");
  if (shown.length === 0) out("everything is up to date\n");
  for (const r of shown) {
    const moved = [Object.keys(r.pushed).length > 0 ? `↑ ${describeCounts(r.pushed)}` : "", Object.keys(r.pulled).length > 0 ? `↓ ${describeCounts(r.pulled)}` : ""].filter(s => s !== "").join(" · ");
    out(`${r.name.padEnd(20)} ${result(r).padEnd(16)} ${r.error ?? moved}\n`);
  }
  for (const warning of [...report.scopes.flatMap(r => r.warnings), ...report.warnings]) out(`warning: ${warning}\n`);
  if (report.uploaded.length > 0) out(`plugins uploaded: ${report.uploaded.join(", ")}\n`);
  return shown;
}

async function showPending(shown: readonly ScopeResult[], pending: readonly PendingPlugin[], out: Out): Promise<void> {
  const bubbles = await listBubbles();
  for (const b of bubbles.filter(b => b.directory === null && shown.some(r => r.scope === b.id))) out(`${b.name} has no folder on this device: run orca bubble join ${b.id} from its folder\n`);
  const missing = bubbles.flatMap(b => b.plugins.on.filter(name => !existsSync(join(paths.plugins, name)) && !builtinPlugins().some(p => p.name === name) && !pending.some(p => p.name === name)).map(name => `${name} (on in ${b.name})`));
  if (missing.length > 0) out(`switched on but not installed here: ${missing.join(", ")}\n`);
  for (const p of pending) {
    const where = bubbles.filter(b => b.plugins.on.includes(p.name)).map(b => b.name);
    out(`${p.name.padEnd(20)} ${formatBytes(p.size).padStart(9)} ${p.isNew ? `new${where.length > 0 ? `, switched on in ${where.join(", ")}` : ""}` : `changed → ${p.hash.slice(0, 8)}`} (from ${p.from})\n`);
  }
}

export async function installPending(pending: readonly PendingPlugin[], yes: boolean, out: Out, ask: Ask, interactive: boolean): Promise<number> {
  const declined = await consent(pending, yes, out, ask, interactive);
  if (declined !== null) return declined;
  for (const p of pending.filter(plugin => plugin.repos.length > 0)) {
    out(`${p.name}: fetching ${p.repos.length} pinned repo${p.repos.length === 1 ? "" : "s"} into the staging folder (nothing runs yet)\n`);
    const cloned = await cloneStaged(p);
    if (!cloned.ok) { out(`${p.name}: ${cloned.error}; not installed\n`); return 1; }
    out(`${p.name}: fetched ${cloned.data.map(r => `${r.url} @ ${r.commit.slice(0, 12)}`).join(", ")}\n`);
  }
  const from = [...new Set(pending.map(p => p.from))].join(", ");
  const installed = await installStaged([...pending], from, true, out, ask, interactive);
  if (installed !== 0) return installed;
  for (const p of pending) await markInstalled(p);
  out(`installed ${pending.map(p => p.name).join(", ")}; run orca reload in a running chat to load them\n`);
  return 0;
}

async function toggles(args: string[], out: Out, err: Out): Promise<number | null> {
  const [action, first, second] = args;
  if ((action === "off" || action === "on") && first !== undefined && second === undefined) return toggle("off", action, first, out, err);
  if (action === "plugins" && (first === "off" || first === "on") && second !== undefined) return toggle("pluginsOff", first, second, out, err);
  return null;
}

async function admin(args: string[], out: Out, err: Out, interactive: boolean): Promise<number | null> {
  const [action, first] = args;
  if (action === "setup") return args.length > 2 ? misuse(err, "sync setup takes one URL", SETUP_USAGE) : setUp(first, out, err, interactive);
  if (action === "login") return misuse(err, "orca sync login was replaced by orca sync setup (no pairing code needed)", SETUP_USAGE);
  if (action === "logout") { out(await logout() ? "token removed from this device; revoke it on the server with: bun server/main.ts device revoke <name>\n" : "not logged in\n"); return 0; }
  const toggled = await toggles(args, out, err);
  if (toggled !== null) return toggled;
  if (action !== undefined && (action !== "--yes" || args.length > 1)) return misuse(err, `unknown sync arguments: ${args.join(" ")}`, SYNC_USAGE);
  return null;
}

async function unreachable(settings: Settings, out: Out): Promise<number> {
  const waiting = await scopesWithLocalChanges(settings);
  out(`server unreachable: ${waiting.length} bubble${waiting.length === 1 ? " has" : "s have"} local changes, will push next sync\n`);
  return 1;
}

export async function runSync(args: string[], out: Out, err: Out, ask: Ask, interactive: boolean): Promise<number> {
  const handled = await admin(args, out, err, interactive);
  if (handled !== null) return handled;
  const settings = await readSettings();
  if (settings === null) { out("sync is not set up on this device: orca sync setup <url>\n"); return 1; }
  const report = await syncAll(settings, 120_000);
  if (!report.ok && report.error.kind === "unreachable") return unreachable(settings, out);
  if (!report.ok) { out(`sync failed: ${report.error.message}\n`); return 1; }
  const shown = showScopes(report.data, out);
  await showPending(shown, report.data.plugins, out);
  if (report.data.plugins.length === 0) return report.data.scopes.some(r => r.outcome === "failed") ? 1 : 0;
  return installPending(report.data.plugins, args.includes("--yes"), out, ask, interactive);
}

export const syncsBubble = (args: string[]): boolean => (args[0] === "remove" || args[0] === "join") && !args.includes("--dir");

const stop = (error: string): number => { process.stderr.write(`orca: ${error}\n`); return 1; };

async function removeBubble(args: string[], out: Out, err: Out): Promise<number> {
  const which = args[1], everywhere = args[2] === "--everywhere";
  if (which === undefined || args.length !== (everywhere ? 3 : 2)) return misuse(err, "bubble remove needs one bubble and optionally --everywhere", "orca bubble remove <name|id> [--everywhere]");
  const found = await findBubble(which);
  if (!found.ok && !(everywhere && SCOPE.test(which))) return stop(found.error);
  if (found.ok) {
    const removed = await removeUnusedBubble(found.data.id);
    if (!removed.ok) return stop(removed.error);
    out(`removed ${removed.data.name} (${removed.data.id}) from this device\n`);
  }
  if (!everywhere) return 0;
  const id = found.ok ? found.data.id : which, remote = await deleteEverywhere(id);
  if (!remote.ok) return stop(`${remote.error.message}; retry with: orca bubble remove ${id} --everywhere`);
  out(`deleted ${id} on the sync server; other devices remove it at their next sync\n`);
  return 0;
}

async function joinBubbleHere(args: string[], out: Out, err: Out, conversation: () => Promise<Result<string>>): Promise<number> {
  const which = args[1];
  const extra = args.slice(2).filter((a, n, rest) => a !== "--conversation" && rest[n - 1] !== "--conversation");
  if (which === undefined || which.startsWith("--") || extra.length > 0) return misuse(err, "bubble join needs one bubble (and optionally --conversation <id>)", "orca bubble join <name|id> [--conversation id]");
  const found = await findBubble(which);
  if (!found.ok) return stop(found.error);
  const picked = await conversation();
  if (!picked.ok) return stop(picked.error);
  const joined = await joinBubble(picked.data, found.data.id);
  if (!joined.ok) return stop(joined.error);
  const chat = await readConversation(picked.data);
  if (found.data.directory === null && chat !== null) await setBubbleDirectory(found.data.id, chat.directory);
  out(`${picked.data} joined ${found.data.name} (${found.data.id})\n`);
  return 0;
}

export const runBubbleSync = (args: string[], out: Out, err: Out, conversation: () => Promise<Result<string>>): Promise<number> => args[0] === "remove" ? removeBubble(args, out, err) : joinBubbleHere(args, out, err, conversation);

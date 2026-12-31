import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig, paths, type Result } from "../config";
import { findBubble, joinBubble, listBubbles, setBubbleDirectory } from "../core/bubbles";
import { readConversation } from "../core/conversations";
import { builtinPlugins, pluginHash } from "../core/plugins";
import {
  addConnectedApp, cloneStaged, connectedApps, deletedPlugins, LOCK_WAIT_MS, logout, markInstalled, readSettings, recordedRemovals, removeBubbleHere, resumeBubble, revokeConnectedApp, saveSettings,
  scopesWithLocalChanges, serverProblem, setup, syncAll, syncSwitched, type PendingPlugin, type Progress, type ScopeResult, type Settings, type SyncReport,
} from "../core/sync/client";
import { backupDir } from "../core/sync/backup";
import { deviceName, PLUGIN, SCOPE, USER_SCOPE } from "../core/sync/items";
import { installStaged } from "./plugin";
import { formatBytes, syncView, type Screen, type SyncView } from "./sync-progress";

type Out = (text: string) => void;
const misuse = (err: Out, reason: string, usage: string): number => { err(`orca: ${reason}\nusage: ${usage}\n`); return 2; };
type Ask = (question: string) => Promise<boolean>;

export const SYNC_USAGE = `orca sync [--yes]                     push and pull every bubble and plugin with the sync server, deletions too (a copy of what goes stays in sync/backups);
                                       asks only before it installs plugin code from another device (--yes: approve it)
  orca sync setup [url] | logout       connect this device to your sync server (asks for the URL if not given) or forget its token
  orca sync setup <url> --move         the same server moved to a new address: keep this device's token
  orca sync off|on <bubble|user>       stop or resume syncing one bubble (user = your system prompt)
  orca sync plugins off|on <name>      stop or resume syncing one plugin's code
  orca sync apps [revoke <id>]         list the apps (Claude, ChatGPT, Gemini) connected to your bubbles through the server, or cut one off
  orca sync apps add <name> <redirect-uri>  make a client id and secret for an app that asks for them (Gemini)`;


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
  if (list === "pluginsOff") await syncSwitched(id);
  else if (state === "on") await resumeBubble(id);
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

const SETUP_USAGE = "orca sync setup [url] [--move]";

async function setUp(given: string | undefined, move: boolean, out: Out, err: Out, interactive: boolean): Promise<number> {
  const url = (given ?? (interactive ? prompt("sync server URL (e.g. https://orca.<tailnet>.ts.net):") ?? "" : "")).trim();
  if (url === "") return misuse(err, "orca sync setup needs the server URL", SETUP_USAGE);
  const problem = serverProblem(url);
  if (problem !== null) return misuse(err, problem, SETUP_USAGE);
  const done = await setup(url, deviceName(hostname()), move);
  if (!done.ok) { out(`setup failed: ${done.error.message}\n`); return 1; }
  const { settings, registered } = done.data;
  out(registered ? `registered this device as ${settings.name} (${settings.device}) on ${settings.server}; token saved in ${join(paths.root, "sync.json")}\n`
    : `already set up as ${settings.name} (${settings.device}) on ${settings.server}\n`);
  out("next: orca sync\n");
  return 0;
}

function showScopes(report: SyncReport, out: Out): ScopeResult[] {
  const shown = report.scopes.filter(r => r.outcome !== "unchanged");
  if (shown.length + report.deleted.length + report.removed.length === 0) out("everything is up to date\n");
  for (const warning of [...report.scopes.flatMap(r => r.warnings), ...report.warnings]) out(`warning: ${warning}\n`);
  if (report.uploaded.length > 0) out(`plugins uploaded: ${report.uploaded.join(", ")}\n`);
  if (report.deleted.length > 0) out(`plugins deleted on the server: ${report.deleted.join(", ")}\n`);
  if (report.removed.length > 0) out(`plugins deleted on another device, removed here: ${report.removed.map(r => r.name).join(", ")} (copies in ${join(backupDir(), "plugins")}; orca reload unloads them from a running chat)\n`);
  return shown;
}

async function showPending(shown: readonly ScopeResult[], pending: readonly PendingPlugin[], out: Out): Promise<void> {
  const bubbles = await listBubbles(), deleted = await deletedPlugins();
  for (const b of bubbles.filter(b => b.directory === null && shown.some(r => r.scope === b.id))) out(`${b.name} has no folder on this device: run orca bubble join ${b.id} from its folder\n`);
  const missing = bubbles.flatMap(b => b.plugins.on.filter(name => !deleted.includes(name) && !existsSync(join(paths.plugins, name)) && !builtinPlugins().some(p => p.name === name) && !pending.some(p => p.name === name)).map(name => `${name} (on in ${b.name})`));
  if (missing.length > 0) out(`switched on but not installed here: ${missing.join(", ")}\n`);
  for (const p of pending) {
    const where = bubbles.filter(b => b.plugins.on.includes(p.name)).map(b => b.name);
    out(`${p.name.padEnd(20)} ${formatBytes(p.size).padStart(9)} ${p.isNew ? `new${where.length > 0 ? `, switched on in ${where.join(", ")}` : ""}` : `changed → ${p.hash.slice(0, 8)}`} (from ${p.from})\n`);
  }
}

export async function installPending(pending: readonly PendingPlugin[], yes: boolean, out: Out, ask: Ask, interactive: boolean, progress: Progress): Promise<number> {
  const declined = await consent(pending, yes, out, ask, interactive);
  if (declined !== null) return declined;
  for (const p of pending.filter(plugin => plugin.repos.length > 0)) {
    out(`${p.name}: fetching ${p.repos.length} pinned repo${p.repos.length === 1 ? "" : "s"} into the staging folder (nothing runs yet)\n`);
    const cloned = await cloneStaged(p, progress);
    if (!cloned.ok) { out(`${p.name}: ${cloned.error}; not installed\n`); return 1; }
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

const APPS_USAGE = "orca sync apps [revoke <id> | add <name> <redirect-uri>]";
const when = (iso: string | null): string => iso === null ? "never" : iso.slice(0, 16).replace("T", " ");

async function appsAdd(settings: Settings, name: string, redirect: string, out: Out): Promise<number> {
  const made = await addConnectedApp(settings, name, redirect);
  if (!made.ok) { out(`adding the app failed: ${made.error.message}\n`); return 1; }
  out(`server url:     ${made.data.url ?? "https://<your bubbles domain>/mcp"}\nclient id:      ${made.data.id}\nclient secret:  ${made.data.secret}\n(the secret is shown only now; connecting still needs your ok on the tailnet approve page)\n`);
  return 0;
}

async function appsRevoke(settings: Settings, id: string, out: Out): Promise<number> {
  const done = await revokeConnectedApp(settings, id);
  if (!done.ok) { out(`revoke failed: ${done.error.message}\n`); return 1; }
  out(done.data ? `revoked ${id}; it can no longer read or write your bubbles\n` : `no connected app ${id} (orca sync apps lists them)\n`);
  return done.data ? 0 : 1;
}

async function apps(args: string[], out: Out, err: Out): Promise<number> {
  const [, verb, first, second, extra] = args;
  const shape = verb === undefined ? 0 : verb === "revoke" && first !== undefined && second === undefined ? 1 : verb === "add" && second !== undefined && extra === undefined ? 2 : -1;
  if (shape < 0) return misuse(err, `unknown sync apps arguments: ${args.slice(1).join(" ")}`, APPS_USAGE);
  const settings = await readSettings();
  if (settings === null) { out("sync is not set up on this device: orca sync setup <url>\n"); return 1; }
  if (shape === 1) return appsRevoke(settings, first ?? "", out);
  if (shape === 2) return appsAdd(settings, first ?? "", second ?? "", out);
  const listed = await connectedApps(settings);
  if (!listed.ok) { out(`listing apps failed: ${listed.error.message}\n`); return 1; }
  if (listed.data.length === 0) { out("no apps connected\n"); return 0; }
  for (const app of listed.data) out(`${app.id}  ${app.name.padEnd(24)} connected ${when(app.created)}  last used ${when(app.lastUsed)}\n`);
  return 0;
}

async function admin(args: string[], out: Out, err: Out, interactive: boolean): Promise<number | null> {
  const [action] = args;
  if (action === "apps") return apps(args, out, err);
  if (action === "setup") {
    const rest = args.slice(1).filter(arg => arg !== "--move");
    return rest.length > 1 ? misuse(err, "sync setup takes one URL", SETUP_USAGE) : setUp(rest[0], args.includes("--move"), out, err, interactive);
  }
  if (action === "login") return misuse(err, "orca sync login was replaced by orca sync setup (no pairing code needed)", SETUP_USAGE);
  if (action === "logout") { out(await logout() ? "token removed from this device; revoke it on the server with: bun server/main.ts device revoke <name>\n" : "not logged in\n"); return 0; }
  const toggled = await toggles(args, out, err);
  if (toggled !== null) return toggled;
  if (action !== undefined && (action !== "--yes" || args.length > 1)) return misuse(err, `unknown sync arguments: ${args.join(" ")}`, SYNC_USAGE);
  return null;
}

async function unreachable(settings: Settings, message: string, out: Out): Promise<number> {
  const waiting = await scopesWithLocalChanges(settings), deletions = Object.values(await recordedRemovals()).map(d => d.name);
  out(`server unreachable (${message}): ${waiting.length} bubble${waiting.length === 1 ? " has" : "s have"} local changes, will push next sync\n`);
  if (deletions.length > 0) out(`deleted here, still to delete on the server: ${deletions.join(", ")}\n`);
  return 1;
}

export const SYNC_TIMEOUT_MS = 120_000;

async function syncNow(settings: Settings, yes: boolean, view: SyncView, ask: Ask, interactive: boolean): Promise<number> {
  const report = await syncAll(settings, SYNC_TIMEOUT_MS, view.progress, LOCK_WAIT_MS);
  view.idle();
  if (!report.ok && report.error.kind === "unreachable") return unreachable(settings, report.error.message, view.out);
  if (!report.ok) { view.out(`sync failed: ${report.error.message}\n`); return 1; }
  const shown = showScopes(report.data, view.out);
  await showPending(shown, report.data.plugins, view.out);
  if (report.data.plugins.length === 0) return report.data.scopes.some(r => r.outcome === "failed") ? 1 : 0;
  return installPending(report.data.plugins, yes, view.out, ask, interactive, view.progress);
}

export async function runSync(args: string[], out: Out, err: Out, ask: Ask, interactive: boolean, screen: Screen | null): Promise<number> {
  const handled = await admin(args, out, err, interactive);
  if (handled !== null) return handled;
  const settings = await readSettings();
  if (settings === null) { out("sync is not set up on this device: orca sync setup <url>\n"); return 1; }
  const view = syncView(screen ?? { out, err, tty: false, columns: () => 80, now: Date.now });
  const code = await syncNow(settings, args.includes("--yes"), view, ask, interactive);
  view.finish(code !== 0);
  return code;
}

export const syncsBubble = (args: string[]): boolean => (args[0] === "remove" || args[0] === "join") && !args.includes("--dir");

const stop = (error: string): number => { process.stderr.write(`orca: ${error}\n`); return 1; };

async function removeBubble(args: string[], out: Out, err: Out): Promise<number> {
  const [, which, flag] = args;
  if (which === undefined || args.length > 3 || (flag !== undefined && flag !== "--here")) return misuse(err, "bubble remove needs one bubble and optionally --here", "orca bubble remove <name|id> [--here]");
  const found = await findBubble(which);
  if (!found.ok) return stop(found.error);
  const { id, name } = found.data, removed = await removeBubbleHere(found.data, flag === "--here" ? "here" : "synced");
  if (!removed.ok) return stop(removed.error);
  out(`removed ${name} (${id}) from this device; a copy is in ${removed.data.backup}\n`);
  if (removed.data.carried) out("the next sync also deletes it on your other devices, unless chats there still use it\n");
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

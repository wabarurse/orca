#!/usr/bin/env bun
import { existsSync, realpathSync } from "node:fs";
import { BUILD_ID, errorMessage, fail, ok, paths, type Result } from "../config";
import { conversationFor, deleting, listConversations, readConversation } from "../core/conversations";
import { createNamedBubble, removeConversation, renameNamedBubble } from "../core/lifecycle";
import { runDaemon } from "../core/daemon/daemon";
import { runHost } from "../core/host/server";
import { runCliPluginCommand } from "./plugin-commands";
import { ensureDaemon, say, stopDaemon } from "../core/daemon/client";
import { runHeadless } from "../core/headless";
import { agentProcess } from "../core/process/agent";
import { command as coreCommand } from "../core/commands";
import { runCommand } from "./commands";
import { runAsk } from "./ask";
import { runMcp } from "./mcp";
import { runNotebook } from "./notebook";
import { parseToolLock } from "../core/tools/lock";
import { agentGuide, BUBBLE_MERGE_USAGE, BUBBLE_CREATE_USAGE, BUBBLE_RENAME_USAGE, HEADLESS_USAGE, OPEN_USAGE, USAGE } from "./guide";
import { runPlugin } from "./plugin";
import { runSpans } from "./spans";
import { runTraces } from "./traces";
import { HEADLESS_FLAGS, MSG_FLAGS, option, optionList, textArgument, textOrStdin } from "./text-argument";
import { runPrompt } from "./prompt";
import { listBubbles, mergeBubbles, mergedAway, recogniseMerged, renderMerge, setBubbleDirectory } from "../core/bubbles";
import { runBubbleSync, runSync, syncsBubble } from "./sync";
import { terminalScreen } from "./sync-progress";
import { runClean } from "./scripts/clean";
import { pull } from "./scripts/pull";
import { reloadRunningDaemons } from "../core/install";

const out = (text: string): void => { process.stdout.write(text); };

async function ask(question: string): Promise<boolean> {
  process.stdout.write(`${question} [y/N] `);
  for await (const line of console) return /^y(es)?$/i.test(line.trim());
  return false;
}

async function conversationArg(args: string[]): Promise<Result<string>> {
  const given = option(args, "--conversation") ?? process.env.ORCA_CONVERSATION ?? null;
  if (given !== null) {
    if (await readConversation(given) === null) return fail(`no conversation ${given}`);
    return ok(given);
  }
  return ok((await conversationFor(process.cwd())).id);
}

const err = (text: string): void => { process.stderr.write(text); };

function refuse(error: string): number {
  err(`orca: ${error}\n`);
  return 1;
}

async function printBubbles(all: boolean, out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const chats = await listConversations(), bubbles = await recogniseMerged(await listBubbles(), chats);
  const hidden = all ? [] : bubbles.filter(b => mergedAway(b, bubbles, chats));
  for (const b of bubbles.filter(entry => !hidden.includes(entry))) out(`${b.id}  ${b.name.padEnd(20)} ${b.directory ?? "(no home folder)"}${b.mergedInto === null ? "" : `  merged into ${b.mergedInto}`}\n`);
  if (hidden.length > 0) err(`${hidden.length} merged bubble${hidden.length === 1 ? "" : "s"} hidden; orca bubbles --all lists them too\n`);
  return 0;
}

const mergeProblem = (unknown: string[]): string => unknown.length > 0 ? `unknown flag ${unknown.join(", ")} for orca bubble merge` : "bubble merge needs two bubbles: <from> <into>";

function misuse(reason: string, usage: string): number {
  err(`orca: ${reason}\nusage: ${usage}\n`);
  return 2;
}

const stdin = (): Promise<string> => Bun.stdin.text();
const BUBBLE_EXISTS = 3;

async function runPrint(command: string, args: string[]): Promise<number> {
  const wrong = (reason: string): number => misuse(`${command} ${reason}`, HEADLESS_USAGE);
  const prompt = await textOrStdin(args, HEADLESS_FLAGS, "task", "a task", stdin);
  if (!prompt.ok) return wrong(prompt.error);
  const conversation = option(args, "--conversation"), bubble = option(args, "--bubble"), tools = option(args, "--tools"), bundle = option(args, "--bundle");
  if (conversation !== null && bubble !== null) return wrong("--bubble is for a new chat; leave it out with --conversation");
  if (tools !== null && bundle !== null) return wrong("--tools cannot be combined with --bundle");
  const lock = tools === null ? ok(null) : parseToolLock(tools);
  if (!lock.ok) return wrong(`--tools: ${lock.error}`);
  return runHeadless({ prompt: prompt.data, json: args.includes("--json"), model: option(args, "--model"), cwd: option(args, "--cwd") ?? process.cwd(),
    conversation, bundle: bundle ?? "orchestrator", yes: args.includes("--yes"), bubble, images: optionList(args, "--image"), effort: option(args, "--effort"), lock: lock.data, out, resolve: null });
}

async function runBubbleCreate(args: string[]): Promise<number> {
  const [name] = args;
  if (name === undefined || args.length !== 1) return misuse("bubble create needs one name (quote a name with spaces)", BUBBLE_CREATE_USAGE);
  const made = await createNamedBubble(name);
  if (!made.ok) return refuse(made.error);
  for (const id of made.data.ids) out(`${id}\n`);
  if (made.data.created) return 0;
  err(`orca: a bubble named ${name} already exists\n`);
  return BUBBLE_EXISTS;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (command === "-p" || command === "--print") {
    return runPrint(command, args);
  }
  if (command === "ask") return runAsk(args, { out, err, stdin, resolve: null });
  if (command === "notebook") return runNotebook(args, out, err);
  if (command === "agent") {
    const get = (flag: string): string => option(args, flag) ?? "";
    return agentProcess({ conversation: get("--conversation"), agent: get("--agent"), run: get("--run"), bundle: get("--bundle"), branch: get("--branch"), cwd: get("--cwd"), fresh: args.includes("--fresh") });
  }
  if (command === "host") {
    const conversation = option(args, "--conversation") ?? "";
    if (conversation.length === 0) { out("usage: orca host --conversation <id>  (the conversation's plugin host; the daemon and agents start it on their own)\n"); return 2; }
    return runHost(conversation, out);
  }
  if (command === "daemon" && args[0] !== "stop") {
    return runDaemon({ conversation: option(args, "--conversation") ?? "", run: option(args, "--run") ?? "", exitWhenIdle: args.includes("--exit-when-idle"), model: option(args, "--model"), log: out });
  }
  if (command === "msg") {
    const text = textArgument(args, MSG_FLAGS, "text", "the text to send");
    if (!text.ok) return misuse(`msg ${text.error}`, 'orca msg "text" [--conversation id]');
    const picked = await conversationArg(args);
    if (!picked.ok) return refuse(picked.error);
    const conversation = picked.data;
    const sent = await say(conversation, text.data, [], "steer").then(() => ok(null), (error: unknown) => fail(errorMessage(error)));
    if (!sent.ok) return refuse(sent.error);
    const started = await ensureDaemon(conversation, null);
    if (!started.ok) return refuse(started.error);
    out(`sent to ${conversation}\n`);
    return 0;
  }
  if (command === "delete") {
    const conversation = option(args, "--conversation");
    if (conversation === null) return misuse("delete needs --conversation <id>", "orca delete --conversation <id>  (stops its agents, removes its folder, $ORCA_DATA and worktrees)");
    const removed = await removeConversation(conversation, out);
    if (!removed.ok) return refuse(removed.error);
    out(`deleted ${conversation}\n`);
    return 0;
  }
  if (command === "bubbles") {
    const all = args.includes("--all"), unknown = args.filter(a => a !== "--all");
    if (unknown.length > 0) return misuse(`unknown argument ${unknown.join(" ")} for orca bubbles`, "orca bubbles [--all]");
    return printBubbles(all, out, err);
  }
  if (command === "bubble" && args[0] === "merge" && option(args, "--dir") === null) {
    const names = args.slice(1).filter(a => !a.startsWith("--")), unknown = args.slice(1).filter(a => a.startsWith("--") && a !== "--dry-run" && a !== "--force");
    const [from, into] = names;
    if (from === undefined || into === undefined || names.length !== 2 || unknown.length > 0) return misuse(mergeProblem(unknown), BUBBLE_MERGE_USAGE);
    const dryRun = args.includes("--dry-run");
    const merged = await mergeBubbles(from, into, { dryRun, force: args.includes("--force"), now: new Date().toISOString() });
    if (!merged.ok) return refuse(merged.error);
    out(renderMerge(merged.data, dryRun));
    return 0;
  }
  if (command === "bubble" && args[0] === "create" && option(args, "--dir") === null) return runBubbleCreate(args.slice(1));
  if (command === "bubble" && syncsBubble(args)) return runBubbleSync(args, out, err, () => conversationArg(args));
  if (command === "bubble" && args[0] === "rename" && option(args, "--dir") === null) {
    const which = args[1], name = args[2];
    if (which === undefined || name === undefined || args.length !== 3) return misuse("bubble rename needs a bubble and one new name (quote a name with spaces)", BUBBLE_RENAME_USAGE);
    const renamed = await renameNamedBubble(which, name);
    if (!renamed.ok) return refuse(renamed.error);
    out(`${renamed.data.from} → ${renamed.data.bubble.name} (${renamed.data.bubble.id})\n`);
    return 0;
  }
  if (command === "bubble") {
    const which = args[0], dir = option(args, "--dir");
    if (which === undefined || which.startsWith("--") || dir === null) return misuse("bubble needs a bubble name or id, then --dir <folder>", `orca bubble <name|id> --dir <folder>\n  ${BUBBLE_CREATE_USAGE}\n  ${BUBBLE_MERGE_USAGE}\n  ${BUBBLE_RENAME_USAGE}\n  orca bubble remove <name|id> [--here]\n  orca bubble join <name|id> [--conversation id]`);
    const matches = (await listBubbles()).filter(b => b.id === which || b.name === which);
    if (matches.length !== 1) return refuse(matches.length === 0 ? `no bubble ${which}` : `${matches.length} bubbles are named ${which}; use its id`);
    const target = matches[0];
    if (target === undefined) return refuse(`no bubble ${which}`);
    const moved = await setBubbleDirectory(target.id, dir);
    if (!moved.ok) return refuse(moved.error);
    out(`${moved.data.name} → ${moved.data.directory ?? ""}\n`);
    return 0;
  }
  if (command === "spans") {
    const named = args[0] !== undefined && !args[0].startsWith("-") ? args[0] : null;
    const picked = named !== null ? ok(named) : await conversationArg(args);
    if (!picked.ok) return refuse(picked.error);
    return runSpans(picked.data, args.includes("--json"), out);
  }
  if (command === "traces") return runTraces(args, out, err);
  if (command === "daemon") {
    if (args[0] !== "stop") { out("usage: orca daemon stop [--conversation id]\n"); return 2; }
    const picked = await conversationArg(args.slice(1));
    if (!picked.ok) return refuse(picked.error);
    await stopDaemon(picked.data);
    out("daemon stopped\n");
    return 0;
  }
  if (command === "list") { for (const c of await listConversations()) out(`${c.id}  ${c.name.padEnd(16)} ${c.directory}\n`); return 0; }
  if (command === "prompt") return runPrompt(args, out);
  if (command === "mcp") return runMcp(args, line => { out(`${line}\n`); });
  if (command === "sync") return runSync(args, out, err, ask, process.stdin.isTTY === true, terminalScreen(out, err));
  if (command === "plugin") return runPlugin(args, out, err, ask, process.stdin.isTTY === true);
  if (command === "clean") return runClean(args, out);
  if (command === "pull") {
    if (args.length > 0) { out("pull takes no arguments; it only updates ~/.orca/.runtime/app\n"); return 2; }
    const colour = process.stdout.isTTY && process.env.NO_COLOR === undefined;
    return pull({ write: text => process.stdout.write(text), isTTY: process.stdout.isTTY }, { write: text => process.stderr.write(text), isTTY: process.stderr.isTTY }, colour);
  }
  if (command === "handoff" || (command === "reload" && args.length === 0 && legacyHandoff())) {
    if (args.length > 0) { out("handoff takes no arguments\n"); return 2; }
    await reloadRunningDaemons();
    return 0;
  }
  if (command === "skill") { out(await agentGuide(process.env.ORCA_CONVERSATION ?? null)); return 0; }
  if (command === "version" || command === "--version") { out(`orca ${BUILD_ID}\n`); return 0; }
  if (command === "help" || command === "--help" || command === "-h") { out(`usage:\n  ${USAGE}\n`); return 0; }
  const core = command === undefined ? null : coreCommand(command);
  if (core !== null) return runCommand(core, args, out, err);
  if (command !== undefined && command !== "open" && args.length > 0 && /^[a-z][a-z0-9-]{0,39}$/.test(command) && !existsSync(command)) {
    const picked = await conversationArg(args);
    if (picked.ok) {
      const ran = await runCliPluginCommand(picked.data, command, args.filter((arg, i) => arg !== "--conversation" && args[i - 1] !== "--conversation" && arg !== "--yes"), args.includes("--yes"), out, ask);
      if (ran !== null) return ran;
    }
  }
  if (command === undefined || command === "start" || !command.startsWith("-")) return startTerminal(command, args);
  out(`unknown command ${command}\nusage:\n  ${USAGE}\n`);
  return 2;
}

async function startTerminal(command: string | undefined, args: string[]): Promise<number> {
  if (command === "open") return openConversation(args);
  const { startTui } = await import("../tui/app");
  return startTui(command === "start" ? args[0] ?? process.cwd() : command ?? process.cwd(), null);
}

async function openConversation(args: string[]): Promise<number> {
  const [id, ...rest] = args;
  if (id === undefined || rest.length > 0) return misuse("open takes one conversation id", OPEN_USAGE);
  const conversation = await readConversation(id);
  if (conversation === null || await deleting(id)) return refuse(`no conversation ${id}`);
  const { startTui } = await import("../tui/app");
  return startTui(conversation.directory, conversation.id);
}

function legacyHandoff(): boolean {
  if (process.env.ORCA_CONVERSATION !== undefined) return false;
  const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
  return real(process.cwd()) === real(paths.root);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exit(code); }, (error: unknown) => {
    process.stderr.write(`orca: ${errorMessage(error)}\n`);
    process.exit(1);
  });
}

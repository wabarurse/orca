import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { errorCode, errorMessage, fail, ok, paths, type Result } from "../../config";
import { refuse } from "../runner/refusal";
import { system } from "./system";
import type { CommandRoot, Known } from "./trees";
import { GUARD_ENV } from "./types";

export type LaunchKind = "daemon" | "host" | "agent";
export type Limits = { maxProcesses: number; maxStartsPerMinute: number };
export type Started = { id: string; home: string; conversation: string; agent: string; label: string; tool: "bash" | "plugin" };
export type Stop = Started & { reason: string };

const MINUTE_MS = 60_000, PENDING_MS = 120_000, CLOCK_SLACK_MS = 1000, FORGET_MS = 7 * 24 * 60 * MINUTE_MS;
export const STATE_FRESH_MS = 10_000, LEASE_MS = 5000;

const Count = z.object({ n: z.number() });
const Row = z.object({ id: z.string(), pid: z.number().nullable(), started: z.number().nullable(), at: z.number() });
const StartedRow = z.object({ id: z.string(), home: z.string(), conversation: z.string(), agent: z.string(), label: z.string(), tool: z.enum(["bash", "plugin"]) });
const StopRow = StartedRow.extend({ reason: z.string() });
const StateRow = z.object({ held: z.string().nullable(), at: z.number() }).nullable();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS launches (id TEXT PRIMARY KEY, kind TEXT NOT NULL, pid INTEGER, started INTEGER, at INTEGER NOT NULL, serving INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS starts (at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, home TEXT NOT NULL, conversation TEXT NOT NULL, agent TEXT NOT NULL, label TEXT NOT NULL, tool TEXT NOT NULL, pid INTEGER, started INTEGER, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS stops (id TEXT PRIMARY KEY, home TEXT NOT NULL, conversation TEXT NOT NULL, agent TEXT NOT NULL, label TEXT NOT NULL, tool TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, told INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS lease (one INTEGER PRIMARY KEY CHECK (one = 1), owner TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS state (one INTEGER PRIMARY KEY CHECK (one = 1), held TEXT, at INTEGER NOT NULL);
`;

export const guardFolder = (): string => {
  const given = process.env[GUARD_ENV];
  return given !== undefined && given.length > 0 ? given : join(paths.runtime, "guard");
};
export const rootsFolder = (): string => join(guardFolder(), "roots");

const open = new Map<string, Database>();
process.on("exit", () => { for (const db of open.values()) db.close(); open.clear(); });

function connect(file: string): Database {
  const db = new Database(file, { create: true, strict: true });
  db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF");
  db.exec(SCHEMA);
  return db;
}

function database(): Database {
  const folder = guardFolder(), file = join(folder, "guard.sqlite");
  const known = open.get(file);
  if (known !== undefined) return known;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = connect(file);
  open.set(file, db);
  return db;
}

const DAMAGED = ["SQLITE_CORRUPT", "SQLITE_NOTADB"];

function setAside(): void {
  const file = join(guardFolder(), "guard.sqlite");
  open.get(file)?.close();
  open.delete(file);
  for (const end of ["", "-wal", "-shm"]) try { renameSync(`${file}${end}`, `${file}${end}.damaged`); } catch {}
}

function attempt<T>(work: (db: Database) => T): Result<T, { busy: boolean; text: string }> {
  try { return ok(work(database())); } catch (error) {
    const code = errorCode(error) ?? "";
    if (DAMAGED.includes(code)) setAside();
    return fail({ busy: code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"), text: errorMessage(error) });
  }
}

function quietly<T>(fallback: T, work: (db: Database) => T): T {
  const done = attempt(work);
  return done.ok ? done.data : fallback;
}

const alive = (row: z.infer<typeof Row>, now: number): boolean => row.pid === null ? now - row.at < PENDING_MS : row.started !== null && system().startOf(row.pid) === row.started;

export function claimLaunch(kind: LaunchKind, limits: Limits, now: number): Result<string> {
  const id = crypto.randomUUID();
  const claimed = attempt(db => db.transaction((): Result<string> => {
    for (const row of z.array(Row).parse(db.query("SELECT id, pid, started, at FROM launches").all())) if (!alive(row, now)) db.query("DELETE FROM launches WHERE id=?").run(row.id);
    db.query("DELETE FROM starts WHERE at<=? OR at>?").run(now - MINUTE_MS, now + MINUTE_MS);
    const running = Count.parse(db.query("SELECT count(*) AS n FROM launches").get()).n;
    if (running >= limits.maxProcesses) return refuse(`orca already runs ${String(running)} daemons, plugin hosts and agents on this machine (the most is ${String(limits.maxProcesses)}; maxProcesses in config.toml changes it); this ${kind} was not started. Close chats or stop agents you no longer need`);
    const recent = Count.parse(db.query("SELECT count(*) AS n FROM starts").get()).n;
    if (recent >= limits.maxStartsPerMinute) return refuse(`orca started ${String(recent)} processes on this machine in the last minute (maxStartsPerMinute ${String(limits.maxStartsPerMinute)} in config.toml); this ${kind} was not started. Try again in a minute`);
    db.query("INSERT INTO starts VALUES (?)").run(now);
    db.query("INSERT INTO launches VALUES (?,?,NULL,NULL,?,0)").run(id, kind, now);
    return ok(id);
  }).immediate());
  if (claimed.ok) return claimed.data;
  return claimed.error.busy ? refuse(`too many orca processes are starting at once; this ${kind} was not started. Try again in a minute`) : ok(id);
}

export function launchedAs(id: string, pid: number | null): void {
  if (pid === null) return;
  quietly(null, db => db.query("UPDATE launches SET pid=?, started=? WHERE id=? AND serving=0").run(pid, system().startOf(pid), id));
}

export function launchFailed(id: string): void {
  quietly(null, db => db.query("DELETE FROM launches WHERE id=? AND serving=0").run(id));
}

export function serveLaunch(id: string, kind: LaunchKind, now: number): void {
  quietly(null, db => db.query("INSERT INTO launches VALUES (?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid, started=excluded.started, serving=1").run(id, kind, process.pid, system().startOf(process.pid), now));
}

export function knownCommands(ids: string[]): string[] {
  return quietly([], db => ids.filter(id => db.query("SELECT 1 FROM commands WHERE id=?").get(id) !== null));
}

export function recordCommand(command: Started, now: number): void {
  quietly(null, db => db.query("INSERT INTO commands VALUES (?,?,?,?,?,?,NULL,NULL,?)").run(command.id, command.home, command.conversation, command.agent, command.label, command.tool, now));
}

export function commandStarted(id: string, pid: number): void {
  quietly(null, db => db.query("UPDATE commands SET pid=?, started=? WHERE id=?").run(pid, system().startOf(pid), id));
}

function readRoots(db: Database): void {
  let names: string[];
  try { names = readdirSync(rootsFolder()); } catch { return; }
  for (const id of names) {
    const file = join(rootsFolder(), id);
    const pid = Number(readFileSync(file, "utf8").trim()), started = Number.isInteger(pid) && pid > 1 ? system().startOf(pid) : null;
    const row = Row.nullable().parse(db.query("SELECT id, pid, started, at FROM commands WHERE id=? AND pid IS NULL").get(id));
    const clock = started === null ? null : system().clockOf(started);
    if (row !== null && clock !== null && clock >= row.at - CLOCK_SLACK_MS && clock <= statSync(file).mtimeMs + CLOCK_SLACK_MS) db.query("UPDATE commands SET pid=?, started=? WHERE id=?").run(pid, started, id);
    rmSync(file, { force: true });
  }
}

export function roots(): { commands: CommandRoot[]; orca: Known[] } {
  return quietly({ commands: [], orca: [] }, db => {
    readRoots(db);
    const orca = z.array(Row).parse(db.query("SELECT id, pid, started, at FROM launches WHERE serving=1").all());
    return { commands: z.array(Row).parse(db.query("SELECT id, pid, started, at FROM commands").all()),
      orca: orca.flatMap(row => row.pid !== null && row.started !== null ? [{ pid: row.pid, started: row.started }] : []) };
  });
}

export function forgetCommands(live: ReadonlySet<string>, now: number): void {
  quietly(null, db => {
    const rows = z.array(Row).parse(db.query("SELECT id, pid, started, at FROM commands WHERE at<?").all(now - PENDING_MS));
    for (const row of rows) if (!live.has(row.id)) db.query("DELETE FROM commands WHERE id=?").run(row.id);
    db.query("DELETE FROM stops WHERE at<?").run(now - FORGET_MS);
    return null;
  });
}

export function holdLease(owner: string, now: number): boolean {
  return quietly(false, db => {
    db.query("INSERT INTO lease VALUES (1,?,?) ON CONFLICT(one) DO UPDATE SET owner=excluded.owner, at=excluded.at WHERE lease.owner=excluded.owner OR lease.at<? OR lease.at>?").run(owner, now, now - LEASE_MS, now + LEASE_MS);
    return z.object({ owner: z.string() }).nullable().parse(db.query("SELECT owner FROM lease").get())?.owner === owner;
  });
}

export function leaseHeld(now: number): boolean {
  return quietly(false, db => db.query("SELECT 1 FROM lease WHERE at>=? AND at<=?").get(now - LEASE_MS, now + LEASE_MS) !== null);
}

export function writeHeld(held: string | null, now: number): void {
  quietly(null, db => db.query("INSERT INTO state VALUES (1,?,?) ON CONFLICT(one) DO UPDATE SET held=excluded.held, at=excluded.at").run(held, now));
}

export function heldBack(now = Date.now()): string | null {
  const row = quietly(null, db => StateRow.parse(db.query("SELECT held, at FROM state").get()));
  return row === null || Math.abs(now - row.at) > STATE_FRESH_MS ? null : row.held;
}

export function recordStop(id: string, reason: string, now: number): Started | null {
  return quietly(null, db => {
    const command = StartedRow.nullable().parse(db.query("SELECT id, home, conversation, agent, label, tool FROM commands WHERE id=?").get(id));
    if (command !== null) db.query("INSERT OR IGNORE INTO stops VALUES (?,?,?,?,?,?,?,?,0)").run(id, command.home, command.conversation, command.agent, command.label, command.tool, reason, now);
    return command;
  });
}

export function stopReason(id: string): string | null {
  return quietly(null, db => z.object({ reason: z.string() }).nullable().parse(db.query("SELECT reason FROM stops WHERE id=?").get(id)))?.reason ?? null;
}

export function takeStops(conversation: string): Stop[] {
  return quietly([], db => db.transaction(() => {
    const rows = z.array(StopRow).parse(db.query("SELECT id, home, conversation, agent, label, tool, reason FROM stops WHERE told=0 AND home=? AND conversation=?").all(paths.root, conversation));
    for (const row of rows) db.query("UPDATE stops SET told=1 WHERE id=?").run(row.id);
    return rows;
  }).immediate());
}

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORCA_HOME = mkdtempSync(join(tmpdir(), "orca-test-home-"));
process.env.ORCA_GUARD_DIR = mkdtempSync(join(tmpdir(), "orca-test-guard-"));
delete process.env.ORCA_COMMAND;
delete process.env.ORCA_LAUNCH;
delete process.env.ORCA_SCRIPTED;
delete process.env.ORCA_SELF;
delete process.env.ORCA_LAUNCH_CHAIN;
delete process.env.SSH_CONNECTION;
delete process.env.SSH_TTY;
delete process.env.TMUX;
process.env.DISPLAY ??= ":0";

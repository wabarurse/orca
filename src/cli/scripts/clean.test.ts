import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paths } from "../../config";
import { applyPlan, quietProgress, scanStorage } from "../../core/clean";
import { loadPlan, planFile, savePlan } from "../../core/clean-plan";
import { createConversation } from "../../core/conversations";
import { tempHome } from "../../test/home";
import { cleanCommand, cleanJson, realOps, type CleanOps } from "./clean";

const home = tempHome("clean-plan");
const Rows = z.array(z.looseObject({ path: z.string(), disposition: z.string() }));
const rowsOf = (text: string): z.infer<typeof Rows> => Rows.parse(JSON.parse(text));
const io = { colour: false, confirm: null, progress: quietProgress };

function counting(): { ops: CleanOps; scans: () => number; applies: () => number } {
  let scans = 0, applies = 0;
  const ops: CleanOps = {
    ...realOps,
    scan: async progress => { scans++; return realOps.scan(progress); },
    apply: async (plan, progress) => { applies++; return realOps.apply(plan, progress); },
  };
  return { ops, scans: () => scans, applies: () => applies };
}

function orphan(id: string): string {
  const folder = paths.conversation(id);
  mkdirSync(join(folder, "runs"), { recursive: true });
  writeFileSync(join(folder, "data.txt"), "x".repeat(2048));
  return folder;
}

async function reset(): Promise<void> {
  await realOps.discard();
  rmSync(paths.conversations, { recursive: true, force: true });
}

describe("orca clean stages a plan", () => {
  test("a preview scans once and saves the plan; clean after it applies that plan without scanning and then drops it", async () => {
    await reset();
    const stray = orphan("c-0000000a");
    const run = counting();
    const preview = await cleanCommand(false, io, run.ops);
    expect(preview).toContain("will remove exactly these items");
    expect(run.scans()).toBe(1);
    expect(existsSync(planFile())).toBe(true);
    expect(existsSync(stray)).toBe(true);

    const applied = await cleanCommand(true, io, run.ops);
    expect(run.scans()).toBe(1);
    expect(run.applies()).toBe(1);
    expect(applied).toContain("REMOVED");
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(planFile())).toBe(false);
  });

  test("clean without a saved plan scans exactly once and applies that same plan", async () => {
    await reset();
    const stray = orphan("c-0000000b");
    const run = counting();
    await cleanCommand(true, io, run.ops);
    expect(run.scans()).toBe(1);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(planFile())).toBe(false);
  });

  test("a declined confirmation removes nothing and keeps the plan; a stale plan, or one from another home, is scanned again once", async () => {
    await reset();
    const stray = orphan("c-0000000c");
    const run = counting();
    await cleanCommand(false, io, run.ops);
    expect(await cleanCommand(true, { ...io, confirm: async () => false }, run.ops)).toBe("nothing removed");
    expect(run.scans()).toBe(1);
    expect(existsSync(stray) && existsSync(planFile())).toBe(true);

    const saved = await loadPlan();
    expect(saved).not.toBeNull();
    if (saved === null) return;
    await savePlan({ ...saved, createdAt: new Date(Date.now() - 16 * 60_000).toISOString() });
    await cleanCommand(true, { ...io, confirm: async () => false }, run.ops);
    expect(run.scans()).toBe(2);
    await savePlan({ ...saved, home: "/somewhere/else" });
    await cleanCommand(true, { ...io, confirm: async () => false }, run.ops);
    expect(run.scans()).toBe(3);
    expect(existsSync(stray)).toBe(true);
  });

  test("an item that changed or became live since the preview is kept and reported, the rest is removed", async () => {
    await reset();
    const edited = orphan("c-00000011"), running = orphan("c-00000012"), untouched = orphan("c-00000013");
    const conversation = await createConversation(home.path(), "chat");
    const outputs = join(paths.conversation(conversation.id), "tool-outputs");
    mkdirSync(outputs, { recursive: true });
    const stale = join(outputs, "old.txt");
    writeFileSync(stale, "old output");
    const longAgo = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(stale, longAgo, longAgo);
    const run = counting();
    await cleanCommand(false, io, run.ops);

    writeFileSync(join(edited, "new-file"), "added after the preview");
    writeFileSync(join(running, "runs", "worker.json"), JSON.stringify({
      agent: "worker", role: "worker", bundle: "worker", branch: "b", state: "running", pid: process.pid, runner: "plain", startedAt: new Date().toISOString(), endedAt: null,
      log: join(running, "worker.log"), lastTool: null, run: "r1", conversation: "c-00000012", handle: "", reported: false, error: null, pidSince: null, model: null, effort: null,
    }));
    writeFileSync(stale, "old output, rewritten longer");
    utimesSync(stale, longAgo, longAgo);

    const results = rowsOf(await cleanJson(true, quietProgress, run.ops));
    const said = (word: string): string[] => results.filter(r => r.path.includes(word)).map(r => r.disposition);
    expect(run.scans()).toBe(1);
    expect(said("c-00000011")[0]).toContain("kept: changed since preview, kept");
    expect(said("c-00000012")[0]).toContain("kept: changed since preview, kept; something runs in it now");
    expect(said("c-00000013")[0]).toStartWith("removed:");
    expect(said("old.txt")[0]).toContain("kept: changed since preview, kept");
    expect(existsSync(edited) && existsSync(running) && existsSync(stale)).toBe(true);
    expect(existsSync(untouched)).toBe(false);
  });

  test("a json preview lists the plan and saves it; json apply uses it and reports the results", async () => {
    await reset();
    const stray = orphan("c-00000021");
    const run = counting();
    const listed = rowsOf(await cleanJson(false, quietProgress, run.ops));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.path).toBe(stray);
    expect(listed[0]?.action).toBe("folder");
    expect(listed[0]?.disposition).toStartWith("would remove: conversation \"c-00000021\"");
    expect(typeof listed[0]?.bytes).toBe("number");
    expect(existsSync(planFile())).toBe(true);
    const done = rowsOf(await cleanJson(true, quietProgress, run.ops));
    expect(done[0]?.disposition).toStartWith("removed: conversation \"c-00000021\"");
    expect(run.scans()).toBe(1);
    expect(existsSync(stray)).toBe(false);
  });

  test("a plan file that is not a valid plan is ignored and applying a plan never trusts its paths", async () => {
    await reset();
    mkdirSync(paths.runtime, { recursive: true });
    writeFileSync(planFile(), "{\"version\":1,\"items\":[{\"action\":\"folder\",\"path\":\"/\"}]}");
    expect(await loadPlan()).toBeNull();
    const plan = await scanStorage();
    const forged = { ...plan, items: [{ action: "folder" as const, path: "/", what: "everything", stamp: "1", bytes: 0, id: "../../.." }] };
    const outcome = await applyPlan(forged);
    expect(outcome[0]?.disposition).toContain("kept: changed since preview");
    expect(existsSync(paths.root)).toBe(true);
  });

  test("the preview and the question before cleaning show suggested chats with the delete command; a plan saved before suggestions still loads", async () => {
    await reset();
    orphan("c-00000031");
    const chat = await createConversation(home.path(), "huge chat");
    writeFileSync(join(paths.conversation(chat.id), "blob"), Buffer.alloc(11_000_000));
    const preview = await cleanCommand(false, io, realOps);
    expect(preview).toContain("suggested");
    expect(preview).toContain(`${chat.id} "huge chat"`);
    expect(preview).toContain(`    orca delete --conversation ${chat.id}`);
    let asked = "";
    await cleanCommand(true, { ...io, confirm: async table => { asked = table; return false; } }, realOps);
    expect(asked).toContain(`orca delete --conversation ${chat.id}`);
    const listed = rowsOf(await cleanJson(false, quietProgress, realOps));
    expect(listed.filter(row => row.action === "suggested").map(row => row.command)).toEqual([`orca delete --conversation ${chat.id}`]);
    expect(existsSync(paths.conversation(chat.id))).toBe(true);

    const saved = await loadPlan();
    if (saved === null) throw new Error("no plan saved");
    writeFileSync(planFile(), JSON.stringify({ version: 1, home: saved.home, createdAt: saved.createdAt, items: saved.items }));
    expect((await loadPlan())?.suggestions).toEqual([]);
  });
});

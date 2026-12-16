import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fakeProvider } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { noLinks } from "../plugins/testing";
import type { Role } from "../types";
import { bash } from "./bash/bash";
import { edit } from "./edit";
import { read } from "./read";
import type { ToolContext } from "./registry";
import { write } from "./write";

describe("file tools", () => {
  const home = tempHome("files");
  const folders: string[] = [];
  let cwd = "";
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "orca-files-"));
    folders.push(cwd);
  });
  afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });

  const ctx = (role: Role = "worker"): ToolContext => ({ conversation: "c-00000000", agent: "worker-a", role, branch: null, cwd, data: cwd, trusted: false, pluginSkills: [], guard: [],
    callId: "call", signal: new AbortController().signal, model: "fake-model", provider: fakeProvider([]), settings: null,
    runtime: { spawn: async () => { throw new Error("no spawn"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false }, links: noLinks });
  const artifacts = (agent: string, file: string): string => join(home.path(), "conversations", "c-00000000", "artifacts", agent, file);
  const REPORT = z.object({ edits: z.number().default(0), replacements: z.number().default(0), preview: z.string() });
  const reported = (text: unknown) => REPORT.parse(JSON.parse(typeof text === "string" ? text : ""));
  const lines = (...numbers: number[]) => numbers.map(n => `line ${n}`).join("\n") + "\n";

  describe("edit with several changes", () => {
    test("applies edits in order, all in one write, and reports each changed region", async () => {
      writeFileSync(join(cwd, "a.ts"), lines(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
      const report = reported(await edit.run({ path: "a.ts", edits: [
        { old_text: "line 2\n", new_text: "line 2\nadded after 2\nadded again\n" },
        { old_text: "line 9", new_text: "nine" },
        { old_text: "added again", new_text: "added twice" },
      ] }, ctx()));
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe(`line 1\nline 2\nadded after 2\nadded twice\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nnine\nline 10\n`);
      expect(report.edits).toBe(3);
      expect(report.replacements).toBe(3);
      expect(report.preview).toContain("4: added twice");
      expect(report.preview).toContain("11: nine");
    });

    test("a later edit can match text an earlier edit wrote", async () => {
      writeFileSync(join(cwd, "a.ts"), "alpha\n");
      await edit.run({ path: "a.ts", edits: [{ old_text: "alpha", new_text: "beta" }, { old_text: "beta", new_text: "gamma" }] }, ctx());
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("gamma\n");
    });

    test("one failing edit changes nothing and names its place in the list", async () => {
      writeFileSync(join(cwd, "a.ts"), lines(1, 2, 3));
      await expect(edit.run({ path: "a.ts", edits: [{ old_text: "line 1", new_text: "one" }, { old_text: "line 7", new_text: "seven" }] }, ctx())).rejects.toThrow(/^edit 2 of 2: old_text not found/);
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe(lines(1, 2, 3));
      await expect(edit.run({ path: "a.ts", edits: [{ old_text: "line", new_text: "row" }] }, ctx())).rejects.toThrow(/matches 3 locations/);
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe(lines(1, 2, 3));
    });

    test("replace_all applies to its own edit only", async () => {
      writeFileSync(join(cwd, "a.ts"), "x x\ny\n");
      const report = reported(await edit.run({ path: "a.ts", edits: [{ old_text: "x", new_text: "z", replace_all: true }, { old_text: "y", new_text: "w" }] }, ctx()));
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("z z\nw\n");
      expect(report.replacements).toBe(3);
    });

    test("edits and old_text together, an empty list and an oversized list are refused", async () => {
      writeFileSync(join(cwd, "a.ts"), "x\n");
      await expect(edit.run({ path: "a.ts", old_text: "x", new_text: "y", edits: [{ old_text: "x", new_text: "z" }] }, ctx())).rejects.toThrow("use either edits or old_text and new_text");
      await expect(edit.run({ path: "a.ts", edits: [] }, ctx())).rejects.toThrow("edits must be 1 to 40 items");
      await expect(edit.run({ path: "a.ts", edits: Array.from({ length: 41 }, () => ({ old_text: "x", new_text: "y" })) }, ctx())).rejects.toThrow("edits must be 1 to 40 items");
      await expect(edit.run({ path: "a.ts", edits: [{ old_text: "", new_text: "y" }] }, ctx())).rejects.toThrow("edits must be 1 to 40 items");
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("x\n");
    });

    test("the single old_text form behaves as before", async () => {
      writeFileSync(join(cwd, "a.ts"), "x\nx\n");
      await expect(edit.run({ path: "a.ts", old_text: "x", new_text: "y" }, ctx())).rejects.toThrow(/^old_text matches 2 locations/);
      const report = reported(await edit.run({ path: "a.ts", old_text: "x", new_text: "y", replace_all: true }, ctx()));
      expect(report.replacements).toBe(2);
      expect(report.edits).toBe(0);
    });
  });

  describe("write", () => {
    test("creates the missing parent folders", async () => {
      await write.run({ path: "src/deep/er/new.ts", content: "export {};\n" }, ctx());
      expect(readFileSync(join(cwd, "src", "deep", "er", "new.ts"), "utf8")).toBe("export {};\n");
    });

    test("still refuses folders outside the working directory, .git and an existing file", async () => {
      await expect(write.run({ path: "../elsewhere/new.ts", content: "x" }, ctx())).rejects.toThrow("working directory or $ORCA_ARTIFACTS only");
      await expect(write.run({ path: "sub/.git/hooks/pre-commit", content: "x" }, ctx())).rejects.toThrow("use Git commands");
      expect(existsSync(join(cwd, "sub"))).toBe(false);
      writeFileSync(join(cwd, "a.ts"), "x");
      await expect(write.run({ path: "a.ts", content: "y" }, ctx())).rejects.toThrow("file exists");
    });

    test("writes and edits in the agent's own $ORCA_ARTIFACTS folder, not in another agent's", async () => {
      await write.run({ path: artifacts("worker-a", "notes/n.md"), content: "one\n" }, ctx());
      expect(readFileSync(artifacts("worker-a", "notes/n.md"), "utf8")).toBe("one\n");
      await edit.run({ path: artifacts("worker-a", "notes/n.md"), old_text: "one", new_text: "two" }, ctx());
      expect(readFileSync(artifacts("worker-a", "notes/n.md"), "utf8")).toBe("two\n");
      await expect(write.run({ path: artifacts("worker-b", "n.md"), content: "x" }, ctx())).rejects.toThrow("working directory or $ORCA_ARTIFACTS only");
      expect(existsSync(artifacts("worker-b", "n.md"))).toBe(false);
    });
  });

  describe("read", () => {
    const READ = z.object({ content: z.string(), next_line: z.number().nullable() });
    const readFile = async (input: Record<string, unknown>) => READ.parse(JSON.parse(String(await read.run(input, ctx()))));

    test("a request for more than 500 lines returns 500 and the next line", async () => {
      writeFileSync(join(cwd, "long.txt"), Array.from({ length: 700 }, (_, n) => `row ${n + 1}`).join("\n"));
      const page = await readFile({ path: "long.txt", lines: 900 });
      expect(page.content.split("\n")).toHaveLength(500);
      expect(page.next_line).toBe(501);
      await expect(read.run({ path: "long.txt", lines: 0 }, ctx())).rejects.toThrow("invalid line range");
    });

    test("one call returns up to 24,000 bytes of lines before it pages", async () => {
      writeFileSync(join(cwd, "wide.txt"), Array.from({ length: 380 }, (_, n) => `${String(n + 1).padStart(3, "0")} ${"x".repeat(46)}`).join("\n"));
      const page = await readFile({ path: "wide.txt", lines: 400 });
      expect(Buffer.byteLength(page.content)).toBeGreaterThan(20000);
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(24000);
      expect(page.next_line).toBeNull();
      writeFileSync(join(cwd, "wider.txt"), Array.from({ length: 400 }, (_, n) => `${String(n + 1).padStart(3, "0")} ${"x".repeat(96)}`).join("\n"));
      const cut = await readFile({ path: "wider.txt", lines: 400 });
      expect(Buffer.byteLength(cut.content)).toBeLessThanOrEqual(24000);
      expect(cut.next_line).not.toBeNull();
    });
  });

  describe("bash", () => {
    const run = async (command: string, role: Role = "worker"): Promise<string> => {
      mkdirSync(artifacts("worker-a", ""), { recursive: true });
      return String(await bash.run({ command }, ctx(role)));
    };

    test("output over the limit keeps a quarter head and the rest tail, and says how to read the saved file", async () => {
      const out = await run("seq 1 6000");
      expect(out).toContain("1\n2\n3\n");
      expect(out).toContain("...[truncated");
      expect(out.endsWith("]")).toBe(true);
      expect(out).toContain("\n5999\n6000\n[full output: ");
      expect(out).toMatch(/\[full output: \S+; read or rg it for any part\]/);
      const shown = out.slice(0, out.indexOf("[full output"));
      const tail = shown.slice(shown.indexOf("...[truncated"));
      expect(Buffer.byteLength(tail)).toBeGreaterThan(Buffer.byteLength(shown.slice(0, shown.indexOf("...[truncated"))) * 2);
    });

    test("a worker's heredoc write gets the write hint and an orchestrator's does not", async () => {
      const command = "cat > made.txt <<'EOF'\nhi\nEOF";
      expect(await run(command, "worker")).toContain("hint: write(path, content)");
      expect(await run(command, "orchestrator")).not.toContain("hint:");
    });
  });
});

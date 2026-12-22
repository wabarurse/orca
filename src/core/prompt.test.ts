import { describe, expect, test } from "bun:test";
import { rolePrompt } from "./prompt";

describe("role prompts", () => {
  test("orchestrator and worker share the tone section and differ only in the workflow", () => {
    const tail = (text: string): string => text.slice(text.indexOf("</workflow>"));
    const orchestrator = rolePrompt("orchestrator");
    const worker = rolePrompt("worker");
    expect(tail(orchestrator)).toBe(tail(worker));
    expect(orchestrator).toContain("<tone>\nEverything a human reads follows this tone: chat replies, READMEs, docs, PR titles and descriptions, commit messages");
    expect(worker).toContain("lowercase, a bit gen z (yea, lowkey, ngl, ok so), never formal.");
    expect(worker).toContain("Text only agents read (reports to the orchestrator, briefs, inbox between agents, memory) may stay plain and detailed.");
  });
});

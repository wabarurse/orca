import { describe, expect, test } from "bun:test";
import { rolePrompt } from "./prompt";

describe("role prompts", () => {
  test("orchestrator and worker share the tone section and differ only in the workflow", () => {
    const tail = (text: string): string => text.slice(text.indexOf("</workflow>"));
    const orchestrator = rolePrompt("orchestrator");
    const worker = rolePrompt("worker");
    expect(tail(orchestrator)).toBe(tail(worker));
    expect(orchestrator).toContain("<tone>\nEverything the user reads follows this tone");
    expect(worker).toContain("lowercase, a bit gen z (yea, lowkey, ngl, ok so), never formal.");
    expect(worker).toContain("\"yea that means it worked, `true` just prints nothing. next:\"");
  });
});

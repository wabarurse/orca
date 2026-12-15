import { describe, expect, test } from "bun:test";
import { CO_AUTHOR_TRAILER, ORCA_CO_AUTHOR, rolePrompt } from "./prompt";

describe("the commit trailer", () => {
  test("is named once and ends both role prompts", () => {
    expect(CO_AUTHOR_TRAILER).toBe("Co-authored-by: orca <noreply@orca.invalid>");
    expect(CO_AUTHOR_TRAILER).toBe(`Co-authored-by: ${ORCA_CO_AUTHOR.name} <${ORCA_CO_AUTHOR.email}>`);
    for (const role of ["orchestrator", "worker"] as const) expect(rolePrompt(role).endsWith(`End every commit message you write with the trailer ${CO_AUTHOR_TRAILER}`)).toBe(true);
  });
});

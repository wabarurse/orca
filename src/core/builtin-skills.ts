import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import orca from "../../skills/orca/SKILL.md" with { type: "text" };
import orcaTraces from "../../skills/orca/traces.md" with { type: "text" };
import orcaPlugin from "../../skills/orca-plugin/SKILL.md" with { type: "text" };
import manifest from "../../skills/orca-plugin/manifest.md" with { type: "text" };
import olderShape from "../../skills/orca-plugin/older-shape.md" with { type: "text" };
import olderShapeUiBackground from "../../skills/orca-plugin/older-shape-ui-background.md" with { type: "text" };
import { paths } from "../config";

const SKILLS: Record<string, Record<string, string>> = {
  orca: { "SKILL.md": orca, "traces.md": orcaTraces },
  "orca-plugin": { "SKILL.md": orcaPlugin, "manifest.md": manifest, "older-shape.md": olderShape, "older-shape-ui-background.md": olderShapeUiBackground },
};

export const builtinSkillsDir = (): string => join(paths.runtime, "skills");

export async function ensureBuiltinSkills(): Promise<string[]> {
  const out: string[] = [];
  for (const [name, files] of Object.entries(SKILLS)) {
    const dir = join(builtinSkillsDir(), name);
    for (const [part, text] of Object.entries(files)) {
      const file = Bun.file(join(dir, part));
      if (!(await file.exists()) || await file.text() !== text) { await mkdir(dir, { recursive: true }); await Bun.write(file, text); }
    }
    out.push(dir);
  }
  return out;
}

import { BUILTIN_SCHEMES } from "../core/host/manifest";


export function pluginTemplate(name: string): Record<string, string> {
  const tool = name.replaceAll("-", "_");
  return {
    "index.ts": `import type { Plugin } from "orca/plugin";

const plugin: Plugin = {
  name: "${name}",
  description: "What ${name} adds, in one line.",
  tools: [{
    roles: ["orchestrator", "worker"],
    replaces: false,
    tool: {
      parallel: () => true,
      spec: { name: "${tool}", description: "What the tool does and when to use it.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      async run(input, ctx) {
        const dir = await ctx.runtime.agents();
        return \`${tool}: \${String(input.text)} (\${dir.length} subagents in \${ctx.conversation})\`;
      },
    },
  }],
  prompt: [],
  skills: [],
  storage: [],
  hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] },
  guard: [],
  retention: [],
  provides: [],
  uses: [],
  emits: [],
  on: [],
  bundles: [],
  ui: null,
  background: null,
};

export default plugin;
`,
    [`${name}.test.ts`]: `import { expect, test } from "bun:test";
import plugin from "./index";

test("${name} loads with its tool", () => {
  expect(plugin.name).toBe("${name}");
  expect(plugin.tools.map(t => t.tool.spec.name)).toEqual(["${tool}"]);
});
`,
    "README.md": `# ${name}\n\nWhat it adds and why. See the orca-plugin skill for every slot.\n`,
  };
}

const pascal = (name: string): string => name.split("-").map(part => part.slice(0, 1).toUpperCase() + part.slice(1)).join("");

export function manifestTemplate(name: string): Record<string, string> {
  const tool = name.replaceAll("-", "_");
  const scheme = name.length > 1 && !BUILTIN_SCHEMES.includes(name) ? name.slice(0, 32) : `${name}-link`;
  const manifest = {
    name, version: "0.1.0", description: `What ${name} adds, in one line.`, main: "main.ts", ui: "ui.ts",
    contributes: {
      tabs: [{ id: "page", title: pascal(name), chord: null, actions: [] }],
      schemes: [scheme],
      prompt: [{ role: "orchestrator", text: `To point the user at something ${name} can open, write a markdown link [label](${scheme}:<target>); the chat draws it and a click opens it.` }],
      tools: [{ name: tool, roles: ["orchestrator", "worker"], description: "What the tool does and when to use it.", parallel: true,
        input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, view: { label: [`${tool}({text})`], fold: null } }],
    },
  };
  return {
    "plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "main.ts": `import type { Activate } from "orca/host";
import type { ${pascal(name)}Contract } from "./contract";

export const activate: Activate<${pascal(name)}Contract> = async host => {
  host.tool("${tool}", async (input, caller) => ({ ok: true, text: \`${tool}: \${input.text} (from \${caller.agent})\`, view: null }));
  host.tab("page", { rows: async () => [{ id: "page", name: "${name}", status: "", info: "the TUI draws this page with ui.ts; these rows are its fallback", tone: "normal" }], details: async () => [] });
};
`,
    "ui.ts": `import { bold, BoxRenderable, fg, StyledText, TextRenderable, underline, type Components, type InlineComponent, type TabComponent } from "orca/ui";
import type { ${pascal(name)}Contract } from "./contract";

const page: TabComponent = ({ ctx, width, height, theme }) => {
  let count = 0;
  const root = new BoxRenderable(ctx, { flexDirection: "column", width, height, padding: 1 });
  const text = new TextRenderable(ctx, { content: "" });
  const paint = (): void => {
    text.content = new StyledText([bold(fg(theme.accent)("${name}")), fg(theme.text)(\` · pressed \${String(count)} time\${count === 1 ? "" : "s"}\`)]);
    ctx.requestRender();
  };
  root.add(text);
  paint();
  return {
    node: root,
    hint: "space counts",
    key: key => { if (key.text !== " ") return false; count += 1; paint(); return true; },
    resize: (w, h) => { root.width = w; root.height = h; },
    refresh: null,
    dispose: null,
  };
};

const link: InlineComponent = ({ label, target, theme }) => ({
  spans: [fg(theme.accent)("● "), underline(fg(theme.text)(label))],
  onClick: actions => { actions.note(\`open \${target}\`); },
  onHover: null,
});

export const components: Components<${pascal(name)}Contract> = { boxes: {}, tabs: { page }, inline: { "${scheme}": link } };
`,
    [`${name}.test.ts`]: `import { expect, test } from "bun:test";
import { createConversation, loadManifestPlugin, toolContext, unwrap } from "orca/plugin/testing";
import { drawInlineForTest, fakeActions, openTabForTest } from "orca/ui/testing";
import { components } from "./ui";

test("${name} answers its tool through the plugin host", async () => {
  const chat = await createConversation(import.meta.dir, "t");
  const plugin = unwrap(await loadManifestPlugin(import.meta.dir, chat.id));
  const run = await plugin.tool("${tool}", { text: "hi" }, toolContext(chat.id, import.meta.dir));
  expect(run.content).toBe("${tool}: hi (from orchestrator)");
});

test("${name}'s page counts the space bar", async () => {
  const page = components.tabs.page;
  if (page === undefined) throw new Error("no page component");
  const tab = await openTabForTest(page, 40, 6, fakeActions().actions);
  expect(await tab.press("char", " ")).toBe(true);
  expect(await tab.frame()).toContain("${name} · pressed 1 time");
  await tab.close();
});

test("a [label](${scheme}:target) link in the chat shows a dot before its label, and a click says what it opens", () => {
  const link = components.inline?.["${scheme}"];
  if (link === undefined) throw new Error("no inline ${scheme} component");
  const fake = fakeActions();
  const drawn = drawInlineForTest(link, "the label", "${scheme}:some/target", fake.actions);
  expect(drawn.text).toBe("● the label");
  expect(drawn.click()).toBe(true);
  expect(fake.calls).toEqual([{ action: "note", args: ["open some/target"] }]);
});
`,
    "README.md": `# ${name}\n\nWhat it adds and why. plugin.json declares it; main.ts activates it. See the orca-plugin skill.\n`,
  };
}

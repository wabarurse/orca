import { behavior, ensureBubble, peekBubble, setBehavior, type BehaviorScope } from "../bubbles";
import { readConversation } from "../conversations";
import { humanMessages, resolveSource, sourceChoices } from "../sources";
import { settled, type Tool } from "./registry";

const NO_BUBBLE_BEHAVIOR = "this chat has no bubble, so it keeps no behavior lines; for a rule every agent follows, run orca prompt add \"<line>\"";

export const behaviorTool: Tool = {
  parallel: input => input.action === "list",
  spec: { name: "behavior", description: "The user's standing rules for this bubble's conversations (behavior lines). Rules for every agent go in ~/.orca/system-prompt.md through orca prompt add instead. confidence explicit needs a source that traces to a real user message (its id, or a verbatim quote in double quotes); tentative is for an inference and is shown as such. At most 20 lines of 200 characters per bubble; a full list takes a new line only in place of an old key.",
    input_schema: { type: "object", properties: {
      action: { type: "string", enum: ["list", "save", "forget"] },
      key: { type: "string" }, text: { type: "string" },
      confidence: { type: "string", enum: ["explicit", "tentative"] },
      source: { type: "string", description: "explicit: the user message id or a verbatim quote of it in double quotes. Omitted: the newest user message." },
    }, required: ["action"] } },
  async run(input, ctx) {
    if ((await readConversation(ctx.conversation))?.noBubble === true) throw new Error(NO_BUBBLE_BEHAVIOR);
    const existing = await peekBubble(ctx.conversation);
    if (input.action === "list") return JSON.stringify({ behavior: existing === null ? [] : await behavior({ kind: "bubble", bubble: existing }) });
    if (ctx.role !== "orchestrator") throw new Error("workers propose behavior lines to the orchestrator");
    const key = typeof input.key === "string" ? input.key : "";
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(key)) throw new Error("invalid behavior key");
    const scope: BehaviorScope = { kind: "bubble", bubble: existing ?? settled(await ensureBubble(ctx.conversation)).id };
    if (input.action === "forget") { settled(await setBehavior(scope, { key, text: null })); return `forgot behavior ${key}`; }
    if (input.action !== "save" || typeof input.text !== "string") throw new Error("save needs text");
    const at = new Date().toISOString();
    if (input.confidence === "tentative") {
      const rows = settled(await setBehavior(scope, { key, text: input.text, confidence: "tentative", source: typeof input.source === "string" ? input.source.slice(0, 200) : "inferred", quote: "", at }));
      return `saved behavior ${key} (tentative; ${rows.length} of 20 lines)`;
    }
    const candidates = humanMessages(ctx.conversation);
    const source = typeof input.source === "string" ? input.source : candidates.at(-1)?.id ?? "";
    const found = source.length > 0 && source.length <= 1000 ? resolveSource(source, candidates) : null;
    if (found === null) throw new Error(`an explicit line needs a source that traces to a real user message, and ${JSON.stringify(source.slice(0, 120))} names or quotes none. Use one of these ids, or save it as tentative:\n${sourceChoices(candidates)}`);
    const rows = settled(await setBehavior(scope, { key, text: input.text, confidence: "explicit", source: found.id, quote: found.quote, at }));
    return `saved behavior ${key} (${rows.length} of 20 lines; from ${found.id}: "${found.quote}")`;
  },
};

import type { CoreEvents } from "../host-api";

export type CodingRulesContract = {
  tools: Record<never, never>;
  commands: Record<never, null>;
  tabs: Record<never, null>;
  status: Record<never, null>;
  sends: Record<never, never>;
  hears: Pick<CoreEvents, "core/tool.before" | "core/tool.after">;
};

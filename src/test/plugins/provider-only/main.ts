import type { Activate } from "orca/host";
import type { ProviderOnlyContract } from "./contract";

export const activate: Activate<ProviderOnlyContract> = async host => {
  host.provider("lone", {
    models: async () => [],
    complete: async () => ({ content: [{ type: "text", text: "alone", citations: null }], stop: "end" }),
    login: async () => ({ ok: true, data: "saved" }),
    warning: null,
    search: null,
  });
};

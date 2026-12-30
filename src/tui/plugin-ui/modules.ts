import { registerPluginModules } from "../../core/plugins/modules";
import * as api from "./api";

let registered = false;

export function registerUiModules(): void {
  registerPluginModules();
  if (registered) return;
  registered = true;
  Bun.plugin({
    name: "orca-ui-api",
    setup(build) {
      build.module("orca/ui", () => ({ exports: { ...api }, loader: "object" }));
      build.module("orca/ui/testing", async () => ({ exports: { ...await import("./testing") }, loader: "object" }));
    },
  });
}

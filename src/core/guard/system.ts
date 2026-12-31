import { darwinSystem } from "./darwin";
import { linuxSystem } from "./linux";
import type { System } from "./types";

const NONE: System = { reading: () => null, processes: () => [], startOf: () => null, clockOf: () => 0 };

function load(): System {
  try {
    return process.platform === "darwin" ? darwinSystem() : process.platform === "linux" ? linuxSystem() : NONE;
  } catch { return NONE; }
}

let loaded: System | null = null;
export const system = (): System => loaded ??= load();

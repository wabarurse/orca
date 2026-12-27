export type NativeProvider = "anthropic" | "openai";

export type ModelRoute = {
  name: string;
  label: string;
  prefix: string | null;
  namespaced: boolean;
  suffixes: string[];
  tag: string | null;
  effort: boolean;
  fast: boolean;
  summaryEffort: string | null;
  summaryRoom: "cap" | "window";
  slowMs: number | null;
};

export const UNROUTED = "none";

const routes = new Map<string, ModelRoute>();

export function rememberRoutes(next: ModelRoute[]): void {
  routes.clear();
  for (const route of next) routes.set(route.name, route);
}

export const knownRoutes = (): ModelRoute[] => [...routes.values()];

const PREFIXED = /^[a-z][a-z0-9-]*:/;

export function looksNative(model: string): boolean {
  if (model.includes("/")) return false;
  return !PREFIXED.test(model) || model.startsWith("ft:");
}

export function routeOf(model: string): ModelRoute | null {
  const prefixed = [...routes.values()].filter(route => route.prefix !== null && model.startsWith(route.prefix))
    .sort((a, b) => (b.prefix ?? "").length - (a.prefix ?? "").length)[0];
  if (prefixed !== undefined) return prefixed;
  if (model.includes("/")) return [...routes.values()].find(route => route.namespaced) ?? null;
  return null;
}

export const routeNamed = (name: string): ModelRoute | null => routes.get(name) ?? null;

export function providerFor(model: string): string {
  if (!looksNative(model)) return routeOf(model)?.name ?? UNROUTED;
  return model.startsWith("claude") ? "anthropic" : "openai";
}

export const isNative = (name: string): name is NativeProvider => name === "anthropic" || name === "openai";

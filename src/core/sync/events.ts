export type Counts = Record<string, number>;
export type ScopeResult = {
  scope: string; name: string; outcome: "unchanged" | "synced" | "removed" | "deleted" | "kept" | "failed";
  pushed: Counts; pulled: Counts; warnings: string[]; error: string | null;
};

export const blank = (scope: string, name: string): ScopeResult => ({ scope, name, outcome: "unchanged", pushed: {}, pulled: {}, warnings: [], error: null });
export const failed = (result: ScopeResult, error: string): ScopeResult => ({ ...result, outcome: "failed", error });

export type Direction = "up" | "down";

export type SyncEvent =
  | { kind: "connect"; server: string; device: string }
  | { kind: "step"; text: string }
  | { kind: "wait"; text: string }
  | { kind: "scope.start"; scope: string; name: string }
  | { kind: "scope.plan"; scope: string; name: string; push: number; pull: number }
  | { kind: "scope.batch"; scope: string; name: string; pushed: number; pulled: number }
  | { kind: "scope.done"; result: ScopeResult }
  | { kind: "plugin.start"; name: string; hash: string; direction: Direction; files: number; bytes: number }
  | { kind: "plugin.bytes"; name: string; direction: Direction; files: number; bytes: number }
  | { kind: "plugin.done"; name: string; direction: Direction; files: number; bytes: number; error: string | null }
  | { kind: "repo.start"; plugin: string; url: string; commit: string }
  | { kind: "repo.done"; plugin: string; url: string; commit: string; error: string | null };

export type Progress = (event: SyncEvent) => void;
export const silent: Progress = () => undefined;

export const scopeLabel = (scope: string, name: string): string => scope === "user" ? "the system prompt" : `bubble ${name}`;

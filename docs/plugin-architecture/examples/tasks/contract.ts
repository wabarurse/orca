import type { CoreEvents } from "../host-api";

export type TaskStatus = "queued" | "working" | "waiting" | "pr open" | "merged" | "closed";

export type TaskInput = {
  action: "create" | "list" | "update" | "pr" | "close";
  task: number | null;
  name: string | null;
  summary: string | null;
  branch: string | null;
  status: TaskStatus | null;
  notes: string | null;
  depends_on: number[] | null;
  repository: string | null;
  number: number | null;
};

export type TasksContract = {
  tools: { task: TaskInput };
  commands: { close: null };
  tabs: { tasks: null };
  status: { tasks: null };
  sends: Record<never, never>;
  hears: Pick<CoreEvents, "core/tool.after" | "core/memory.collect" | "core/retention.settled" | "core/retention.purge">;
};

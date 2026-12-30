import type { Tree } from "./trees";

type Count = { at: number; live: number };

const WINDOW_MS = 60_000, STEPS = 4, CLIMB = 30, CLIMB_FROM = 60, STEP_CLIMB = 4, OVER_MS = 10_000, SLACK_MS = 2000;

export class Crowds {
  private counts = new Map<string, Count[]>();

  add(trees: Tree[], now: number): void {
    this.counts = new Map(trees.map(tree => {
      const earlier = (this.counts.get(tree.id) ?? []).filter(count => count.at < now && now - count.at <= WINDOW_MS + OVER_MS);
      return [tree.id, [...earlier, { at: now, live: tree.members.length }]];
    }));
  }

  runaway(id: string, limit: number): string | null {
    const counts = this.counts.get(id) ?? [];
    const last = counts.at(-1);
    if (last === undefined) return null;
    if (this.over(counts, last, limit)) return `it had ${String(last.live)} processes running at once (maxTreeProcesses ${String(limit)} in config.toml)`;
    const climbed = this.climb(counts, last);
    return climbed === null ? null : `it kept starting processes that do not end: ${String(last.live)} running, ${String(climbed)} more than a minute ago`;
  }

  private over(counts: Count[], last: Count, limit: number): boolean {
    const recent = counts.filter(count => last.at - count.at <= OVER_MS);
    const first = recent[0];
    return first !== undefined && last.at - first.at >= OVER_MS - SLACK_MS && recent.every(count => count.live > limit);
  }

  private climb(counts: Count[], last: Count): number | null {
    const marks: number[] = [];
    for (let step = STEPS; step >= 0; step--) {
      const wanted = last.at - step * WINDOW_MS / STEPS;
      const seen = counts.findLast(count => count.at <= wanted + SLACK_MS);
      if (seen === undefined) return null;
      marks.push(seen.live);
    }
    const climbed = last.live - (marks[0] ?? last.live);
    const steady = marks.every((live, i) => i === 0 || live - (marks[i - 1] ?? live) >= STEP_CLIMB);
    return steady && climbed >= CLIMB && last.live >= CLIMB_FROM ? climbed : null;
  }
}

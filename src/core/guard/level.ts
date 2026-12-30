import type { Pressure, Reading } from "./types";

export type Level = "ok" | "warning" | "critical";
export type Verdict = { level: Level; reason: string };
type Sample = { at: number; reading: Reading };

const KEEP_MS = 30_000, STEADY_MS = 20_000, WINDOW_MS = 5000, RECENT_MS = 1000, GAP_MS = 5000;
const RAISE_AFTER_MS = 2000, CLEAR_AFTER_MS = 5000;
const EASE = 1.25;
const SHOWN_SECONDS = 180;
const RANK: Record<Level, number> = { ok: 0, warning: 1, critical: 2 };
const FALLING: { level: Level; below: number; seconds: number }[] = [
  { level: "critical", below: 0.15, seconds: 10 },
  { level: "critical", below: 0.05, seconds: 60 },
  { level: "warning", below: 0.25, seconds: 30 },
  { level: "warning", below: 0.1, seconds: 120 },
];
const SQUEEZED = 0.05;
const SAID: Record<Pressure, string> = { normal: "", warning: ", and the system reports memory pressure", critical: ", and the system reports critical memory pressure" };

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

function fallSince(samples: Sample[], last: Sample, ms: number): number {
  const first = samples.find(sample => last.at - sample.at <= ms);
  return first === undefined || first.at >= last.at ? 0 : (first.reading.headroom - last.reading.headroom) / (last.at - first.at) * 1000;
}

function secondsLeft(samples: Sample[], last: Sample): number {
  const seen = last.at - (samples[0]?.at ?? last.at);
  if (seen < RECENT_MS) return Infinity;
  const now = fallSince(samples, last, WINDOW_MS);
  const fast = Math.min(now, fallSince(samples, last, RECENT_MS));
  const steady = seen < STEADY_MS ? 0 : Math.min(now, fallSince(samples, last, KEEP_MS));
  const fall = Math.max(fast, steady);
  return fall > 0 ? last.reading.available / fall : Infinity;
}

function levelOf(reading: Reading, left: number, floor: number, ease: number): Level {
  const share = reading.available / reading.total;
  if (reading.pressure === "critical" || share < floor * ease) return "critical";
  const falling = FALLING.find(rule => share < rule.below * ease && left < rule.seconds * ease);
  if (falling !== undefined) return falling.level;
  return reading.pressure === "warning" && share < SQUEEZED * ease ? "warning" : "ok";
}

export class MemoryLevel {
  private samples: Sample[] = [];
  private level: Level = "ok";
  private higherSince: { warning: number | null; critical: number | null } = { warning: null, critical: null };
  private lowerSince: number | null = null;

  add(reading: Reading | null, at: number, floor: number): Verdict {
    const previous = this.samples.at(-1);
    if (reading === null || (previous !== undefined && (at - previous.at > GAP_MS || at < previous.at))) this.reset();
    if (reading === null) return { level: "ok", reason: "memory could not be read" };
    const last = { at, reading };
    this.samples = [...this.samples.filter(sample => at - sample.at <= KEEP_MS), last];
    const left = secondsLeft(this.samples, last);
    this.raise(levelOf(reading, left, floor, 1), at);
    this.lower(levelOf(reading, left, floor, EASE), at);
    const rate = left < SHOWN_SECONDS ? `, gone in about ${String(Math.max(1, Math.round(left)))} s at this rate` : "";
    return { level: this.level, reason: `${gigabytes(reading.available)} of ${gigabytes(reading.total)} available${rate}${SAID[reading.pressure]}` };
  }

  private reset(): void {
    this.samples = [];
    this.level = "ok";
    this.higherSince = { warning: null, critical: null };
    this.lowerSince = null;
  }

  private raise(now: Level, at: number): void {
    for (const level of ["warning", "critical"] as const) {
      this.higherSince[level] = RANK[now] >= RANK[level] ? this.higherSince[level] ?? at : null;
      const since = this.higherSince[level];
      if (since !== null && at - since >= RAISE_AFTER_MS && RANK[level] > RANK[this.level]) this.level = level;
    }
  }

  private lower(eased: Level, at: number): void {
    if (RANK[eased] >= RANK[this.level]) { this.lowerSince = null; return; }
    this.lowerSince ??= at;
    if (at - this.lowerSince >= CLEAR_AFTER_MS) { this.level = eased; this.lowerSince = null; }
  }
}

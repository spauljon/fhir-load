/**
 * Turns a metric's cadence config into the timestamps it was actually sampled at.
 *
 * Everything here is local wall-clock time as epoch ms in the UTC frame; the
 * generator applies the configured offset when it formats the resource.
 */
import { localHour, MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE, type CalendarDay } from "./dates.ts";
import type { Cadence, Gaps, MetricDefinition } from "./metrics.ts";
import type { Rng } from "./rng.ts";

type Window = readonly [number, number];

/** Device-offline windows: charging, sensor changes, simply not worn. */
function outageWindows(gaps: Gaps | undefined, days: CalendarDay[], rng: Rng): Window[] {
  if (gaps === undefined || gaps.startsPer30d <= 0) return [];
  const [low, high] = gaps.durationHours;
  const dailyProbability = Math.min(0.9, gaps.startsPer30d / 30);

  const windows: Window[] = [];
  for (const day of days) {
    if (rng.next() >= dailyProbability) continue;
    const start = day.ms + rng.uniform(0, 24) * MS_PER_HOUR;
    windows.push([start, start + rng.uniform(low, high) * MS_PER_HOUR]);
  }
  windows.sort((a, b) => a[0] - b[0]);
  return windows;
}

/** Days the device was actually worn, for intermittently worn hardware. */
function wornDays(cadence: Cadence, days: CalendarDay[], rng: Rng): Set<number> | null {
  const duty = cadence.dutyCycle;
  if (duty === undefined) return null;
  const period = Math.max(1, duty.daysOn + duty.daysOff);
  const phase = rng.below(period);
  const worn = new Set<number>();
  for (const day of days) {
    if ((day.index + phase) % period < duty.daysOn) worn.add(day.index);
  }
  return worn;
}

/** Sequential membership test over sorted windows. */
class OutageCursor {
  #windows: Window[];
  #position = 0;

  constructor(windows: Window[]) {
    this.#windows = windows;
  }

  covers(atMs: number): boolean {
    while (this.#position < this.#windows.length && (this.#windows[this.#position] as Window)[1] < atMs) {
      this.#position += 1;
    }
    for (let index = this.#position; index < this.#windows.length; index += 1) {
      const [start, end] = this.#windows[index] as Window;
      if (start > atMs) return false;
      if (atMs >= start && atMs <= end) return true;
    }
    return false;
  }
}

/** Yields local timestamps at which this metric produced a reading. */
export function* expand(metric: MetricDefinition, days: CalendarDay[], rng: Rng): Generator<number> {
  const { cadence, adherence } = metric;
  const outages = new OutageCursor(outageWindows(metric.gaps, days, rng));
  const worn = wornDays(cadence, days, rng);

  if (cadence.type === "interval") {
    const stepMs = (cadence.seconds ?? 300) * 1000;
    const [activeStart, activeEnd] = cadence.activeHours ?? [0, 24];

    for (const day of days) {
      if (worn !== null && !worn.has(day.index)) continue;
      const dayEnd = day.ms + MS_PER_DAY;
      for (let atMs = day.ms; atMs < dayEnd; atMs += stepMs) {
        const hour = localHour(atMs);
        if (hour < activeStart || hour >= activeEnd) continue;
        if (adherence < 1 && rng.next() >= adherence) continue;
        if (outages.covers(atMs)) continue;
        yield atMs;
      }
    }
    return;
  }

  if (cadence.type === "episodic") {
    const jitter = cadence.jitterMinutes ?? 30;
    for (const day of days) {
      if (worn !== null && !worn.has(day.index)) continue;
      for (const hour of cadence.atHours ?? []) {
        if (adherence < 1 && rng.next() >= adherence) continue;
        const atMs = day.ms + hour * MS_PER_HOUR + rng.uniform(-jitter, jitter) * MS_PER_MINUTE;
        if (atMs < day.ms || atMs >= day.ms + MS_PER_DAY) continue;
        if (outages.covers(atMs)) continue;
        yield atMs;
      }
    }
    return;
  }

  const jitter = cadence.jitterMinutes ?? 30;
  for (const day of days) {
    if (worn !== null && !worn.has(day.index)) continue;
    if (adherence < 1 && rng.next() >= adherence) continue;
    const atMs = day.ms + (cadence.atHour ?? 8) * MS_PER_HOUR + rng.uniform(-jitter, jitter) * MS_PER_MINUTE;
    if (atMs < day.ms || atMs >= day.ms + MS_PER_DAY) continue;
    if (outages.covers(atMs)) continue;
    yield atMs;
  }
}

/** Expected readings per patient over the window, used by --estimate. */
export function estimateCount(metric: MetricDefinition, dayCount: number): number {
  const { cadence } = metric;

  let dutyFraction = 1;
  if (cadence.dutyCycle) {
    const period = Math.max(1, cadence.dutyCycle.daysOn + cadence.dutyCycle.daysOff);
    dutyFraction = cadence.dutyCycle.daysOn / period;
  }

  let gapFraction = 1;
  if (metric.gaps) {
    const [low, high] = metric.gaps.durationHours;
    const lostHoursPerDay = (metric.gaps.startsPer30d / 30) * ((low + high) / 2);
    gapFraction = Math.max(0, 1 - lostHoursPerDay / 24);
  }

  let perDay: number;
  if (cadence.type === "interval") {
    const [start, end] = cadence.activeHours ?? [0, 24];
    perDay = ((end - start) * 3600) / (cadence.seconds ?? 300);
  } else if (cadence.type === "episodic") {
    perDay = (cadence.atHours ?? []).length;
  } else {
    perDay = 1;
  }

  return perDay * dayCount * metric.adherence * dutyFraction * gapFraction;
}

/** Short human-readable cadence, for the estimate table. */
export function describeCadence(metric: MetricDefinition): string {
  const { cadence } = metric;
  if (cadence.type === "interval") {
    const seconds = cadence.seconds ?? 300;
    let text: string;
    if (seconds % 3600 === 0) text = `every ${seconds / 3600}h`;
    else if (seconds % 60 === 0) text = `every ${seconds / 60}m`;
    else text = `every ${seconds}s`;
    if (cadence.dutyCycle) {
      text += ` (${cadence.dutyCycle.daysOn}d on/${cadence.dutyCycle.daysOff}d off)`;
    }
    return text;
  }
  if (cadence.type === "episodic") return `${(cadence.atHours ?? []).length}x/day`;
  return "1x/day";
}

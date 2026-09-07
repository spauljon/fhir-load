/**
 * Local-time arithmetic without a timezone database.
 *
 * Every timestamp in the generator is "local wall-clock time" held as epoch
 * milliseconds in a UTC frame. The configured fixed UTC offset is applied only
 * at two points: when formatting a FHIR dateTime, and when deriving the true
 * instant used for resource ids. That keeps meals, sleep, and circadian curves
 * reasoning in local hours while the emitted timestamps stay unambiguous.
 */

export const MS_PER_SECOND = 1_000;
export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

export interface CalendarDay {
  /** Offset from the first day of the window. */
  readonly index: number;
  /** Local midnight, as epoch ms in the UTC frame. */
  readonly ms: number;
  readonly iso: string;
  /** 0 = Monday, matching the weekday convention used for weekend detection. */
  readonly weekday: number;
}

export function parseIsoDate(text: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) throw new Error(`expected a YYYY-MM-DD date, got ${JSON.stringify(text)}`);
  const [, year, month, day] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(ms)) throw new Error(`invalid date ${JSON.stringify(text)}`);
  return ms;
}

export function formatIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function todayLocalMs(): number {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

export function addDays(ms: number, days: number): number {
  return ms + days * MS_PER_DAY;
}

export function buildDays(startMs: number, count: number): CalendarDay[] {
  const days: CalendarDay[] = [];
  for (let index = 0; index < count; index += 1) {
    const ms = startMs + index * MS_PER_DAY;
    const date = new Date(ms);
    days.push({
      index,
      ms,
      iso: date.toISOString().slice(0, 10),
      weekday: (date.getUTCDay() + 6) % 7,
    });
  }
  return days;
}

/** Fractional hour of the local day, 0 .. 24. */
export function localHour(ms: number): number {
  const intoDay = ((ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
  return intoDay / MS_PER_HOUR;
}

export function dayIndexOf(ms: number, startMs: number): number {
  return Math.floor((ms - startMs) / MS_PER_DAY);
}

/** "-05:00" style suffix for a fixed offset given in minutes. */
export function offsetSuffix(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "Z";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const total = Math.abs(offsetMinutes);
  const hours = String(Math.floor(total / 60)).padStart(2, "0");
  const minutes = String(total % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

/** FHIR dateTime for a local timestamp, e.g. 2026-08-28T07:15:00-05:00. */
export function formatFhirDateTime(localMs: number, suffix: string): string {
  return `${new Date(localMs).toISOString().slice(0, 19)}${suffix}`;
}

/** True epoch seconds for a local timestamp, used to build stable resource ids. */
export function trueEpochSeconds(localMs: number, offsetMinutes: number): number {
  return Math.floor((localMs - offsetMinutes * MS_PER_MINUTE) / 1000);
}

export function parseUtcOffset(text: string): number {
  const cleaned = text.trim();
  if (cleaned === "" || cleaned.toUpperCase() === "Z" || cleaned.toUpperCase() === "UTC") return 0;
  const match = /^([+-])?(\d{2}):?(\d{2})?$/.exec(cleaned);
  if (!match) {
    throw new Error(`expected an offset like -05:00, got ${JSON.stringify(text)}`);
  }
  const [, sign, hours, minutes] = match;
  const magnitude = Number(hours) * 60 + Number(minutes ?? "0");
  return sign === "-" ? -magnitude : magnitude;
}

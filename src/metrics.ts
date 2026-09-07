/**
 * The metric catalog: what gets sampled, how often, and for whom.
 *
 * config/metrics.json is hand-edited, so it is validated on load and the errors
 * name the offending metric rather than surfacing as an undefined read later.
 */
import { readFileSync } from "node:fs";

export type CadenceType = "interval" | "episodic" | "daily";

export interface DutyCycle {
  daysOn: number;
  daysOff: number;
}

export interface Cadence {
  type: CadenceType;
  /** interval only */
  seconds?: number;
  /** interval only, [startHour, endHour) in local time */
  activeHours?: [number, number];
  /** episodic only */
  atHours?: number[];
  /** daily only */
  atHour?: number;
  /** episodic and daily */
  jitterMinutes?: number;
  dutyCycle?: DutyCycle;
}

export interface Gaps {
  startsPer30d: number;
  durationHours: [number, number];
}

export interface Unit {
  text: string;
  code: string;
}

export interface ReferenceRange {
  low?: number;
  high?: number;
}

export interface ComponentDefinition {
  code: string;
  display: string;
  unit: Unit;
  referenceRange?: ReferenceRange;
}

/** Which Observation.effective[x] form a metric uses. */
export type EffectiveKind = "dateTime" | "period";

export interface MetricDefinition {
  key: string;
  enabled: boolean;
  /**
   * Point-in-time samples use effectiveDateTime; anything measured *over* an
   * interval uses effectivePeriod. A daily step count covers the whole day, and
   * a sleep duration covers the sleep episode -- neither happened at an instant.
   */
  effective: EffectiveKind;
  model: string;
  label: string;
  category: string;
  code: { code: string; display: string };
  unit?: Unit;
  components?: ComponentDefinition[];
  cohorts: string[];
  cadence: Cadence;
  adherence: number;
  gaps?: Gaps;
  decimals: number;
  referenceRange?: ReferenceRange;
  cadenceNote?: string;
}

export interface MetricsDocument {
  cohortPrevalence: Record<string, number>;
  metrics: MetricDefinition[];
}

export class MetricsConfigError extends Error {
  override name = "MetricsConfigError";
}

function fail(where: string, message: string): never {
  throw new MetricsConfigError(`${where}: ${message}`);
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(where, "expected an object");
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(where, "expected a number");
  return value;
}

function asString(value: unknown, where: string): string {
  if (typeof value !== "string" || value === "") fail(where, "expected a non-empty string");
  return value;
}

function asPair(value: unknown, where: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) fail(where, "expected [low, high]");
  return [asNumber(value[0], where), asNumber(value[1], where)];
}

function parseUnit(value: unknown, where: string): Unit {
  const record = asRecord(value, where);
  return { text: asString(record["text"], `${where}.text`), code: asString(record["code"], `${where}.code`) };
}

function parseReferenceRange(value: unknown, where: string): ReferenceRange | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value, where);
  const range: ReferenceRange = {};
  if (record["low"] !== undefined) range.low = asNumber(record["low"], `${where}.low`);
  if (record["high"] !== undefined) range.high = asNumber(record["high"], `${where}.high`);
  return range;
}

function parseCadence(value: unknown, where: string): Cadence {
  const record = asRecord(value, where);
  const type = asString(record["type"], `${where}.type`);
  if (type !== "interval" && type !== "episodic" && type !== "daily") {
    fail(`${where}.type`, `expected interval, episodic, or daily, got ${JSON.stringify(type)}`);
  }
  const cadence: Cadence = { type };

  if (record["dutyCycle"] !== undefined || record["duty_cycle"] !== undefined) {
    const duty = asRecord(record["dutyCycle"] ?? record["duty_cycle"], `${where}.duty_cycle`);
    cadence.dutyCycle = {
      daysOn: asNumber(duty["days_on"] ?? duty["daysOn"], `${where}.duty_cycle.days_on`),
      daysOff: asNumber(duty["days_off"] ?? duty["daysOff"], `${where}.duty_cycle.days_off`),
    };
    if (cadence.dutyCycle.daysOn < 1) fail(`${where}.duty_cycle.days_on`, "must be at least 1");
  }

  if (type === "interval") {
    const seconds = asNumber(record["seconds"] ?? 300, `${where}.seconds`);
    if (seconds < 1) fail(`${where}.seconds`, "must be at least 1");
    cadence.seconds = seconds;
    const active = record["active_hours"] ?? record["activeHours"];
    cadence.activeHours = active === undefined ? [0, 24] : asPair(active, `${where}.active_hours`);
    if (cadence.activeHours[1] <= cadence.activeHours[0]) {
      fail(`${where}.active_hours`, "end hour must be greater than start hour");
    }
  } else if (type === "episodic") {
    const hours = record["at_hours"] ?? record["atHours"];
    if (!Array.isArray(hours) || hours.length === 0) {
      fail(`${where}.at_hours`, "episodic cadence needs a non-empty at_hours array");
    }
    cadence.atHours = hours.map((hour, index) => asNumber(hour, `${where}.at_hours[${index}]`));
    cadence.jitterMinutes = asNumber(record["jitter_minutes"] ?? record["jitterMinutes"] ?? 30, `${where}.jitter_minutes`);
  } else {
    cadence.atHour = asNumber(record["at_hour"] ?? record["atHour"] ?? 8, `${where}.at_hour`);
    cadence.jitterMinutes = asNumber(record["jitter_minutes"] ?? record["jitterMinutes"] ?? 30, `${where}.jitter_minutes`);
  }
  return cadence;
}

function parseEffective(value: unknown, where: string): EffectiveKind {
  if (value === undefined) return "dateTime";
  if (value !== "dateTime" && value !== "period") {
    fail(where, `expected "dateTime" or "period", got ${JSON.stringify(value)}`);
  }
  return value;
}

function parseMetric(key: string, value: unknown): MetricDefinition {
  const where = `metrics.${key}`;
  const record = asRecord(value, where);
  const codeRecord = asRecord(record["code"], `${where}.code`);

  const metric: MetricDefinition = {
    key,
    enabled: record["enabled"] === undefined ? true : record["enabled"] === true,
    effective: parseEffective(record["effective"], `${where}.effective`),
    model: asString(record["model"], `${where}.model`),
    label: asString(record["label"], `${where}.label`),
    category: asString(record["category"], `${where}.category`),
    code: {
      code: asString(codeRecord["code"], `${where}.code.code`),
      display: asString(codeRecord["display"], `${where}.code.display`),
    },
    cohorts: Array.isArray(record["cohorts"])
      ? record["cohorts"].map((cohort, index) => asString(cohort, `${where}.cohorts[${index}]`))
      : ["*"],
    cadence: parseCadence(record["cadence"], `${where}.cadence`),
    adherence: record["adherence"] === undefined ? 1 : asNumber(record["adherence"], `${where}.adherence`),
    decimals: record["decimals"] === undefined ? 1 : asNumber(record["decimals"], `${where}.decimals`),
  };

  if (metric.adherence < 0 || metric.adherence > 1) fail(`${where}.adherence`, "must be between 0 and 1");

  const components = record["components"];
  if (components !== undefined) {
    if (!Array.isArray(components) || components.length === 0) {
      fail(`${where}.components`, "expected a non-empty array");
    }
    metric.components = components.map((component, index) => {
      const inner = asRecord(component, `${where}.components[${index}]`);
      const definition: ComponentDefinition = {
        code: asString(inner["code"], `${where}.components[${index}].code`),
        display: asString(inner["display"], `${where}.components[${index}].display`),
        unit: parseUnit(inner["unit"], `${where}.components[${index}].unit`),
      };
      const range = parseReferenceRange(
        inner["reference_range"] ?? inner["referenceRange"],
        `${where}.components[${index}].reference_range`,
      );
      if (range) definition.referenceRange = range;
      return definition;
    });
  } else {
    metric.unit = parseUnit(record["unit"], `${where}.unit`);
  }

  const range = parseReferenceRange(record["reference_range"] ?? record["referenceRange"], `${where}.reference_range`);
  if (range) metric.referenceRange = range;

  const gaps = record["gaps"];
  if (gaps !== undefined) {
    const inner = asRecord(gaps, `${where}.gaps`);
    metric.gaps = {
      startsPer30d: asNumber(inner["starts_per_30d"] ?? inner["startsPer30d"], `${where}.gaps.starts_per_30d`),
      durationHours: asPair(inner["duration_hours"] ?? inner["durationHours"], `${where}.gaps.duration_hours`),
    };
  }

  const note = record["cadence_note"] ?? record["cadenceNote"];
  if (typeof note === "string") metric.cadenceNote = note;

  return metric;
}

export function parseMetricsDocument(raw: unknown): MetricsDocument {
  const root = asRecord(raw, "metrics config");
  const prevalenceRecord = asRecord(
    root["cohort_prevalence"] ?? root["cohortPrevalence"],
    "cohort_prevalence",
  );
  const cohortPrevalence: Record<string, number> = {};
  let total = 0;
  for (const [cohort, weight] of Object.entries(prevalenceRecord)) {
    const value = asNumber(weight, `cohort_prevalence.${cohort}`);
    if (value < 0) fail(`cohort_prevalence.${cohort}`, "must not be negative");
    cohortPrevalence[cohort] = value;
    total += value;
  }
  if (total <= 0) fail("cohort_prevalence", "weights must sum to more than zero");

  const metricsRecord = asRecord(root["metrics"], "metrics");
  const metrics = Object.entries(metricsRecord).map(([key, value]) => parseMetric(key, value));
  if (metrics.length === 0) fail("metrics", "at least one metric is required");

  const known = new Set(Object.keys(cohortPrevalence));
  for (const metric of metrics) {
    for (const cohort of metric.cohorts) {
      if (cohort !== "*" && !known.has(cohort)) {
        fail(`metrics.${metric.key}.cohorts`, `unknown cohort ${JSON.stringify(cohort)}`);
      }
    }
  }
  return { cohortPrevalence, metrics };
}

export function loadMetricsDocument(path: string): MetricsDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new MetricsConfigError(`metrics config not found: ${path}`);
    }
    throw new MetricsConfigError(`${path}: ${(error as Error).message}`);
  }
  return parseMetricsDocument(raw);
}

export function enabledMetrics(document: MetricsDocument): MetricDefinition[] {
  return document.metrics.filter((metric) => metric.enabled);
}

export function appliesTo(metric: MetricDefinition, cohort: string): boolean {
  return metric.cohorts.includes("*") || metric.cohorts.includes(cohort);
}

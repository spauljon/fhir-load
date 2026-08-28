/** Generation: projects volume, then streams resources to NDJSON. */
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { startDateMs, type AppConfig, type GenerationSettings } from "./config.ts";
import {
  addDays,
  buildDays,
  formatFhirDateTime,
  formatIsoDate,
  offsetSuffix,
  trueEpochSeconds,
  MS_PER_DAY,
  MS_PER_MINUTE,
  type CalendarDay,
} from "./dates.ts";
import { buildCondition, buildObservation, buildPatient } from "./fhir.ts";
import { appliesTo, enabledMetrics, type MetricDefinition, type MetricsDocument } from "./metrics.ts";
import { buildModel } from "./models.ts";
import { NdjsonWriter } from "./ndjson.ts";
import { buildProfiles, type Profile } from "./profiles.ts";
import { Rng, hashString } from "./rng.ts";
import { describeCadence, estimateCount, expand } from "./schedule.ts";

export const CONFIRM_THRESHOLD = 250_000;

export interface EstimateRow {
  metric: string;
  label: string;
  cadence: string;
  patients: number;
  perPatient: number;
  total: number;
}

export interface Estimate {
  rows: EstimateRow[];
  total: number;
  cohorts: Record<string, number>;
}

export interface Manifest {
  generatedAt: string;
  generator: string;
  seed: number;
  window: { start: string; end: string; days: number; utcOffset: string };
  counts: { patients: number; conditions: number; observations: number };
  observationsByMetric: Record<string, number>;
  observationsByPatient: Record<string, number>;
  cohorts: Record<string, number>;
  files: { patients: string; conditions: string; observationsDir: string };
  elapsedSeconds: number;
}

function cohortCounts(profiles: Profile[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const profile of profiles) counts[profile.cohort] = (counts[profile.cohort] ?? 0) + 1;
  return counts;
}

export function estimate(generation: GenerationSettings, document: MetricsDocument): Estimate {
  const profiles = buildProfiles(
    generation.patientCount,
    document.cohortPrevalence,
    startDateMs(generation),
    generation.days,
    generation.seed,
  );
  const counts = cohortCounts(profiles);

  let total = 0;
  const rows: EstimateRow[] = [];
  for (const metric of enabledMetrics(document)) {
    const patients = Object.entries(counts)
      .filter(([cohort]) => appliesTo(metric, cohort))
      .reduce((sum, [, count]) => sum + count, 0);
    const perPatient = estimateCount(metric, generation.days);
    const metricTotal = perPatient * patients;
    total += metricTotal;
    rows.push({ metric: metric.key, label: metric.label, cadence: describeCadence(metric), patients, perPatient, total: metricTotal });
  }
  rows.sort((a, b) => b.total - a.total);
  return { rows, total, cohorts: counts };
}

function roundTo(value: number, decimals: number): number {
  if (decimals <= 0) return Math.round(value);
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export interface GenerateOptions {
  onPatient?: (profile: Profile, observations: number) => void;
}

export async function generate(
  config: AppConfig,
  document: MetricsDocument,
  options: GenerateOptions = {},
): Promise<Manifest> {
  const { generation } = config;
  const startMs = startDateMs(generation);
  const suffix = generation.gzip ? ".ndjson.gz" : ".ndjson";
  const suffixText = offsetSuffix(generation.utcOffsetMinutes);
  const days = buildDays(startMs, generation.days);
  const metrics = enabledMetrics(document);

  await rm(generation.outputDir, { recursive: true, force: true });

  const profiles = buildProfiles(
    generation.patientCount,
    document.cohortPrevalence,
    startMs,
    generation.days,
    generation.seed,
  );

  const observationsByMetric: Record<string, number> = {};
  for (const metric of metrics) observationsByMetric[metric.key] = 0;
  const observationsByPatient: Record<string, number> = {};

  const started = Date.now();
  let totalObservations = 0;
  let conditionCount = 0;

  const patientsOut = await NdjsonWriter.open(join(generation.outputDir, `patients${suffix}`), generation.gzip);
  const conditionsOut = await NdjsonWriter.open(join(generation.outputDir, `conditions${suffix}`), generation.gzip);

  try {
    for (const profile of profiles) {
      await patientsOut.write(buildPatient(profile));

      const onsetRng = new Rng(profile.seed);
      const condition = buildCondition(profile, formatIsoDate(addDays(startMs, -onsetRng.int(180, 4000))));
      if (condition !== null) {
        await conditionsOut.write(condition);
        conditionCount += 1;
      }

      const path = join(generation.outputDir, "observations", `${profile.patientId}${suffix}`);
      const out = await NdjsonWriter.open(path, generation.gzip);
      let perPatient = 0;

      try {
        for (const metric of metrics) {
          if (!appliesTo(metric, profile.cohort)) continue;
          perPatient += await writeMetricStream(
            out, profile, metric, days, startMs, generation, suffixText, observationsByMetric,
          );
        }
      } finally {
        await out.close();
      }

      observationsByPatient[profile.patientId] = perPatient;
      totalObservations += perPatient;
      options.onPatient?.(profile, perPatient);
    }
  } finally {
    await patientsOut.close();
    await conditionsOut.close();
  }

  const manifest: Manifest = {
    generatedAt: new Date().toISOString(),
    generator: "fhir-load",
    seed: generation.seed,
    window: {
      start: formatIsoDate(startMs),
      end: formatIsoDate(generation.endDateMs),
      days: generation.days,
      utcOffset: suffixText,
    },
    counts: { patients: profiles.length, conditions: conditionCount, observations: totalObservations },
    observationsByMetric: Object.fromEntries(
      Object.entries(observationsByMetric).sort((a, b) => b[1] - a[1]),
    ),
    observationsByPatient,
    cohorts: cohortCounts(profiles),
    files: { patients: `patients${suffix}`, conditions: `conditions${suffix}`, observationsDir: "observations" },
    elapsedSeconds: Number(((Date.now() - started) / 1000).toFixed(2)),
  };

  await writeFile(join(generation.outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function writeMetricStream(
  out: NdjsonWriter,
  profile: Profile,
  metric: MetricDefinition,
  days: CalendarDay[],
  startMs: number,
  generation: GenerationSettings,
  suffixText: string,
  observationsByMetric: Record<string, number>,
): Promise<number> {
  const streamSeed = (profile.seed ^ hashString(metric.key)) >>> 0;
  const scheduleRng = new Rng(streamSeed);
  const modelRng = new Rng((streamSeed ^ 0xa5a5) >>> 0);
  const model = buildModel(metric.model, profile, modelRng);
  const uploadLagMs = modelRng.uniform(0.5, 12) * MS_PER_MINUTE;
  const idStem = `obs-${String(profile.index).padStart(4, "0")}-${metric.key.replaceAll("_", "-")}-`;

  let previousEpoch = -1;
  let count = 0;

  for (const atMs of expand(metric, days, scheduleRng)) {
    const plan = profile.dayPlans[Math.floor((atMs - startMs) / MS_PER_DAY)];
    if (plan === undefined) continue;

    const values = model.sample(atMs, plan).map((value) => roundTo(value, metric.decimals));

    let epoch = trueEpochSeconds(atMs, generation.utcOffsetMinutes);
    if (epoch <= previousEpoch) epoch = previousEpoch + 1;
    previousEpoch = epoch;

    await out.write(
      buildObservation(
        `${idStem}${epoch}`,
        profile,
        metric,
        formatFhirDateTime(atMs, suffixText),
        formatFhirDateTime(atMs + uploadLagMs, suffixText),
        values,
      ),
    );
    count += 1;
  }

  observationsByMetric[metric.key] = (observationsByMetric[metric.key] ?? 0) + count;
  return count;
}

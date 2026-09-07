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
  MS_PER_SECOND,
  type CalendarDay,
} from "./dates.ts";
import {
  buildCondition,
  buildMetaByWriter,
  buildObservation,
  buildPatient,
  type Effective,
  type ResourceMeta,
} from "./fhir.ts";
import { appliesTo, enabledMetrics, type MetricDefinition, type MetricsDocument } from "./metrics.ts";
import { buildModel } from "./models.ts";
import { NdjsonWriter } from "./ndjson.ts";
import { buildProfiles, type Profile } from "./profiles.ts";
import { Rng, hashString } from "./rng.ts";
import { describeCadence, estimateCount, expand } from "./schedule.ts";
import { WriterPicker, type WritersDocument } from "./writers.ts";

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
  writers: {
    system: string;
    scope: string;
    /** Resources credited to each writer, and the share that works out to. */
    byWriter: Record<string, { code: string; resources: number; percent: number; configured: number }>;
  };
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
  writersDocument: WritersDocument,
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

  const picker = new WriterPicker(writersDocument);
  const metaByWriter = buildMetaByWriter(writersDocument);
  const writerCounts = new Array<number>(writersDocument.writers.length).fill(0);
  const creditWriter = (index: number): ResourceMeta => {
    writerCounts[index] = (writerCounts[index] ?? 0) + 1;
    return metaByWriter[index] as ResourceMeta;
  };
  const { scope } = writersDocument;

  const started = Date.now();
  let totalObservations = 0;
  let conditionCount = 0;

  const patientsOut = await NdjsonWriter.open(join(generation.outputDir, `patients${suffix}`), generation.gzip);
  const conditionsOut = await NdjsonWriter.open(join(generation.outputDir, `conditions${suffix}`), generation.gzip);

  try {
    for (const profile of profiles) {
      // One draw per patient. Under scope "patient" this choice also covers every
      // observation they produce; otherwise it credits only their demographics.
      const patientWriterRng = new Rng((profile.seed ^ 0x5752_4954) >>> 0);
      const patientWriter = picker.pick(patientWriterRng);

      await patientsOut.write(buildPatient(profile, creditWriter(patientWriter)));

      const onsetRng = new Rng(profile.seed);
      const condition = buildCondition(
        profile,
        formatIsoDate(addDays(startMs, -onsetRng.int(180, 4000))),
        creditWriter(scope === "resource" ? picker.pick(patientWriterRng) : patientWriter),
      );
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
            {
              picker,
              scope,
              patientWriter,
              pinnedFor: (key) => picker.pinnedFor(writersDocument, key),
              credit: creditWriter,
            },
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
    writers: {
      system: writersDocument.system,
      scope,
      byWriter: Object.fromEntries(
        writersDocument.writers.map((writer, index) => {
          const resources = writerCounts[index] ?? 0;
          const totalWeight = writersDocument.writers.reduce((sum, w) => sum + w.weight, 0);
          const totalResources = writerCounts.reduce((sum, count) => sum + count, 0);
          return [
            writer.display,
            {
              code: writer.code,
              resources,
              percent: totalResources === 0 ? 0 : Number(((resources / totalResources) * 100).toFixed(2)),
              configured: Number(((writer.weight / totalWeight) * 100).toFixed(2)),
            },
          ];
        }),
      ),
    },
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
  writers: {
    picker: WriterPicker;
    scope: string;
    patientWriter: number;
    pinnedFor: (metricKey: string) => number | null;
    credit: (index: number) => ResourceMeta;
  },
): Promise<number> {
  const streamSeed = (profile.seed ^ hashString(metric.key)) >>> 0;
  const scheduleRng = new Rng(streamSeed);
  const modelRng = new Rng((streamSeed ^ 0xa5a5) >>> 0);
  const model = buildModel(metric.model, profile, modelRng);
  const uploadLagMs = modelRng.uniform(0.5, 12) * MS_PER_MINUTE;
  const idStem = `obs-${String(profile.index).padStart(4, "0")}-${metric.key.replaceAll("_", "-")}-`;

  // A stream's writer is drawn from its own rng, so adding or removing a metric
  // does not reshuffle every other stream's attribution.
  const writerRng = new Rng((streamSeed ^ 0x5752_4954) >>> 0);
  const pinned = writers.pinnedFor(metric.key);
  const streamWriter =
    pinned ?? (writers.scope === "patient" ? writers.patientWriter : writers.picker.pick(writerRng));

  let previousEpoch = -1;
  let count = 0;

  for (const atMs of expand(metric, days, scheduleRng)) {
    const plan = profile.dayPlans[Math.floor((atMs - startMs) / MS_PER_DAY)];
    if (plan === undefined) continue;

    const values = model.sample(atMs, plan).map((value) => roundTo(value, metric.decimals));

    let effective: Effective;
    if (metric.effective === "period") {
      // The model knows what interval its measurement covers; a daily summary
      // with no opinion falls back to the calendar day.
      // Period is inclusive at both ends, so a whole-day fallback ends at the
      // last instant of the day, not at the next midnight.
      const span = model.periodFor?.(atMs, plan) ?? {
        startMs: plan.day.ms,
        endMs: plan.day.ms + MS_PER_DAY - MS_PER_SECOND,
      };
      effective = {
        kind: "period",
        start: formatFhirDateTime(span.startMs, suffixText),
        end: formatFhirDateTime(span.endMs, suffixText),
      };
    } else {
      effective = { kind: "dateTime", value: formatFhirDateTime(atMs, suffixText) };
    }

    let epoch = trueEpochSeconds(atMs, generation.utcOffsetMinutes);
    if (epoch <= previousEpoch) epoch = previousEpoch + 1;
    previousEpoch = epoch;

    await out.write(
      buildObservation(
        `${idStem}${epoch}`,
        profile,
        metric,
        effective,
        formatFhirDateTime(atMs + uploadLagMs, suffixText),
        values,
        writers.credit(
          pinned === null && writers.scope === "resource"
            ? writers.picker.pick(writerRng)
            : streamWriter,
        ),
      ),
    );
    count += 1;
  }

  observationsByMetric[metric.key] = (observationsByMetric[metric.key] ?? 0) + count;
  return count;
}
